package git

import (
	"context"
	"fmt"
	"path"
	"regexp"
	"sort"
	"strings"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

const maxSubjectLen = 72

// DraftCommit analyzes the staged diff (falling back to unstaged + untracked
// changes when nothing is staged) and drafts a Conventional Commit subject
// (`type(scope): summary`) plus a structured body.
func (m *Manager) DraftCommit(ctx context.Context, p protocol.GitDraftCommitParams) (protocol.GitDraftCommitResult, error) {
	var res protocol.GitDraftCommitResult
	wt, err := m.gitWorktree(ctx, p.WorktreeID)
	if err != nil {
		return res, err
	}
	diff, err := m.diffFor(ctx, wt, protocol.GitDiffParams{WorktreeID: wt.ID, Staged: true})
	if err != nil {
		return res, err
	}
	if len(diff.Files) == 0 {
		diff, err = m.diffFor(ctx, wt, protocol.GitDiffParams{WorktreeID: wt.ID})
		if err != nil {
			return res, err
		}
	}
	if len(diff.Files) == 0 {
		return res, errInvalidParams("no changes to describe")
	}
	res.Subject, res.Body = DraftConventionalCommit(diff.Files)
	return res, nil
}

var (
	goFuncRe   = regexp.MustCompile(`^func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*[\[(]`)
	goTypeRe   = regexp.MustCompile(`^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(?:struct|interface)`)
	jsFuncRe   = regexp.MustCompile(`^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)`)
	jsConstRe  = regexp.MustCompile(`^export\s+(?:const|let|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)`)
	pyDefRe    = regexp.MustCompile(`^(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)`)
	rustFnRe   = regexp.MustCompile(`^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)`)
	fixHintRe  = regexp.MustCompile(`(?i)\b(fix(es|ed)?|bug|crash|panic|regression|race|leak|nil pointer|null pointer|overflow|off-by-one|workaround)\b`)
	perfHintRe = regexp.MustCompile(`(?i)\b(perf(ormance)?|optimi[sz]e|cache[ds]?|faster|latency|throughput|allocation)\b`)
)

type draftFile struct {
	diff    protocol.GitFileDiff
	symbols []string
}

// DraftConventionalCommit builds a Conventional Commit subject and body from
// structured file diffs using deterministic heuristics (file categories,
// add/delete balance, new symbols, and fix/perf hints in added lines).
func DraftConventionalCommit(files []protocol.GitFileDiff) (string, string) {
	if len(files) == 0 {
		return "chore: update files", ""
	}
	var (
		df                       []draftFile
		totalAdd, totalDel       int
		nAdded, nDeleted, nRenam int
		nDocs, nTests, nCI       int
		nBuild, nStyle           int
		fixHits, perfHits        int
	)
	for _, f := range files {
		d := draftFile{diff: f}
		totalAdd += f.Additions
		totalDel += f.Deletions
		switch f.Status {
		case DiffStatusAdded:
			nAdded++
		case DiffStatusDeleted:
			nDeleted++
		case DiffStatusRenamed:
			nRenam++
		}
		switch fileCategory(f.Path) {
		case "docs":
			nDocs++
		case "test":
			nTests++
		case "ci":
			nCI++
		case "build":
			nBuild++
		case "style":
			nStyle++
		}
		seen := make(map[string]bool)
		for _, h := range f.Hunks {
			for _, l := range h.Lines {
				if l.Type != DiffLineAdd {
					continue
				}
				trimmed := strings.TrimSpace(l.Content)
				if sym := symbolName(trimmed); sym != "" && !seen[sym] {
					seen[sym] = true
					d.symbols = append(d.symbols, sym)
				}
				if fixHintRe.MatchString(trimmed) {
					fixHits++
				}
				if perfHintRe.MatchString(trimmed) {
					perfHits++
				}
			}
		}
		df = append(df, d)
	}
	n := len(files)

	// --- type ---
	ctype := "chore"
	switch {
	case nDocs == n:
		ctype = "docs"
	case nTests == n:
		ctype = "test"
	case nCI == n:
		ctype = "ci"
	case nBuild == n:
		ctype = "build"
	case nStyle == n:
		ctype = "style"
	case nRenam == n || (nRenam > 0 && totalAdd == 0 && totalDel == 0):
		ctype = "refactor"
	case nAdded > 0 && nAdded >= n-nTests-nDocs:
		ctype = "feat"
	case fixHits > 0 && totalAdd <= 3*max(totalDel, 1)+40:
		ctype = "fix"
	case perfHits > 1:
		ctype = "perf"
	case nDeleted == n:
		ctype = "refactor"
	case totalDel > totalAdd*2 && totalDel > 10:
		ctype = "refactor"
	case newSymbolCount(df) > 0:
		ctype = "feat"
	case fixHits > 0:
		ctype = "fix"
	default:
		ctype = "chore"
	}

	scope := commitScope(files)

	// --- summary ---
	verb := "update"
	switch {
	case nAdded == n:
		verb = "add"
	case nDeleted == n:
		verb = "remove"
	case nRenam == n:
		verb = "rename"
	case ctype == "fix":
		verb = "fix"
	case ctype == "refactor":
		verb = "refactor"
	}

	var object string
	syms := allSymbols(df)
	switch {
	case (ctype == "feat" || verb == "add") && len(syms) > 0 && len(syms) <= 3:
		object = joinHuman(syms)
	case n == 1:
		object = path.Base(files[0].Path)
	case n == 2:
		object = path.Base(files[0].Path) + " and " + path.Base(files[1].Path)
	default:
		object = fmt.Sprintf("%d files", n)
		if scope == "" {
			if dir := commonDir(files); dir != "" {
				object += " in " + dir
			}
		}
	}
	if ctype == "docs" && n == 1 && verb == "update" {
		object = path.Base(files[0].Path)
	}

	head := ctype
	if scope != "" {
		head += "(" + scope + ")"
	}
	subject := head + ": " + verb + " " + object
	if len(subject) > maxSubjectLen {
		subject = head + ": " + verb + " " + fmt.Sprintf("%d files", n)
		if len(subject) > maxSubjectLen {
			subject = subject[:maxSubjectLen]
		}
	}
	subject = strings.TrimRight(subject, ". ")

	// --- body ---
	var body strings.Builder
	sort.SliceStable(df, func(a, b int) bool { return df[a].diff.Path < df[b].diff.Path })
	const maxBodyFiles = 15
	for i, d := range df {
		if i == maxBodyFiles {
			fmt.Fprintf(&body, "- ...and %d more files\n", len(df)-maxBodyFiles)
			break
		}
		f := d.diff
		var line string
		switch f.Status {
		case DiffStatusAdded:
			line = fmt.Sprintf("- add %s (+%d)", f.Path, f.Additions)
		case DiffStatusDeleted:
			line = fmt.Sprintf("- remove %s (-%d)", f.Path, f.Deletions)
		case DiffStatusRenamed:
			line = fmt.Sprintf("- rename %s -> %s", f.OldPath, f.Path)
			if f.Additions+f.Deletions > 0 {
				line += fmt.Sprintf(" (+%d/-%d)", f.Additions, f.Deletions)
			}
		case DiffStatusBinary:
			line = fmt.Sprintf("- update binary %s", f.Path)
		default:
			line = fmt.Sprintf("- update %s (+%d/-%d)", f.Path, f.Additions, f.Deletions)
		}
		if len(d.symbols) > 0 {
			shown := d.symbols
			if len(shown) > 4 {
				shown = shown[:4]
			}
			line += ": " + strings.Join(shown, ", ")
			if len(d.symbols) > 4 {
				line += fmt.Sprintf(" +%d more", len(d.symbols)-4)
			}
		}
		body.WriteString(line + "\n")
	}
	fmt.Fprintf(&body, "\n%d file(s) changed, %d insertion(s)(+), %d deletion(s)(-)", n, totalAdd, totalDel)
	return subject, body.String()
}

func symbolName(line string) string {
	for _, re := range []*regexp.Regexp{goFuncRe, goTypeRe, jsFuncRe, jsConstRe, pyDefRe, rustFnRe} {
		if m := re.FindStringSubmatch(line); len(m) == 2 {
			return m[1]
		}
	}
	return ""
}

func newSymbolCount(df []draftFile) int {
	n := 0
	for _, d := range df {
		n += len(d.symbols)
	}
	return n
}

func allSymbols(df []draftFile) []string {
	var out []string
	seen := make(map[string]bool)
	for _, d := range df {
		for _, s := range d.symbols {
			if !seen[s] {
				seen[s] = true
				out = append(out, s)
			}
		}
	}
	return out
}

func joinHuman(items []string) string {
	switch len(items) {
	case 0:
		return ""
	case 1:
		return items[0]
	case 2:
		return items[0] + " and " + items[1]
	default:
		return strings.Join(items[:len(items)-1], ", ") + " and " + items[len(items)-1]
	}
}

func fileCategory(p string) string {
	lp := strings.ToLower(p)
	base := path.Base(lp)
	ext := path.Ext(base)
	switch {
	case strings.HasPrefix(lp, ".github/") || strings.HasPrefix(lp, ".gitlab-ci") || strings.HasPrefix(lp, ".circleci/") ||
		base == "jenkinsfile" || base == ".travis.yml" || base == "azure-pipelines.yml":
		return "ci"
	case strings.HasSuffix(base, "_test.go") || strings.Contains(base, ".test.") || strings.Contains(base, ".spec.") ||
		strings.HasPrefix(base, "test_") || strings.HasPrefix(lp, "test/") || strings.HasPrefix(lp, "tests/") ||
		strings.Contains(lp, "/__tests__/") || strings.Contains(lp, "/testdata/"):
		return "test"
	case ext == ".md" || ext == ".mdx" || ext == ".rst" || ext == ".adoc" || strings.HasPrefix(lp, "docs/") ||
		base == "license" || base == "changelog" || base == "authors":
		return "docs"
	case base == "go.mod" || base == "go.sum" || base == "package.json" || base == "package-lock.json" ||
		base == "pnpm-lock.yaml" || base == "yarn.lock" || base == "bun.lockb" || base == "cargo.toml" || base == "cargo.lock" ||
		base == "makefile" || base == "dockerfile" || base == "pyproject.toml" || base == "requirements.txt" ||
		base == "tsconfig.json" || strings.HasPrefix(base, "vite.config") || base == "build.gradle":
		return "build"
	case base == ".editorconfig" || base == ".prettierrc" || base == ".eslintrc" || strings.HasPrefix(base, ".prettierrc") ||
		strings.HasPrefix(base, ".eslintrc") || base == ".golangci.yml":
		return "style"
	}
	return "code"
}

// commitScope picks a short scope: the deepest common directory's base name,
// skipping generic container dirs (internal, src, pkg, apps, lib).
func commitScope(files []protocol.GitFileDiff) string {
	dir := commonDir(files)
	if dir == "" {
		if len(files) == 1 {
			base := path.Base(files[0].Path)
			if ext := path.Ext(base); ext != "" && ext != base {
				base = strings.TrimSuffix(base, ext)
			}
			return scopeToken(base)
		}
		return ""
	}
	parts := strings.Split(dir, "/")
	generic := map[string]bool{"internal": true, "src": true, "pkg": true, "apps": true, "lib": true, "cmd": true, "packages": true}
	for i := len(parts) - 1; i >= 0; i-- {
		if !generic[parts[i]] {
			return scopeToken(parts[i])
		}
	}
	return scopeToken(parts[len(parts)-1])
}

func scopeToken(s string) string {
	s = strings.ToLower(strings.TrimPrefix(s, "."))
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		}
	}
	out := b.String()
	if len(out) > 20 {
		out = out[:20]
	}
	return out
}

func commonDir(files []protocol.GitFileDiff) string {
	var common []string
	for i, f := range files {
		dir := path.Dir(f.Path)
		if dir == "." {
			return ""
		}
		parts := strings.Split(dir, "/")
		if i == 0 {
			common = parts
			continue
		}
		k := 0
		for k < len(common) && k < len(parts) && common[k] == parts[k] {
			k++
		}
		common = common[:k]
		if len(common) == 0 {
			return ""
		}
	}
	return strings.Join(common, "/")
}
