package git

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

const maxUntrackedDiffBytes = 1 << 20 // 1 MiB

// ============================================================================
// Status
// ============================================================================

// Status returns branch/upstream/ahead/behind and per-file index/worktree
// status (including untracked files) with per-file line statistics.
// It uses GIT_OPTIONAL_LOCKS=0 so the user's index is never rewritten.
func (m *Manager) Status(ctx context.Context, worktreeID string) (protocol.GitStatusResult, error) {
	wt, err := m.GetWorktree(ctx, worktreeID)
	if err != nil {
		return protocol.GitStatusResult{}, err
	}
	return m.statusFor(ctx, wt)
}

func (m *Manager) statusFor(ctx context.Context, wt protocol.Worktree) (protocol.GitStatusResult, error) {
	res := protocol.GitStatusResult{WorktreeID: wt.ID, Files: []protocol.GitFileStatus{}}
	out, err := m.runGit(ctx, wt.Path, runOpts{}, "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all")
	if err != nil {
		return res, gitRPCError("git status", err)
	}

	fields := strings.Split(out, "\x00")
	for i := 0; i < len(fields); i++ {
		f := fields[i]
		if f == "" {
			continue
		}
		switch {
		case strings.HasPrefix(f, "# branch.oid "):
			oid := strings.TrimPrefix(f, "# branch.oid ")
			if oid != "(initial)" {
				res.HeadSHA = oid
			}
		case strings.HasPrefix(f, "# branch.head "):
			head := strings.TrimPrefix(f, "# branch.head ")
			if head == "(detached)" {
				head = "HEAD"
			}
			res.Branch = head
		case strings.HasPrefix(f, "# branch.upstream "):
			res.Upstream = strings.TrimPrefix(f, "# branch.upstream ")
		case strings.HasPrefix(f, "# branch.ab "):
			for _, tok := range strings.Fields(strings.TrimPrefix(f, "# branch.ab ")) {
				n, _ := strconv.Atoi(strings.TrimLeft(tok, "+-"))
				if strings.HasPrefix(tok, "+") {
					res.Ahead = n
				} else if strings.HasPrefix(tok, "-") {
					res.Behind = n
				}
			}
		case strings.HasPrefix(f, "1 "):
			parts := strings.SplitN(f, " ", 9)
			if len(parts) == 9 {
				res.Files = append(res.Files, newFileStatus(parts[1], parts[8], ""))
			}
		case strings.HasPrefix(f, "2 "):
			parts := strings.SplitN(f, " ", 10)
			if len(parts) == 10 {
				orig := ""
				if i+1 < len(fields) {
					orig = fields[i+1]
					i++
				}
				res.Files = append(res.Files, newFileStatus(parts[1], parts[9], orig))
			}
		case strings.HasPrefix(f, "u "):
			parts := strings.SplitN(f, " ", 11)
			if len(parts) == 11 {
				fs := newFileStatus("UU", parts[10], "")
				res.Files = append(res.Files, fs)
			}
		case strings.HasPrefix(f, "? "):
			p := strings.TrimPrefix(f, "? ")
			res.Files = append(res.Files, protocol.GitFileStatus{Path: p, IndexStatus: "?", WorktreeStatus: "?"})
		}
	}

	// Never surface shared directory links (node_modules etc.) as changes.
	filtered := res.Files[:0]
	for _, fs := range res.Files {
		if !isSharedLinkPath(wt, fs.Path) {
			filtered = append(filtered, fs)
		}
	}
	res.Files = filtered

	// Per-file line stats: unstaged + staged numstat, line counts for untracked.
	stats := make(map[string]numstat)
	merge := func(out string) {
		for _, ns := range parseNumstatZ(out) {
			cur := stats[ns.path]
			cur.add += ns.add
			cur.del += ns.del
			cur.binary = cur.binary || ns.binary
			stats[ns.path] = cur
		}
	}
	if out, err := m.runGit(ctx, wt.Path, runOpts{}, "diff", "--numstat", "-z", "-M"); err == nil {
		merge(out)
	}
	if out, err := m.runGit(ctx, wt.Path, runOpts{}, "diff", "--cached", "--numstat", "-z", "-M"); err == nil {
		merge(out)
	}
	for i := range res.Files {
		fs := &res.Files[i]
		if fs.IndexStatus == "?" {
			lines, binary := countFileLines(filepath.Join(wt.Path, filepath.FromSlash(fs.Path)))
			fs.Additions = lines
			fs.Binary = binary
			continue
		}
		if ns, ok := stats[fs.Path]; ok {
			fs.Additions, fs.Deletions, fs.Binary = ns.add, ns.del, ns.binary
		}
	}
	sort.SliceStable(res.Files, func(a, b int) bool { return res.Files[a].Path < res.Files[b].Path })
	res.Clean = len(res.Files) == 0
	for _, file := range res.Files {
		if file.Staged {
			// An unmerged index cannot be reviewed for commit.
			if tree, err := m.runGit(ctx, wt.Path, runOpts{}, "write-tree"); err == nil {
				res.IndexTree = strings.TrimSpace(tree)
			}
			break
		}
	}
	return res, nil
}

func newFileStatus(xy, path, orig string) protocol.GitFileStatus {
	x, y := " ", " "
	if len(xy) >= 2 {
		x, y = statusCode(xy[0]), statusCode(xy[1])
	}
	fs := protocol.GitFileStatus{
		Path:           path,
		OldPath:        orig,
		IndexStatus:    x,
		WorktreeStatus: y,
		Staged:         x != " " && x != "?" && x != "U",
	}
	if xy == "UU" {
		fs.IndexStatus, fs.WorktreeStatus, fs.Staged = "U", "U", false
	}
	return fs
}

func statusCode(c byte) string {
	switch c {
	case '.':
		return " "
	case 'M', 'A', 'D', 'R', 'C', 'U', '?':
		return string(c)
	case 'T':
		return "M"
	default:
		return " "
	}
}

func countFileLines(path string) (int, bool) {
	fi, err := os.Lstat(path)
	if err != nil || fi.IsDir() {
		return 0, false
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		return 1, false
	}
	if fi.Size() > maxUntrackedDiffBytes {
		return 0, true
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return 0, false
	}
	if isBinaryContent(data) {
		return 0, true
	}
	if len(data) == 0 {
		return 0, false
	}
	n := bytes.Count(data, []byte{'\n'})
	if data[len(data)-1] != '\n' {
		n++
	}
	return n, false
}

func isBinaryContent(data []byte) bool {
	probe := data
	if len(probe) > 8000 {
		probe = probe[:8000]
	}
	return bytes.IndexByte(probe, 0) >= 0
}

// ============================================================================
// Diff
// ============================================================================

// Diff returns a structured diff for a worktree: unstaged (working tree vs
// index, plus untracked files as additions), staged (--cached), against an
// optional baseRef, and optionally limited to one path.
func (m *Manager) Diff(ctx context.Context, p protocol.GitDiffParams) (protocol.GitDiffResult, error) {
	wt, err := m.GetWorktree(ctx, p.WorktreeID)
	if err != nil {
		return protocol.GitDiffResult{}, err
	}
	return m.diffFor(ctx, wt, p)
}

func (m *Manager) diffFor(ctx context.Context, wt protocol.Worktree, p protocol.GitDiffParams) (protocol.GitDiffResult, error) {
	res := protocol.GitDiffResult{WorktreeID: wt.ID, BaseRef: p.BaseRef, Staged: p.Staged, Files: []protocol.GitFileDiff{}}
	args := diffBaseArgs()
	if p.Staged {
		args = append(args, "--cached")
	}
	if p.BaseRef != "" {
		if err := validateRefArg("baseRef", p.BaseRef); err != nil {
			return res, err
		}
		if _, err := m.runGit(ctx, wt.Path, runOpts{}, "rev-parse", "--verify", "--quiet", p.BaseRef+"^{commit}"); err != nil {
			return res, errNotFound("baseRef %q does not resolve to a commit", p.BaseRef)
		}
		args = append(args, p.BaseRef)
	}
	var relFilter string
	args = append(args, "--")
	if p.Path != "" {
		clean, err := cleanRelPath(p.Path)
		if err != nil {
			return res, err
		}
		relFilter = filepath.ToSlash(clean)
		args = append(args, ":(literal)"+relFilter)
	} else {
		args = append(args, sharedExcludePathspecs(wt)...)
	}
	out, err := m.runGit(ctx, wt.Path, runOpts{timeout: 3 * time.Minute}, args...)
	if err != nil {
		return res, gitRPCError("git diff", err)
	}
	files := ParseUnifiedDiff(out)

	if !p.Staged {
		untracked, err := m.untrackedFiles(ctx, wt, relFilter)
		if err == nil {
			for _, rel := range untracked {
				files = append(files, synthesizeAddedDiff(wt.Path, rel))
			}
		}
	}

	for _, f := range files {
		if isSharedLinkPath(wt, f.Path) {
			continue
		}
		res.Files = append(res.Files, f)
		res.TotalAdditions += f.Additions
		res.TotalDeletions += f.Deletions
	}
	return res, nil
}

func diffBaseArgs() []string {
	return []string{"diff", "--no-color", "--no-ext-diff", "--no-textconv", "-M",
		"--src-prefix=a/", "--dst-prefix=b/", "--submodule=short"}
}

func (m *Manager) untrackedFiles(ctx context.Context, wt protocol.Worktree, relFilter string) ([]string, error) {
	args := []string{"ls-files", "--others", "--exclude-standard", "-z", "--"}
	if relFilter != "" {
		args = append(args, ":(literal)"+relFilter)
	} else {
		args = append(args, sharedExcludePathspecs(wt)...)
	}
	out, err := m.runGit(ctx, wt.Path, runOpts{}, args...)
	if err != nil {
		return nil, err
	}
	var res []string
	for _, f := range strings.Split(out, "\x00") {
		if f != "" && !isSharedLinkPath(wt, f) {
			res = append(res, f)
		}
	}
	sort.Strings(res)
	return res, nil
}

// synthesizeAddedDiff renders an untracked file as a git-style "new file" diff
// whose rawPatch can be applied with `git apply --cached`.
func synthesizeAddedDiff(root, rel string) protocol.GitFileDiff {
	full := filepath.Join(root, filepath.FromSlash(rel))
	fd := protocol.GitFileDiff{
		Path:     rel,
		Status:   DiffStatusAdded,
		Language: LanguageForPath(rel),
		Hunks:    []protocol.GitDiffHunk{},
	}
	fi, err := os.Lstat(full)
	if err != nil {
		return fd
	}
	mode := "100644"
	var data []byte
	if fi.Mode()&os.ModeSymlink != 0 {
		mode = "120000"
		target, _ := os.Readlink(full)
		data = []byte(target)
	} else {
		if fi.Mode()&0o111 != 0 {
			mode = "100755"
		}
		if fi.Size() > maxUntrackedDiffBytes {
			fd.Status = DiffStatusBinary
			fd.RawPatch = fmt.Sprintf("diff --git a/%s b/%s\nnew file mode %s\nBinary files /dev/null and b/%s differ\n", rel, rel, mode, rel)
			return fd
		}
		data, err = os.ReadFile(full)
		if err != nil {
			return fd
		}
	}
	if isBinaryContent(data) || !utf8.Valid(data) {
		fd.Status = DiffStatusBinary
		fd.RawPatch = fmt.Sprintf("diff --git a/%s b/%s\nnew file mode %s\nBinary files /dev/null and b/%s differ\n", rel, rel, mode, rel)
		return fd
	}
	var patch strings.Builder
	fmt.Fprintf(&patch, "diff --git a/%s b/%s\nnew file mode %s\n", rel, rel, mode)
	if len(data) == 0 {
		fd.RawPatch = patch.String()
		return fd
	}
	text := string(data)
	noEOL := !strings.HasSuffix(text, "\n")
	lines := strings.Split(strings.TrimSuffix(text, "\n"), "\n")
	header := fmt.Sprintf("@@ -0,0 +1,%d @@", len(lines))
	if len(lines) == 1 {
		header = "@@ -0,0 +1 @@"
	}
	fmt.Fprintf(&patch, "--- /dev/null\n+++ b/%s\n%s\n", rel, header)
	hunk := protocol.GitDiffHunk{
		Header:   header,
		OldStart: 0,
		OldCount: 0,
		NewStart: 1,
		NewCount: len(lines),
		Lines:    make([]protocol.GitDiffLine, 0, len(lines)+1),
	}
	hunk.Lines = append(hunk.Lines, protocol.GitDiffLine{Type: DiffLineHunk, Content: header})
	for i, l := range lines {
		l = strings.TrimSuffix(l, "\r")
		hunk.Lines = append(hunk.Lines, protocol.GitDiffLine{Type: DiffLineAdd, NewLine: i + 1, Content: l})
		patch.WriteString("+" + lines[i] + "\n")
	}
	if noEOL {
		patch.WriteString("\\ No newline at end of file\n")
	}
	fd.Hunks = []protocol.GitDiffHunk{hunk}
	fd.Additions = len(lines)
	fd.RawPatch = patch.String()
	return fd
}

// ============================================================================
// Stage / Unstage (paths, all, and hunk-level patches)
// ============================================================================

// Stage stages or unstages changes. Exactly one mode is used, in priority order:
// patch (hunk/line-level staging via `git apply --cached [--reverse]`), all, or paths.
func (m *Manager) Stage(ctx context.Context, p protocol.GitStageParams) (protocol.GitStatusResult, error) {
	wt, err := m.GetWorktree(ctx, p.WorktreeID)
	if err != nil {
		return protocol.GitStatusResult{}, err
	}
	unlock := m.lockWorktree(wt.ID)
	defer unlock()

	hasHead := m.hasHead(ctx, wt.Path)
	switch {
	case strings.TrimSpace(p.Patch) != "":
		patch := p.Patch
		if !strings.HasSuffix(patch, "\n") {
			patch += "\n"
		}
		args := []string{"apply", "--cached", "--recount", "--whitespace=nowarn"}
		if p.Unstage {
			args = append(args, "--reverse")
		}
		args = append(args, "-")
		if _, err := m.runGit(ctx, wt.Path, runOpts{stdin: []byte(patch)}, args...); err != nil {
			return protocol.GitStatusResult{}, gitRPCError("git apply --cached", err)
		}
	case p.All:
		if p.Unstage {
			if hasHead {
				_, err = m.runGit(ctx, wt.Path, runOpts{}, "reset", "-q", "--")
			} else {
				_, err = m.runGit(ctx, wt.Path, runOpts{}, "rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ".")
			}
		} else {
			_, err = m.runGit(ctx, wt.Path, runOpts{}, "add", "-A", "--", ".")
			if err == nil {
				for _, l := range wt.SharedLinks {
					if hasHead {
						_, _ = m.runGit(ctx, wt.Path, runOpts{}, "reset", "-q", "--", ":(literal)"+l.RelativePath)
					} else {
						_, _ = m.runGit(ctx, wt.Path, runOpts{}, "rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ":(literal)"+l.RelativePath)
					}
				}
			}
		}
		if err != nil {
			return protocol.GitStatusResult{}, gitRPCError("git stage all", err)
		}
	case len(p.Paths) > 0:
		specs := make([]string, 0, len(p.Paths))
		for _, raw := range p.Paths {
			clean, err := cleanRelPath(raw)
			if err != nil {
				return protocol.GitStatusResult{}, err
			}
			if clean == "." {
				specs = append(specs, ".")
				continue
			}
			if isSharedLinkPath(wt, filepath.ToSlash(clean)) {
				return protocol.GitStatusResult{}, errInvalidParams("cannot stage shared directory link %q", raw)
			}
			specs = append(specs, ":(literal)"+filepath.ToSlash(clean))
		}
		if p.Unstage {
			if hasHead {
				_, err = m.runGit(ctx, wt.Path, runOpts{}, append([]string{"reset", "-q", "--"}, specs...)...)
			} else {
				_, err = m.runGit(ctx, wt.Path, runOpts{}, append([]string{"rm", "-r", "-q", "--cached", "--ignore-unmatch", "--"}, specs...)...)
			}
		} else {
			_, err = m.runGit(ctx, wt.Path, runOpts{}, append([]string{"add", "-A", "--"}, specs...)...)
		}
		if err != nil {
			return protocol.GitStatusResult{}, gitRPCError("git stage paths", err)
		}
	default:
		return protocol.GitStatusResult{}, errInvalidParams("one of patch, all, or paths is required")
	}
	return m.statusFor(ctx, wt)
}

// Unstage removes paths (or all changes) from the Git index.
func (m *Manager) Unstage(ctx context.Context, p protocol.GitUnstageParams) (protocol.GitStatusResult, error) {
	return m.Stage(ctx, protocol.GitStageParams{
		WorktreeID: p.WorktreeID,
		Paths:      p.Paths,
		All:        p.All,
		Unstage:    true,
	})
}

func (m *Manager) hasHead(ctx context.Context, dir string) bool {
	_, err := m.runGit(ctx, dir, runOpts{}, "rev-parse", "--verify", "--quiet", "HEAD^{commit}")
	return err == nil
}

// ============================================================================
// Commit / Push
// ============================================================================

// Commit records the staged changes (or amends HEAD) with the given message.
func (m *Manager) Commit(ctx context.Context, p protocol.GitCommitParams) (protocol.GitCommitResult, error) {
	var res protocol.GitCommitResult
	wt, err := m.GetWorktree(ctx, p.WorktreeID)
	if err != nil {
		return res, err
	}
	msg := strings.TrimSpace(p.Message)
	if msg == "" {
		return res, errInvalidParams("commit message is required")
	}
	unlock := m.lockWorktree(wt.ID)
	defer unlock()

	var env []string
	if exp := p.Expected; exp != nil {
		status, err := m.statusFor(ctx, wt)
		if err != nil {
			return res, err
		}
		if exp.IndexTree == "" || exp.IndexTree != status.IndexTree || exp.HeadSHA != status.HeadSHA || exp.Branch != status.Branch {
			return res, protocol.NewRPCError(protocol.ErrCodeConflict, "branch, HEAD or staging area changed. Review the staged diff again")
		}
		// Freeze the confirmed tree without replacing a concurrently edited user index.
		dir, err := os.MkdirTemp("", "prism-index-")
		if err != nil {
			return res, err
		}
		defer os.RemoveAll(dir)
		env = []string{"GIT_INDEX_FILE=" + filepath.Join(dir, "index")}
		if _, err = m.runGit(ctx, wt.Path, runOpts{env: env}, "read-tree", exp.IndexTree); err != nil {
			return res, err
		}
	}
	args := []string{"commit", "-q", "--cleanup=strip", "-F", "-"}
	if p.Amend {
		args = append(args, "--amend")
	}
	if _, err := m.runGit(ctx, wt.Path, runOpts{env: env, stdin: []byte(msg + "\n"), timeout: 5 * time.Minute}, args...); err != nil {
		return res, gitRPCError("git commit", err)
	}
	sha, err := m.runGit(ctx, wt.Path, runOpts{}, "rev-parse", "HEAD")
	if err != nil {
		return res, gitRPCError("git rev-parse HEAD", err)
	}
	subject, _ := m.runGit(ctx, wt.Path, runOpts{}, "log", "-1", "--format=%s", "HEAD")
	res.CommitSHA = strings.TrimSpace(sha)
	res.Summary = strings.TrimSpace(subject)
	return res, nil
}

// Push pushes the worktree branch to a remote (default: upstream remote or origin).
func (m *Manager) Push(ctx context.Context, p protocol.GitPushParams) (protocol.GitPushResult, error) {
	var res protocol.GitPushResult
	wt, err := m.GetWorktree(ctx, p.WorktreeID)
	if err != nil {
		return res, err
	}
	branch := strings.TrimSpace(p.Branch)
	if branch == "" {
		branch = m.currentBranch(ctx, wt.Path)
	}
	if branch == "" || branch == "HEAD" {
		return res, errInvalidParams("cannot push a detached HEAD without an explicit branch")
	}
	if err := validateRefArg("branch", branch); err != nil {
		return res, err
	}
	remote := strings.TrimSpace(p.Remote)
	if remote == "" {
		if out, err := m.runGit(ctx, wt.Path, runOpts{}, "config", "--get", "branch."+branch+".remote"); err == nil {
			remote = strings.TrimSpace(out)
		}
	}
	if remote == "" || remote == "." {
		remote = "origin"
	}
	if err := validateRefArg("remote", remote); err != nil {
		return res, err
	}
	args := []string{"push", "--porcelain"}
	if p.SetUpstream {
		args = append(args, "--set-upstream")
	}
	source := "HEAD"
	if p.CommitSHA != "" {
		if p.Branch == "" || !isObjectID(p.CommitSHA) {
			return res, errInvalidParams("explicit branch and full commit SHA required")
		}
		source = p.CommitSHA
	}
	args = append(args, remote, source+":refs/heads/"+branch)
	stdout, stderr, err := m.runGitFull(ctx, wt.Path, runOpts{timeout: 5 * time.Minute}, args...)
	res.Output = strings.TrimSpace(strings.TrimSpace(stdout) + "\n" + strings.TrimSpace(stderr))
	if err != nil {
		return res, gitRPCError("git push", err)
	}
	res.Pushed = true
	return res, nil
}
