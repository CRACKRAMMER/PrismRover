package git

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/config"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/store"
)

// ============================================================================
// Test helpers
// ============================================================================

type recordedEvent struct {
	method  string
	payload any
}

type recordingPublisher struct {
	mu     sync.Mutex
	events []recordedEvent
}

func (r *recordingPublisher) PublishDurable(_ context.Context, _ string, method string, payload any) (protocol.StoredEvent, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.events = append(r.events, recordedEvent{method: method, payload: payload})
	return protocol.StoredEvent{EventID: int64(len(r.events)), Method: method}, nil
}

func (r *recordingPublisher) PublishEphemeral(method string, payload any) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.events = append(r.events, recordedEvent{method: method, payload: payload})
}

func (r *recordingPublisher) fsChangedContains(worktreeID, path string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, ev := range r.events {
		if ev.method != protocol.EventFSChanged {
			continue
		}
		n, ok := ev.payload.(protocol.FSChangedNotification)
		if !ok || n.WorktreeID != worktreeID {
			continue
		}
		for _, p := range n.Paths {
			if p == path {
				return true
			}
		}
	}
	return false
}

func requireGit(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not available")
	}
	// Isolate from the developer's global/system git config (signing, hooks, templates).
	t.Setenv("GIT_CONFIG_GLOBAL", filepath.Join(t.TempDir(), "gitconfig-global"))
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	t.Setenv("GIT_AUTHOR_NAME", "Rover Test")
	t.Setenv("GIT_AUTHOR_EMAIL", "rover@test.local")
	t.Setenv("GIT_COMMITTER_NAME", "Rover Test")
	t.Setenv("GIT_COMMITTER_EMAIL", "rover@test.local")
}

func realPath(t *testing.T, p string) string {
	t.Helper()
	r, err := filepath.EvalSymlinks(p)
	if err != nil {
		t.Fatalf("EvalSymlinks(%s): %v", p, err)
	}
	return r
}

func gitCmd(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("git %s failed: %v\n%s", strings.Join(args, " "), err, stderr.String())
	}
	return stdout.String()
}

func gitOK(dir string, args ...string) bool {
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	return cmd.Run() == nil
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func readFile(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return string(b)
}

func initRepo(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "demo-repo")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	gitCmd(t, dir, "init", "-q", "-b", "main")
	gitCmd(t, dir, "config", "user.name", "Rover Test")
	gitCmd(t, dir, "config", "user.email", "rover@test.local")
	gitCmd(t, dir, "config", "commit.gpgsign", "false")
	for name, content := range files {
		writeFile(t, filepath.Join(dir, filepath.FromSlash(name)), content)
	}
	gitCmd(t, dir, "add", "-A")
	gitCmd(t, dir, "commit", "-q", "-m", "initial commit")
	return realPath(t, dir)
}

func newTestManager(t *testing.T) (*Manager, *recordingPublisher, string) {
	t.Helper()
	base := t.TempDir()
	st, err := store.Open(filepath.Join(base, "proverd.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	dataDir := filepath.Join(base, "data")
	cfg := &config.Config{NodeID: "node_test", NodeName: "test", DataDir: dataDir}
	pub := &recordingPublisher{}
	m := NewManager(st, cfg, pub)
	t.Cleanup(m.Stop)
	return m, pub, dataDir
}

func mainWorktree(t *testing.T, m *Manager, repoID string) protocol.Worktree {
	t.Helper()
	wts, err := m.ListWorktrees(context.Background(), repoID)
	if err != nil {
		t.Fatalf("ListWorktrees: %v", err)
	}
	for _, wt := range wts {
		if wt.IsMain {
			return wt
		}
	}
	t.Fatalf("main worktree not found among %d worktrees", len(wts))
	return protocol.Worktree{}
}

func rpcCode(err error) int {
	var rpcErr *protocol.RPCError
	if errors.As(err, &rpcErr) {
		return rpcErr.Code
	}
	return 0
}

func findDiff(files []protocol.GitFileDiff, path string) *protocol.GitFileDiff {
	for i := range files {
		if files[i].Path == path {
			return &files[i]
		}
	}
	return nil
}

func findStatus(files []protocol.GitFileStatus, path string) *protocol.GitFileStatus {
	for i := range files {
		if files[i].Path == path {
			return &files[i]
		}
	}
	return nil
}

func boolPtr(b bool) *bool { return &b }

const sharedProverYAML = `worktree:
  sharedDirectories:
    - node_modules
  setupCommands:
    - echo setup-ok
`

// ============================================================================
// Worktree lifecycle: create + shared dir symlink + setupCommands + safe remove
// ============================================================================

func TestWorktreeLifecycleSharedDirsSetupAndSafeRemove(t *testing.T) {
	requireGit(t)
	if runtime.GOOS == "windows" {
		t.Skip("setup command uses POSIX echo semantics")
	}
	ctx := context.Background()
	m, _, dataDir := newTestManager(t)

	repoDir := initRepo(t, map[string]string{
		"README.md":   "# demo\n",
		".gitignore":  "node_modules/\n",
		"prover.yaml": sharedProverYAML,
	})
	writeFile(t, filepath.Join(repoDir, "node_modules", "pkg", "index.js"), "module.exports = 42;\n")

	repo, err := m.AddRepository(ctx, repoDir, "")
	if err != nil {
		t.Fatalf("AddRepository: %v", err)
	}
	if repo.DefaultBranch != "main" {
		t.Fatalf("defaultBranch = %q, want main", repo.DefaultBranch)
	}
	if repo.Config == nil || repo.Config.Worktree == nil || len(repo.Config.Worktree.SharedDirectories) != 1 {
		t.Fatalf("prover.yaml not loaded: %+v", repo.Config)
	}
	// Re-adding the same path must be idempotent.
	again, err := m.AddRepository(ctx, filepath.Join(repoDir, "."), "renamed")
	if err != nil || again.ID != repo.ID || again.Name != "renamed" {
		t.Fatalf("re-add: id=%s name=%s err=%v (want id %s)", again.ID, again.Name, err, repo.ID)
	}
	main := mainWorktree(t, m, repo.ID)
	if !samePath(main.Path, repoDir) || main.Branch != "main" {
		t.Fatalf("main worktree = %+v", main)
	}

	res, err := m.CreateWorktree(ctx, protocol.WorktreeCreateParams{RepoID: repo.ID, Branch: "feature/login"})
	if err != nil {
		t.Fatalf("CreateWorktree: %v", err)
	}
	wt := res.Worktree
	wantPath := filepath.Join(realPath(t, dataDir), "worktrees", slugify(again.Name), "feature-login")
	if !samePath(wt.Path, wantPath) {
		t.Fatalf("worktree path = %s, want %s", wt.Path, wantPath)
	}
	if wt.Branch != "feature/login" || wt.BaseBranch != "main" || wt.IsMain {
		t.Fatalf("unexpected worktree metadata: %+v", wt)
	}

	// Shared directory is a symlink to the main checkout's node_modules.
	linkPath := filepath.Join(wt.Path, "node_modules")
	fi, err := os.Lstat(linkPath)
	if err != nil || fi.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("node_modules is not a symlink: fi=%v err=%v", fi, err)
	}
	if target, _ := os.Readlink(linkPath); !samePath(target, filepath.Join(repoDir, "node_modules")) {
		t.Fatalf("symlink target = %s", target)
	}
	if got := readFile(t, filepath.Join(linkPath, "pkg", "index.js")); got != "module.exports = 42;\n" {
		t.Fatalf("shared file content = %q", got)
	}
	if len(wt.SharedLinks) != 1 || wt.SharedLinks[0].Kind != LinkKindSymlink || wt.SharedLinks[0].RelativePath != "node_modules" {
		t.Fatalf("sharedLinks = %+v", wt.SharedLinks)
	}
	if !strings.Contains(strings.Join(res.SetupLogs, "\n"), "setup-ok") {
		t.Fatalf("setup logs missing command output: %v", res.SetupLogs)
	}

	// The shared link must never show up as a change (managed info/exclude + filters).
	st, err := m.Status(ctx, wt.ID)
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if !st.Clean || st.Branch != "feature/login" {
		t.Fatalf("new worktree status not clean: %+v", st)
	}
	if out := gitCmd(t, wt.Path, "status", "--porcelain"); strings.TrimSpace(out) != "" {
		t.Fatalf("raw git status shows shared link: %q", out)
	}

	// Commit in the worktree and verify live ahead/additions enrichment.
	if _, err := m.WriteFile(ctx, wt.ID, "login.go", "package login\n\nfunc Login() {}\n", "utf-8"); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	if _, err := m.Stage(ctx, protocol.GitStageParams{WorktreeID: wt.ID, All: true}); err != nil {
		t.Fatalf("Stage all: %v", err)
	}
	if _, err := m.Commit(ctx, protocol.GitCommitParams{WorktreeID: wt.ID, Message: "feat(login): add Login"}); err != nil {
		t.Fatalf("Commit: %v", err)
	}
	wts, err := m.ListWorktrees(ctx, repo.ID)
	if err != nil || len(wts) != 2 {
		t.Fatalf("ListWorktrees = %d, %v", len(wts), err)
	}
	for _, w := range wts {
		if w.ID == wt.ID && (w.Ahead != 1 || w.Behind != 0 || w.Additions != 3) {
			t.Fatalf("enriched stats wrong: ahead=%d behind=%d additions=%d", w.Ahead, w.Behind, w.Additions)
		}
	}

	if _, err := m.RemoveWorktree(ctx, protocol.WorktreeRemoveParams{WorktreeID: main.ID}); rpcCode(err) != protocol.ErrCodePermissionDenied {
		t.Fatalf("removing main worktree should be denied, got %v", err)
	}

	// A refused removal must leave the watcher and shared links functional.
	if err := m.WatchWorktree(ctx, wt.ID); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(wt.Path, "local.txt"), "unfinished")
	if _, err := m.RemoveWorktree(ctx, protocol.WorktreeRemoveParams{WorktreeID: wt.ID}); err == nil {
		t.Fatal("removed a dirty worktree without force")
	}
	if watched := m.WatchedWorktrees(); len(watched) != 1 || watched[0] != wt.ID {
		t.Fatal("failed removal stopped watching", watched)
	}
	if !IsSharedLink(linkPath) {
		t.Fatal("failed removal dropped the shared link")
	}
	removed, err := m.RemoveWorktree(ctx, protocol.WorktreeRemoveParams{WorktreeID: wt.ID, Force: true, DeleteBranch: true})
	if err != nil || !removed {
		t.Fatalf("RemoveWorktree: removed=%v err=%v", removed, err)
	}
	if _, err := os.Stat(wt.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("worktree dir still exists: %v", err)
	}
	if got := readFile(t, filepath.Join(repoDir, "node_modules", "pkg", "index.js")); got != "module.exports = 42;\n" {
		t.Fatalf("SOURCE node_modules damaged after remove: %q", got)
	}
	if gitOK(repoDir, "show-ref", "--verify", "--quiet", "refs/heads/feature/login") {
		t.Fatalf("branch feature/login should be deleted")
	}
	if wts, _ := m.ListWorktrees(ctx, repo.ID); len(wts) != 1 {
		t.Fatalf("expected only main worktree after removal, got %d", len(wts))
	}
}

func TestLinkSharedDirectoryIdempotentAndSafeUnlink(t *testing.T) {
	base := t.TempDir()
	src := filepath.Join(base, "src-modules")
	writeFile(t, filepath.Join(src, "a.js"), "a")
	dst := filepath.Join(base, "wt", "node_modules")

	kind, err := LinkSharedDirectory(src, dst)
	if err != nil {
		t.Fatalf("LinkSharedDirectory: %v", err)
	}
	wantKind := LinkKindSymlink
	if runtime.GOOS == "windows" {
		wantKind = LinkKindJunction
	}
	if kind != wantKind {
		t.Fatalf("kind = %s, want %s", kind, wantKind)
	}
	if kind2, err := LinkSharedDirectory(src, dst); err != nil || kind2 != kind {
		t.Fatalf("second link not idempotent: %s %v", kind2, err)
	}
	if !IsSharedLink(dst) {
		t.Fatalf("IsSharedLink(dst) = false")
	}
	if err := UnlinkSharedDirectory(dst); err != nil {
		t.Fatalf("UnlinkSharedDirectory: %v", err)
	}
	if readFile(t, filepath.Join(src, "a.js")) != "a" {
		t.Fatalf("source content lost after unlink")
	}
	if err := removeDirLink(src); err == nil {
		t.Fatalf("removeDirLink must refuse real directories")
	}
	if _, err := LinkSharedDirectory("relative/src", dst); err == nil {
		t.Fatalf("relative paths must be rejected")
	}
}

// ============================================================================
// Structured diff parsing
// ============================================================================

const sampleDiff = "diff --git a/main.go b/main.go\n" +
	"index 1111111..2222222 100644\n" +
	"--- a/main.go\n" +
	"+++ b/main.go\n" +
	"@@ -1,3 +1,5 @@ package main\n" +
	" package main\n" +
	"-import \"fmt\"\n" +
	"+import (\n" +
	"+\t\"fmt\"\n" +
	"+)\n" +
	" func main() {}\n" +
	"@@ -10,3 +12,3 @@ func x() {\n" +
	"-\ta := 1\n" +
	"--- a/fake\n" +
	"+\ta := 2\n" +
	"+++ b/fake\n" +
	" \treturn\n" +
	"diff --git a/new.ts b/new.ts\n" +
	"new file mode 100644\n" +
	"index 0000000..3333333\n" +
	"--- /dev/null\n" +
	"+++ b/new.ts\n" +
	"@@ -0,0 +1,2 @@\n" +
	"+export const a = 1;\n" +
	"+-- tricky\n" +
	"diff --git a/old.txt b/old.txt\n" +
	"deleted file mode 100644\n" +
	"index 4444444..0000000\n" +
	"--- a/old.txt\n" +
	"+++ /dev/null\n" +
	"@@ -1 +0,0 @@\n" +
	"-bye\n" +
	"\\ No newline at end of file\n" +
	"diff --git a/src/a.py b/src/b.py\n" +
	"similarity index 90%\n" +
	"rename from src/a.py\n" +
	"rename to src/b.py\n" +
	"index 5555555..6666666 100644\n" +
	"--- a/src/a.py\n" +
	"+++ b/src/b.py\n" +
	"@@ -1 +1 @@\n" +
	"-x = 1\n" +
	"+x = 2\n" +
	"diff --git a/img.png b/img.png\n" +
	"index 7777777..8888888 100644\n" +
	"Binary files a/img.png and b/img.png differ\n" +
	"diff --git \"a/dir with space/\\303\\251t\\303\\251.md\" \"b/dir with space/\\303\\251t\\303\\251.md\"\n" +
	"index 9999999..aaaaaaa 100644\n" +
	"--- \"a/dir with space/\\303\\251t\\303\\251.md\"\n" +
	"+++ \"b/dir with space/\\303\\251t\\303\\251.md\"\n" +
	"@@ -1 +1 @@\n" +
	"-old\n" +
	"+new\n"

func TestParseUnifiedDiff(t *testing.T) {
	files := ParseUnifiedDiff(sampleDiff)
	if len(files) != 6 {
		t.Fatalf("parsed %d files, want 6: %+v", len(files), files)
	}

	mg := findDiff(files, "main.go")
	if mg == nil || mg.Status != DiffStatusModified || mg.Language != "go" {
		t.Fatalf("main.go = %+v", mg)
	}
	if mg.Additions != 5 || mg.Deletions != 3 || len(mg.Hunks) != 2 {
		t.Fatalf("main.go stats: +%d -%d hunks=%d", mg.Additions, mg.Deletions, len(mg.Hunks))
	}
	h1 := mg.Hunks[0]
	if h1.OldStart != 1 || h1.OldCount != 3 || h1.NewStart != 1 || h1.NewCount != 5 {
		t.Fatalf("hunk1 header parsed wrong: %+v", h1)
	}
	want := []protocol.GitDiffLine{
		{Type: DiffLineHunk, Content: "@@ -1,3 +1,5 @@ package main"},
		{Type: DiffLineContext, OldLine: 1, NewLine: 1, Content: "package main"},
		{Type: DiffLineDel, OldLine: 2, Content: "import \"fmt\""},
		{Type: DiffLineAdd, NewLine: 2, Content: "import ("},
		{Type: DiffLineAdd, NewLine: 3, Content: "\t\"fmt\""},
		{Type: DiffLineAdd, NewLine: 4, Content: ")"},
		{Type: DiffLineContext, OldLine: 3, NewLine: 5, Content: "func main() {}"},
	}
	if len(h1.Lines) != len(want) {
		t.Fatalf("hunk1 lines = %+v", h1.Lines)
	}
	for i := range want {
		if h1.Lines[i] != want[i] {
			t.Fatalf("hunk1 line %d = %+v, want %+v", i, h1.Lines[i], want[i])
		}
	}
	h2 := mg.Hunks[1]
	if h2.Lines[2].Type != DiffLineDel || h2.Lines[2].Content != "-- a/fake" || h2.Lines[2].OldLine != 11 {
		t.Fatalf("in-hunk '--- ' line misparsed: %+v", h2.Lines[2])
	}
	if h2.Lines[4].Type != DiffLineAdd || h2.Lines[4].Content != "++ b/fake" || h2.Lines[4].NewLine != 13 {
		t.Fatalf("in-hunk '+++ ' line misparsed: %+v", h2.Lines[4])
	}
	if !strings.HasPrefix(mg.RawPatch, "diff --git a/main.go b/main.go\n") || !strings.Contains(mg.RawPatch, "+++ b/fake\n") {
		t.Fatalf("rawPatch incomplete: %q", mg.RawPatch)
	}

	nt := findDiff(files, "new.ts")
	if nt == nil || nt.Status != DiffStatusAdded || nt.Additions != 2 || nt.Language != "typescript" || nt.OldPath != "" {
		t.Fatalf("new.ts = %+v", nt)
	}
	od := findDiff(files, "old.txt")
	if od == nil || od.Status != DiffStatusDeleted || od.Deletions != 1 || len(od.Hunks) != 1 || len(od.Hunks[0].Lines) != 2 {
		t.Fatalf("old.txt = %+v", od)
	}
	rn := findDiff(files, "src/b.py")
	if rn == nil || rn.Status != DiffStatusRenamed || rn.OldPath != "src/a.py" || rn.Language != "python" || rn.Additions != 1 {
		t.Fatalf("src/b.py = %+v", rn)
	}
	bin := findDiff(files, "img.png")
	if bin == nil || bin.Status != DiffStatusBinary || len(bin.Hunks) != 0 {
		t.Fatalf("img.png = %+v", bin)
	}
	q := findDiff(files, "dir with space/été.md")
	if q == nil || q.Language != "markdown" || q.Additions != 1 || q.Deletions != 1 {
		t.Fatalf("quoted path not decoded: %+v", files[5])
	}
	if len(ParseUnifiedDiff("")) != 0 {
		t.Fatalf("empty diff should yield no files")
	}
}

// ============================================================================
// Review loop: diff, file + patch staging, draft commit, commit
// ============================================================================

func numberedLines(n int, override map[int]string) string {
	var b strings.Builder
	for i := 1; i <= n; i++ {
		if v, ok := override[i]; ok {
			b.WriteString(v + "\n")
			continue
		}
		b.WriteString("line " + strings.Repeat("x", i%3) + string(rune('a'+i%26)) + "\n")
	}
	return b.String()
}

func TestDiffStagePatchAndCommit(t *testing.T) {
	requireGit(t)
	ctx := context.Background()
	m, _, _ := newTestManager(t)
	repoDir := initRepo(t, map[string]string{"app.txt": numberedLines(20, nil)})
	repo, err := m.AddRepository(ctx, repoDir, "demo")
	if err != nil {
		t.Fatal(err)
	}
	wt := mainWorktree(t, m, repo.ID)

	writeFile(t, filepath.Join(repoDir, "app.txt"), numberedLines(20, map[int]string{2: "CHANGED TWO", 19: "CHANGED NINETEEN"}))
	writeFile(t, filepath.Join(repoDir, "notes.md"), "hello\nworld\n")

	diff, err := m.Diff(ctx, protocol.GitDiffParams{WorktreeID: wt.ID})
	if err != nil {
		t.Fatalf("Diff: %v", err)
	}
	app := findDiff(diff.Files, "app.txt")
	if app == nil || len(app.Hunks) != 2 || app.Additions != 2 || app.Deletions != 2 {
		t.Fatalf("app.txt unstaged diff = %+v", app)
	}
	var sawDel, sawAdd bool
	for _, l := range app.Hunks[0].Lines {
		if l.Type == DiffLineDel && l.OldLine == 2 {
			sawDel = true
		}
		if l.Type == DiffLineAdd && l.NewLine == 2 && l.Content == "CHANGED TWO" {
			sawAdd = true
		}
	}
	if !sawDel || !sawAdd {
		t.Fatalf("line numbers wrong in hunk 1: %+v", app.Hunks[0].Lines)
	}
	notes := findDiff(diff.Files, "notes.md")
	if notes == nil || notes.Status != DiffStatusAdded || notes.Additions != 2 || notes.Language != "markdown" {
		t.Fatalf("untracked notes.md should appear as added: %+v", notes)
	}
	if diff.TotalAdditions != 4 || diff.TotalDeletions != 2 {
		t.Fatalf("totals = +%d -%d", diff.TotalAdditions, diff.TotalDeletions)
	}

	// Path filter.
	only, err := m.Diff(ctx, protocol.GitDiffParams{WorktreeID: wt.ID, Path: "notes.md"})
	if err != nil || len(only.Files) != 1 || only.Files[0].Path != "notes.md" {
		t.Fatalf("path-filtered diff = %+v, %v", only.Files, err)
	}

	// Hunk-level staging: build a patch with only the first hunk.
	idx := strings.Index(app.RawPatch, "\n@@ ")
	second := strings.Index(app.RawPatch[idx+1:], "\n@@ ")
	if idx < 0 || second < 0 {
		t.Fatalf("unexpected rawPatch: %q", app.RawPatch)
	}
	firstHunkPatch := app.RawPatch[:idx+1+second+1]
	st, err := m.Stage(ctx, protocol.GitStageParams{WorktreeID: wt.ID, Patch: firstHunkPatch})
	if err != nil {
		t.Fatalf("Stage patch: %v", err)
	}
	fs := findStatus(st.Files, "app.txt")
	if fs == nil || !fs.Staged || fs.IndexStatus != "M" || fs.WorktreeStatus != "M" {
		t.Fatalf("app.txt should be partially staged (MM): %+v", fs)
	}
	staged, err := m.Diff(ctx, protocol.GitDiffParams{WorktreeID: wt.ID, Staged: true})
	if err != nil {
		t.Fatal(err)
	}
	sApp := findDiff(staged.Files, "app.txt")
	if len(staged.Files) != 1 || sApp == nil || len(sApp.Hunks) != 1 || sApp.Hunks[0].NewStart > 2 {
		t.Fatalf("staged diff should contain only hunk 1: %+v", staged.Files)
	}
	unstaged, _ := m.Diff(ctx, protocol.GitDiffParams{WorktreeID: wt.ID})
	if u := findDiff(unstaged.Files, "app.txt"); u == nil || len(u.Hunks) != 1 || u.Hunks[0].OldStart < 10 {
		t.Fatalf("unstaged diff should contain only hunk 2: %+v", u)
	}

	// Reverse the patch to unstage the hunk again.
	if _, err := m.Stage(ctx, protocol.GitStageParams{WorktreeID: wt.ID, Patch: firstHunkPatch, Unstage: true}); err != nil {
		t.Fatalf("Unstage patch: %v", err)
	}
	if staged, _ := m.Diff(ctx, protocol.GitDiffParams{WorktreeID: wt.ID, Staged: true}); len(staged.Files) != 0 {
		t.Fatalf("staged diff should be empty after reverse patch: %+v", staged.Files)
	}

	// File-level staging and unstaging of an untracked file.
	st, err = m.Stage(ctx, protocol.GitStageParams{WorktreeID: wt.ID, Paths: []string{"notes.md"}})
	if err != nil {
		t.Fatalf("Stage paths: %v", err)
	}
	if fs := findStatus(st.Files, "notes.md"); fs == nil || fs.IndexStatus != "A" || !fs.Staged || fs.Additions != 2 {
		t.Fatalf("notes.md should be staged as added: %+v", fs)
	}
	st, err = m.Stage(ctx, protocol.GitStageParams{WorktreeID: wt.ID, Paths: []string{"notes.md"}, Unstage: true})
	if err != nil {
		t.Fatalf("Unstage paths: %v", err)
	}
	if fs := findStatus(st.Files, "notes.md"); fs == nil || fs.IndexStatus != "?" || fs.Staged {
		t.Fatalf("notes.md should be untracked again: %+v", fs)
	}
	if _, err := m.Stage(ctx, protocol.GitStageParams{WorktreeID: wt.ID, Paths: []string{"../outside"}}); rpcCode(err) != protocol.ErrCodePermissionDenied {
		t.Fatalf("staging ../outside must be rejected, got %v", err)
	}
	if _, err := m.Stage(ctx, protocol.GitStageParams{WorktreeID: wt.ID}); rpcCode(err) != protocol.ErrCodeInvalidParams {
		t.Fatalf("empty stage request must be invalid, got %v", err)
	}

	// Stage everything, draft a Conventional Commit, then commit.
	if _, err := m.Stage(ctx, protocol.GitStageParams{WorktreeID: wt.ID, All: true}); err != nil {
		t.Fatalf("Stage all: %v", err)
	}
	draft, err := m.DraftCommit(ctx, protocol.GitDraftCommitParams{WorktreeID: wt.ID})
	if err != nil {
		t.Fatalf("DraftCommit: %v", err)
	}
	conv := regexp.MustCompile(`^(feat|fix|docs|test|chore|refactor|build|ci|perf|style)(\([a-z0-9_-]+\))?: \S.*$`)
	if !conv.MatchString(draft.Subject) || len(draft.Subject) > 72 {
		t.Fatalf("draft subject not conventional: %q", draft.Subject)
	}
	if !strings.Contains(draft.Body, "notes.md") || !strings.Contains(draft.Body, "app.txt") {
		t.Fatalf("draft body should list files: %q", draft.Body)
	}

	commit, err := m.Commit(ctx, protocol.GitCommitParams{WorktreeID: wt.ID, Message: draft.Subject + "\n\n" + draft.Body})
	if err != nil {
		t.Fatalf("Commit: %v", err)
	}
	if head := strings.TrimSpace(gitCmd(t, repoDir, "rev-parse", "HEAD")); head != commit.CommitSHA || commit.Summary != draft.Subject {
		t.Fatalf("commit result = %+v, HEAD = %s", commit, head)
	}
	st, err = m.Status(ctx, wt.ID)
	if err != nil || !st.Clean || st.HeadSHA != commit.CommitSHA {
		t.Fatalf("status after commit = %+v, %v", st, err)
	}
	if _, err := m.Commit(ctx, protocol.GitCommitParams{WorktreeID: wt.ID, Message: "nothing"}); rpcCode(err) != protocol.ErrCodeGitError {
		t.Fatalf("empty commit should fail with GitError, got %v", err)
	}
	amend, err := m.Commit(ctx, protocol.GitCommitParams{WorktreeID: wt.ID, Message: "chore: reword", Amend: true})
	if err != nil || amend.Summary != "chore: reword" {
		t.Fatalf("amend = %+v, %v", amend, err)
	}
}

func TestDraftConventionalCommitHeuristics(t *testing.T) {
	docs := []protocol.GitFileDiff{{Path: "docs/guide.md", Status: DiffStatusModified, Additions: 3, Deletions: 1}}
	if s, _ := DraftConventionalCommit(docs); !strings.HasPrefix(s, "docs") {
		t.Fatalf("docs subject = %q", s)
	}
	feat := []protocol.GitFileDiff{{
		Path: "apps/daemon/internal/git/manager.go", Status: DiffStatusAdded, Additions: 2,
		Hunks: []protocol.GitDiffHunk{{Lines: []protocol.GitDiffLine{
			{Type: DiffLineAdd, Content: "func (m *Manager) CreateCheckpoint(ctx context.Context) error {"},
			{Type: DiffLineAdd, Content: "func NewManager() *Manager {"},
		}}},
	}}
	s, body := DraftConventionalCommit(feat)
	if s != "feat(git): add CreateCheckpoint and NewManager" {
		t.Fatalf("feat subject = %q", s)
	}
	if !strings.Contains(body, "add apps/daemon/internal/git/manager.go (+2)") {
		t.Fatalf("feat body = %q", body)
	}
	fix := []protocol.GitFileDiff{{
		Path: "internal/pty/manager.go", Status: DiffStatusModified, Additions: 2, Deletions: 1,
		Hunks: []protocol.GitDiffHunk{{Lines: []protocol.GitDiffLine{
			{Type: DiffLineDel, Content: "\treturn nil"},
			{Type: DiffLineAdd, Content: "\t// fix race when the session exits early"},
			{Type: DiffLineAdd, Content: "\treturn err"},
		}}},
	}}
	if s, _ := DraftConventionalCommit(fix); s != "fix(pty): fix manager.go" {
		t.Fatalf("fix subject = %q", s)
	}
}

// ============================================================================
// Hidden checkpoints: isolation, diff, rollback
// ============================================================================

func TestCheckpointDoesNotTouchIndexOrHEAD(t *testing.T) {
	requireGit(t)
	ctx := context.Background()
	m, _, _ := newTestManager(t)
	repoDir := initRepo(t, map[string]string{"a.txt": "a0\n", "b.txt": "b0\n", ".gitignore": "*.log\n"})
	repo, err := m.AddRepository(ctx, repoDir, "")
	if err != nil {
		t.Fatal(err)
	}
	wt := mainWorktree(t, m, repo.ID)

	writeFile(t, filepath.Join(repoDir, "a.txt"), "a1 staged\n")
	gitCmd(t, repoDir, "add", "a.txt")
	writeFile(t, filepath.Join(repoDir, "b.txt"), "b1 unstaged\n")
	writeFile(t, filepath.Join(repoDir, "c.txt"), "c untracked\n")
	writeFile(t, filepath.Join(repoDir, "debug.log"), "ignored\n")

	statusBefore := gitCmd(t, repoDir, "status", "--porcelain=v1")
	cachedBefore := gitCmd(t, repoDir, "diff", "--cached")
	headBefore := strings.TrimSpace(gitCmd(t, repoDir, "rev-parse", "HEAD"))
	indexBefore := readFile(t, filepath.Join(repoDir, ".git", "index"))

	cp, err := m.CreateCheckpoint(ctx, "thread_1", wt.ID, 1, "turn one: edit a/b, add c")
	if err != nil {
		t.Fatalf("CreateCheckpoint: %v", err)
	}

	if indexAfter := readFile(t, filepath.Join(repoDir, ".git", "index")); indexAfter != indexBefore {
		t.Fatalf("real .git/index was modified by checkpoint")
	}
	if h := strings.TrimSpace(gitCmd(t, repoDir, "rev-parse", "HEAD")); h != headBefore {
		t.Fatalf("HEAD moved: %s -> %s", headBefore, h)
	}
	if s := gitCmd(t, repoDir, "status", "--porcelain=v1"); s != statusBefore {
		t.Fatalf("git status changed:\nbefore:\n%s\nafter:\n%s", statusBefore, s)
	}
	if c := gitCmd(t, repoDir, "diff", "--cached"); c != cachedBefore {
		t.Fatalf("staged changes altered by checkpoint")
	}

	if cp.Ref != "refs/prover/checkpoints/thread_1/1" || cp.Turn != 1 || cp.ThreadID != "thread_1" {
		t.Fatalf("checkpoint metadata = %+v", cp)
	}
	if sha := strings.TrimSpace(gitCmd(t, repoDir, "rev-parse", cp.Ref)); sha != cp.CommitSHA {
		t.Fatalf("ref %s = %s, want %s", cp.Ref, sha, cp.CommitSHA)
	}
	if parent := strings.TrimSpace(gitCmd(t, repoDir, "rev-parse", cp.CommitSHA+"^1")); parent != headBefore {
		t.Fatalf("checkpoint parent = %s, want HEAD %s", parent, headBefore)
	}
	for file, want := range map[string]string{"a.txt": "a1 staged\n", "b.txt": "b1 unstaged\n", "c.txt": "c untracked\n"} {
		if got := gitCmd(t, repoDir, "show", cp.CommitSHA+":"+file); got != want {
			t.Fatalf("checkpoint %s = %q, want %q", file, got, want)
		}
	}
	if gitOK(repoDir, "cat-file", "-e", cp.CommitSHA+":debug.log") {
		t.Fatalf("ignored file must not be captured in checkpoint")
	}
	if cp.FilesChanged != 3 || cp.Additions != 3 || cp.Deletions != 2 {
		t.Fatalf("checkpoint stats = files %d +%d -%d", cp.FilesChanged, cp.Additions, cp.Deletions)
	}
	if branches := gitCmd(t, repoDir, "branch", "--list"); strings.Contains(branches, "prover") {
		t.Fatalf("checkpoint leaked into branches: %s", branches)
	}

	cps, err := m.ListCheckpoints(ctx, "thread_1")
	if err != nil || len(cps) != 1 || cps[0].ID != cp.ID {
		t.Fatalf("ListCheckpoints = %+v, %v", cps, err)
	}
	if _, err := m.CreateCheckpoint(ctx, "../evil", wt.ID, 2, ""); rpcCode(err) != protocol.ErrCodeInvalidParams {
		t.Fatalf("unsafe thread id must be rejected, got %v", err)
	}
}

func TestCheckpointDiffAndRollbackPreservesSharedLinks(t *testing.T) {
	requireGit(t)
	ctx := context.Background()
	m, pub, _ := newTestManager(t)
	repoDir := initRepo(t, map[string]string{
		"a.txt":       "base\n",
		"b.txt":       "keep\n",
		".gitignore":  "node_modules/\n*.log\n",
		"prover.yaml": "worktree:\n  sharedDirectories: [node_modules]\n",
	})
	writeFile(t, filepath.Join(repoDir, "node_modules", "dep", "index.js"), "dep\n")
	repo, err := m.AddRepository(ctx, repoDir, "")
	if err != nil {
		t.Fatal(err)
	}
	created, err := m.CreateWorktree(ctx, protocol.WorktreeCreateParams{RepoID: repo.ID, Branch: "agent/one", RunSetupCommands: boolPtr(false)})
	if err != nil {
		t.Fatalf("CreateWorktree: %v", err)
	}
	wt := created.Worktree
	headBefore := strings.TrimSpace(gitCmd(t, wt.Path, "rev-parse", "HEAD"))

	// Turn 1.
	if _, err := m.WriteFile(ctx, wt.ID, "a.txt", "turn1\n", "utf-8"); err != nil {
		t.Fatal(err)
	}
	if _, err := m.WriteFile(ctx, wt.ID, "c.txt", "c1\n", ""); err != nil {
		t.Fatal(err)
	}
	cp1, err := m.CreateCheckpoint(ctx, "thread_rb", wt.ID, 1, "turn 1")
	if err != nil {
		t.Fatalf("cp1: %v", err)
	}

	// Turn 2.
	writeFile(t, filepath.Join(wt.Path, "a.txt"), "turn2\n")
	if err := os.Remove(filepath.Join(wt.Path, "b.txt")); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(wt.Path, "d", "e.txt"), "new\n")
	writeFile(t, filepath.Join(wt.Path, "build.log"), "ignored log\n")
	cp2, err := m.CreateCheckpoint(ctx, "thread_rb", wt.ID, 2, "turn 2")
	if err != nil {
		t.Fatalf("cp2: %v", err)
	}
	if cp2.FilesChanged != 3 {
		t.Fatalf("cp2 per-turn filesChanged = %d, want 3", cp2.FilesChanged)
	}

	d2, err := m.DiffCheckpoint(ctx, cp2.ID)
	if err != nil {
		t.Fatalf("DiffCheckpoint(cp2): %v", err)
	}
	if d2.BaseRef != cp1.CommitSHA || len(d2.Files) != 3 {
		t.Fatalf("cp2 diff base=%s files=%+v", d2.BaseRef, d2.Files)
	}
	if f := findDiff(d2.Files, "a.txt"); f == nil || f.Status != DiffStatusModified {
		t.Fatalf("cp2 a.txt = %+v", f)
	}
	if f := findDiff(d2.Files, "b.txt"); f == nil || f.Status != DiffStatusDeleted {
		t.Fatalf("cp2 b.txt = %+v", f)
	}
	if f := findDiff(d2.Files, "d/e.txt"); f == nil || f.Status != DiffStatusAdded {
		t.Fatalf("cp2 d/e.txt = %+v", f)
	}
	d1, err := m.DiffCheckpoint(ctx, cp1.ID)
	if err != nil || d1.BaseRef != headBefore || len(d1.Files) != 2 || findDiff(d1.Files, "c.txt") == nil {
		t.Fatalf("cp1 diff = %+v, %v", d1, err)
	}

	preview, err := m.PreviewRollback(ctx, cp1.ID)
	if err != nil {
		t.Fatal(err)
	}
	// Post-checkpoint change that the rollback must also discard.
	writeFile(t, filepath.Join(wt.Path, "late.txt"), "late\n")

	if _, err := m.RollbackCheckpoint(ctx, protocol.CheckpointRollbackParams{ThreadID: "other", CheckpointID: cp1.ID}); rpcCode(err) != protocol.ErrCodeInvalidParams {
		t.Fatalf("rollback with wrong thread must fail, got %v", err)
	}
	if _, err = m.RollbackCheckpoint(ctx, protocol.CheckpointRollbackParams{ThreadID: "thread_rb", CheckpointID: cp1.ID, ExpectedRevision: preview.Revision}); rpcCode(err) != protocol.ErrCodeConflict {
		t.Fatalf("stale preview: %v", err)
	}
	preview, err = m.PreviewRollback(ctx, cp1.ID)
	if err != nil || preview.Changed == 0 {
		t.Fatal(preview, err)
	}
	rb, err := m.RollbackCheckpoint(ctx, protocol.CheckpointRollbackParams{ThreadID: "thread_rb", CheckpointID: cp1.ID, ExpectedRevision: preview.Revision})
	if err != nil {
		t.Fatalf("RollbackCheckpoint: %v", err)
	}
	if !rb.RolledBack || rb.RestoredTurn != 1 || rb.Checkpoint.ID != cp1.ID {
		t.Fatalf("rollback result = %+v", rb)
	}

	if got := readFile(t, filepath.Join(wt.Path, "a.txt")); got != "turn1\n" {
		t.Fatalf("a.txt after rollback = %q", got)
	}
	if got := readFile(t, filepath.Join(wt.Path, "b.txt")); got != "keep\n" {
		t.Fatalf("b.txt not restored: %q", got)
	}
	if got := readFile(t, filepath.Join(wt.Path, "c.txt")); got != "c1\n" {
		t.Fatalf("c.txt (part of cp1) lost: %q", got)
	}
	for _, gone := range []string{"d/e.txt", "d", "late.txt"} {
		if _, err := os.Lstat(filepath.Join(wt.Path, filepath.FromSlash(gone))); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("%s should be removed by rollback (err=%v)", gone, err)
		}
	}
	if got := readFile(t, filepath.Join(wt.Path, "build.log")); got != "ignored log\n" {
		t.Fatalf("ignored file must be preserved: %q", got)
	}
	if !IsSharedLink(filepath.Join(wt.Path, "node_modules")) {
		t.Fatalf("shared node_modules link was not preserved")
	}
	if got := readFile(t, filepath.Join(repoDir, "node_modules", "dep", "index.js")); got != "dep\n" {
		t.Fatalf("shared source damaged: %q", got)
	}
	if h := strings.TrimSpace(gitCmd(t, wt.Path, "rev-parse", "HEAD")); h != headBefore {
		t.Fatalf("rollback moved HEAD")
	}
	if c := gitCmd(t, wt.Path, "diff", "--cached"); c != "" {
		t.Fatalf("rollback touched the index: %q", c)
	}
	if backups := gitCmd(t, wt.Path, "for-each-ref", "refs/prover/backups/"); strings.TrimSpace(backups) == "" {
		t.Fatalf("expected a pre-rollback backup ref")
	}
	if !pub.fsChangedContains(wt.ID, "a.txt") {
		t.Fatalf("rollback should publish fs.changed for a.txt")
	}

	// Rolling forward to cp2 is possible (checkpoints are kept).
	if _, err := m.RollbackCheckpoint(ctx, protocol.CheckpointRollbackParams{ThreadID: "thread_rb", CheckpointID: cp2.ID}); err != nil {
		t.Fatalf("roll forward: %v", err)
	}
	if got := readFile(t, filepath.Join(wt.Path, "d", "e.txt")); got != "new\n" {
		t.Fatalf("roll forward d/e.txt = %q", got)
	}
	if _, err := os.Lstat(filepath.Join(wt.Path, "b.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("roll forward should delete b.txt again")
	}
	if _, err := m.DiffCheckpoint(ctx, "cp_missing"); rpcCode(err) != protocol.ErrCodeNotFound {
		t.Fatalf("missing checkpoint should be NotFound, got %v", err)
	}
}

// ============================================================================
// Filesystem: path containment + read/write/list + watcher
// ============================================================================

func TestFSPathTraversalRejected(t *testing.T) {
	requireGit(t)
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires privileges on Windows")
	}
	ctx := context.Background()
	m, pub, _ := newTestManager(t)
	repoDir := initRepo(t, map[string]string{"src/main.go": "package main\n"})
	repo, err := m.AddRepository(ctx, repoDir, "")
	if err != nil {
		t.Fatal(err)
	}
	wt := mainWorktree(t, m, repo.ID)

	outside := filepath.Join(t.TempDir(), "outside")
	writeFile(t, filepath.Join(outside, "secret.txt"), "top secret\n")
	if err := os.Symlink(outside, filepath.Join(repoDir, "escape")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, "secret.txt"), filepath.Join(repoDir, "escape-file")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("src", filepath.Join(repoDir, "inner-link")); err != nil {
		t.Fatal(err)
	}

	for _, p := range []string{"../outside/secret.txt", "/etc/passwd", "escape/secret.txt", "escape-file", ".git/config", "src/../../x"} {
		if _, err := m.ReadFile(ctx, wt.ID, p); rpcCode(err) != protocol.ErrCodePermissionDenied {
			t.Fatalf("ReadFile(%q) must be denied, got %v", p, err)
		}
	}
	for _, p := range []string{"../pwned.txt", "escape/pwned.txt", "escape-file", ".git/hooks/pre-commit", "/tmp/pwned.txt", "src/../../pwned.txt"} {
		if _, err := m.WriteFile(ctx, wt.ID, p, "pwned", "utf-8"); rpcCode(err) != protocol.ErrCodePermissionDenied {
			t.Fatalf("WriteFile(%q) must be denied, got %v", p, err)
		}
	}
	if _, err := os.Stat(filepath.Join(outside, "pwned.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("write escaped through symlink")
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(repoDir), "pwned.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("write escaped via ..")
	}
	if got := readFile(t, filepath.Join(outside, "secret.txt")); got != "top secret\n" {
		t.Fatalf("outside file modified: %q", got)
	}
	if _, err := m.ListTree(ctx, wt.ID, "escape"); rpcCode(err) != protocol.ErrCodePermissionDenied {
		t.Fatalf("ListTree through escaping symlink must be denied, got %v", err)
	}

	// Legit operations.
	w, err := m.WriteFile(ctx, wt.ID, "src/new/dir/file.txt", "hello\n", "utf-8")
	if err != nil || w.BytesWritten != 6 || w.Path != "src/new/dir/file.txt" {
		t.Fatalf("WriteFile legit = %+v, %v", w, err)
	}
	r, err := m.ReadFile(ctx, wt.ID, "src/new/dir/file.txt")
	if err != nil || r.Content != "hello\n" || r.Encoding != "utf-8" || r.Size != 6 {
		t.Fatalf("ReadFile = %+v, %v", r, err)
	}
	if r, err := m.ReadFile(ctx, wt.ID, "inner-link/main.go"); err != nil || r.Content != "package main\n" {
		t.Fatalf("internal symlink read = %+v, %v", r, err)
	}
	bin := []byte{0, 1, 2, 255}
	if _, err := m.WriteFile(ctx, wt.ID, "bin.dat", base64.StdEncoding.EncodeToString(bin), "base64"); err != nil {
		t.Fatalf("WriteFile base64: %v", err)
	}
	rb, err := m.ReadFile(ctx, wt.ID, "bin.dat")
	if err != nil || rb.Encoding != "base64" || rb.Content != base64.StdEncoding.EncodeToString(bin) {
		t.Fatalf("binary read = %+v, %v", rb, err)
	}
	if _, err := m.WriteFile(ctx, wt.ID, "x.txt", "!!", "base64"); rpcCode(err) != protocol.ErrCodeInvalidParams {
		t.Fatalf("invalid base64 must be rejected, got %v", err)
	}
	if _, err := m.ReadFile(ctx, wt.ID, "missing.txt"); rpcCode(err) != protocol.ErrCodeNotFound {
		t.Fatalf("missing file should be NotFound, got %v", err)
	}

	entries, err := m.ListTree(ctx, wt.ID, "")
	if err != nil {
		t.Fatalf("ListTree: %v", err)
	}
	if len(entries) == 0 || !entries[0].IsDir {
		t.Fatalf("directories should sort first: %+v", entries)
	}
	names := map[string]bool{}
	for _, e := range entries {
		names[e.Name] = true
	}
	if names[".git"] || !names["src"] || !names["bin.dat"] {
		t.Fatalf("ListTree names = %v", names)
	}
	sub, err := m.ListTree(ctx, wt.ID, "src")
	if err != nil || len(sub) != 2 || sub[0].Path != "src/new" || sub[1].Path != "src/main.go" || sub[1].Size != int64(len("package main\n")) {
		t.Fatalf("ListTree(src) = %+v, %v", sub, err)
	}
	if !pub.fsChangedContains(wt.ID, "src/new/dir/file.txt") {
		t.Fatalf("WriteFile should publish fs.changed")
	}
}

func TestWatcherPublishesFSChanged(t *testing.T) {
	requireGit(t)
	ctx := context.Background()
	m, pub, _ := newTestManager(t)
	m.SetWatchInterval(40 * time.Millisecond)
	repoDir := initRepo(t, map[string]string{"README.md": "hi\n"})
	repo, err := m.AddRepository(ctx, repoDir, "")
	if err != nil {
		t.Fatal(err)
	}
	wt := mainWorktree(t, m, repo.ID)

	if err := m.WatchWorktree(ctx, wt.ID); err != nil {
		t.Fatalf("WatchWorktree: %v", err)
	}
	if err := m.WatchWorktree(ctx, wt.ID); err != nil {
		t.Fatalf("WatchWorktree must be idempotent: %v", err)
	}
	if ids := m.WatchedWorktrees(); len(ids) != 1 || ids[0] != wt.ID {
		t.Fatalf("WatchedWorktrees = %v", ids)
	}
	time.Sleep(150 * time.Millisecond) // allow the baseline scan to complete

	writeFile(t, filepath.Join(repoDir, "pkg", "watched.txt"), "change\n")
	deadline := time.Now().Add(5 * time.Second)
	for !pub.fsChangedContains(wt.ID, "pkg/watched.txt") {
		if time.Now().After(deadline) {
			t.Fatalf("no fs.changed event for pkg/watched.txt")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err := os.Remove(filepath.Join(repoDir, "README.md")); err != nil {
		t.Fatal(err)
	}
	deadline = time.Now().Add(5 * time.Second)
	for !pub.fsChangedContains(wt.ID, "README.md") {
		if time.Now().After(deadline) {
			t.Fatalf("no fs.changed event for deleted README.md")
		}
		time.Sleep(20 * time.Millisecond)
	}

	m.UnwatchWorktree(wt.ID)
	if ids := m.WatchedWorktrees(); len(ids) != 0 {
		t.Fatalf("watcher still registered: %v", ids)
	}
	m.Stop()
	if err := m.WatchWorktree(ctx, wt.ID); rpcCode(err) != protocol.ErrCodeConflict {
		t.Fatalf("WatchWorktree after Stop should fail, got %v", err)
	}
}

func TestWorktreeBaseDirDiffBaseRefAndPush(t *testing.T) {
	requireGit(t)
	ctx := context.Background()
	m, _, _ := newTestManager(t)

	// Create a bare remote repository.
	bareDir := filepath.Join(t.TempDir(), "remote.git")
	if err := os.MkdirAll(bareDir, 0o755); err != nil {
		t.Fatal(err)
	}
	gitCmd(t, bareDir, "init", "-q", "--bare")

	customBase := filepath.Join(t.TempDir(), "custom-worktrees")
	repoDir := initRepo(t, map[string]string{
		"README.md":   "hello\n",
		"prover.yaml": "worktree:\n  baseDir: " + filepath.ToSlash(customBase) + "\n",
	})
	gitCmd(t, repoDir, "remote", "add", "origin", bareDir)
	gitCmd(t, repoDir, "push", "-q", "-u", "origin", "main")

	repo, err := m.AddRepository(ctx, repoDir, "custom-repo")
	if err != nil {
		t.Fatalf("AddRepository: %v", err)
	}
	if repo.RemoteURL != bareDir {
		t.Fatalf("remoteUrl = %q, want %q", repo.RemoteURL, bareDir)
	}

	created, err := m.CreateWorktree(ctx, protocol.WorktreeCreateParams{
		RepoID: repo.ID,
		Branch: "feat/push-test",
		Name:   "push-wt",
	})
	if err != nil {
		t.Fatalf("CreateWorktree: %v", err)
	}
	wt := created.Worktree
	wantPath := filepath.Join(realPath(t, customBase), "push-wt")
	if !samePath(wt.Path, wantPath) {
		t.Fatalf("custom baseDir path = %s, want %s", wt.Path, wantPath)
	}

	if _, err := m.WriteFile(ctx, wt.ID, "feature.go", "package feat\n\nfunc Run() {}\n", "utf-8"); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Stage(ctx, protocol.GitStageParams{WorktreeID: wt.ID, All: true}); err != nil {
		t.Fatal(err)
	}
	cm, err := m.Commit(ctx, protocol.GitCommitParams{WorktreeID: wt.ID, Message: "feat: add Run"})
	if err != nil {
		t.Fatal(err)
	}

	// Diff against baseRef="main" should show the committed feature.go addition.
	diff, err := m.Diff(ctx, protocol.GitDiffParams{WorktreeID: wt.ID, BaseRef: "main"})
	if err != nil {
		t.Fatalf("Diff(baseRef=main): %v", err)
	}
	if f := findDiff(diff.Files, "feature.go"); f == nil || f.Status != DiffStatusAdded || f.Additions != 3 {
		t.Fatalf("baseRef diff = %+v", diff.Files)
	}

	// Push to bare remote with SetUpstream.
	pushed, err := m.Push(ctx, protocol.GitPushParams{WorktreeID: wt.ID, SetUpstream: true})
	if err != nil || !pushed.Pushed {
		t.Fatalf("Push: res=%+v err=%v", pushed, err)
	}
	remoteSHA := strings.TrimSpace(gitCmd(t, bareDir, "rev-parse", "refs/heads/feat/push-test"))
	if remoteSHA != cm.CommitSHA {
		t.Fatalf("remote branch SHA = %s, want %s", remoteSHA, cm.CommitSHA)
	}
	st, err := m.Status(ctx, wt.ID)
	if err != nil || st.Upstream != "origin/feat/push-test" || st.Ahead != 0 || st.Behind != 0 {
		t.Fatalf("status after push = %+v, %v", st, err)
	}
}

func TestHiddenCheckpointExcludesProverYAMLSharedDirectories(t *testing.T) {
	requireGit(t)
	ctx := context.Background()
	m, _, _ := newTestManager(t)

	repoDir := initRepo(t, map[string]string{
		"main.go":     "package main\nfunc main() {}\n",
		"prover.yaml": "worktree:\n  sharedDirectories:\n    - node_modules\n    - .cache\n",
	})
	// Create unignored real sharedDirectories directly in the worktree (simulating
	// main worktree or Windows Junction where git add -A without pathspec would crawl everything).
	writeFile(t, filepath.Join(repoDir, "node_modules", "pkg", "huge.js"), "console.log('dep')\n")
	writeFile(t, filepath.Join(repoDir, ".cache", "turbo", "blob.bin"), "cache-data\n")

	repo, err := m.AddRepository(ctx, repoDir, "")
	if err != nil {
		t.Fatalf("AddRepository: %v", err)
	}
	wt := mainWorktree(t, m, repo.ID)

	// Turn 1 checkpoint
	writeFile(t, filepath.Join(repoDir, "main.go"), "package main\nfunc main() { println(1) }\n")
	cp1, err := m.CreateCheckpoint(ctx, "th_shared_excl", wt.ID, 1, "turn 1")
	if err != nil {
		t.Fatalf("CreateCheckpoint 1: %v", err)
	}

	treeFiles := gitCmd(t, repoDir, "ls-tree", "-r", "--name-only", cp1.CommitSHA)
	if strings.Contains(treeFiles, "node_modules") || strings.Contains(treeFiles, ".cache") {
		t.Fatalf("checkpoint tree MUST exclude prover.yaml sharedDirectories, got:\n%s", treeFiles)
	}
	if !strings.Contains(treeFiles, "main.go") {
		t.Fatalf("expected main.go in checkpoint tree, got:\n%s", treeFiles)
	}

	// Turn 2 modifies main.go and creates an extra file + mutates node_modules
	writeFile(t, filepath.Join(repoDir, "main.go"), "package main\nfunc main() { println(2) }\n")
	writeFile(t, filepath.Join(repoDir, "extra.txt"), "remove on rollback\n")
	writeFile(t, filepath.Join(repoDir, "node_modules", "pkg", "added.js"), "keep me\n")

	// Rollback to cp1 must restore main.go, remove extra.txt, and NEVER delete node_modules/.cache!
	rb, err := m.RollbackCheckpoint(ctx, protocol.CheckpointRollbackParams{
		ThreadID:     "th_shared_excl",
		CheckpointID: cp1.ID,
	})
	if err != nil || !rb.RolledBack {
		t.Fatalf("RollbackCheckpoint: %+v err=%v", rb, err)
	}
	if got := readFile(t, filepath.Join(repoDir, "main.go")); !strings.Contains(got, "println(1)") {
		t.Fatalf("expected main.go restored to turn 1, got %q", got)
	}
	if _, err := os.Stat(filepath.Join(repoDir, "extra.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected extra.txt removed on rollback, stat err=%v", err)
	}
	if got := readFile(t, filepath.Join(repoDir, "node_modules", "pkg", "added.js")); got != "keep me\n" {
		t.Fatalf("rollback must preserve sharedDirectories untouched, got %q", got)
	}
	if got := readFile(t, filepath.Join(repoDir, ".cache", "turbo", "blob.bin")); got != "cache-data\n" {
		t.Fatalf("rollback must preserve .cache untouched, got %q", got)
	}
}

func TestGitUnstageMethod(t *testing.T) {
	requireGit(t)
	ctx := context.Background()
	m, _, _ := newTestManager(t)

	repoDir := initRepo(t, map[string]string{"a.txt": "v1\n"})
	repo, err := m.AddRepository(ctx, repoDir, "")
	if err != nil {
		t.Fatal(err)
	}
	wt := mainWorktree(t, m, repo.ID)

	writeFile(t, filepath.Join(repoDir, "a.txt"), "v2\n")
	st1, err := m.Stage(ctx, protocol.GitStageParams{WorktreeID: wt.ID, Paths: []string{"a.txt"}})
	if err != nil || len(st1.Files) != 1 || !st1.Files[0].Staged {
		t.Fatalf("Stage failed: %+v err=%v", st1, err)
	}
	st2, err := m.Unstage(ctx, protocol.GitUnstageParams{WorktreeID: wt.ID, Paths: []string{"a.txt"}})
	if err != nil || len(st2.Files) != 1 || st2.Files[0].Staged {
		t.Fatalf("Unstage failed: %+v err=%v", st2, err)
	}
}

func TestCommitReviewConflictAndReplay(t *testing.T) {
	requireGit(t)
	ctx := context.Background()
	m, _, _ := newTestManager(t)
	dir := initRepo(t, map[string]string{"a": "before", "b": "before"})
	repo, err := m.AddRepository(ctx, dir, "demo")
	if err != nil {
		t.Fatal(err)
	}
	wt := mainWorktree(t, m, repo.ID)
	writeFile(t, filepath.Join(dir, "a"), "confirmed")
	gitCmd(t, dir, "add", "a")
	st, err := m.Status(ctx, wt.ID)
	if err != nil || st.IndexTree == "" {
		t.Fatal(st, err)
	}
	p := protocol.GitCommitParams{WorktreeID: wt.ID, Message: "review", Expected: &protocol.GitExpectation{Branch: st.Branch, HeadSHA: st.HeadSHA, IndexTree: st.IndexTree}}
	writeFile(t, filepath.Join(dir, "b"), "other")
	gitCmd(t, dir, "add", "b")
	if _, err = m.Commit(ctx, p); err == nil {
		t.Fatal("accepted stale review")
	}
	gitCmd(t, dir, "reset", "HEAD", "--", "b")
	runs := 0
	for range 2 {
		if _, err = m.RunOperation(ctx, "request-1", p, func(ctx context.Context) (any, error) {
			runs++
			return m.Commit(ctx, p)
		}); err != nil {
			t.Fatal(err)
		}
	}
	if runs != 1 || strings.TrimSpace(gitCmd(t, dir, "show", "HEAD:b")) != "before" {
		t.Fatal("duplicate or overbroad commit")
	}
}

func TestEditorConflictKeepsNewerContent(t *testing.T) {
	requireGit(t)
	ctx := context.Background()
	m, _, _ := newTestManager(t)
	dir := initRepo(t, map[string]string{"file": "base"})
	repo, err := m.AddRepository(ctx, dir, "demo")
	if err != nil {
		t.Fatal(err)
	}
	wt := mainWorktree(t, m, repo.ID)
	read, err := m.ReadFile(ctx, wt.ID, "file")
	if err != nil || read.Revision == "" {
		t.Fatal(read, err)
	}
	if _, err = m.WriteRevision(ctx, wt.ID, "file", "updated", "", read.Revision); err != nil {
		t.Fatal(err)
	}
	if _, err = m.WriteRevision(ctx, wt.ID, "file", "stale", "", read.Revision); err == nil {
		t.Fatal("stale save")
	}
	current, err := m.ReadFile(ctx, wt.ID, "file")
	if err != nil || current.Content != "updated" {
		t.Fatal(current, err)
	}
}

func TestCreateFileExclusiveCopy(t *testing.T) {
	requireGit(t)
	ctx := context.Background()
	m, _, _ := newTestManager(t)
	dir := initRepo(t, map[string]string{"原件.md": "hello"})
	repo, err := m.AddRepository(ctx, dir, "test")
	if err != nil {
		t.Fatal(err)
	}
	wt := mainWorktree(t, m, repo.ID)
	p := protocol.FSWriteFileParams{WorktreeID: wt.ID, Path: "原件.md", Content: "copy"}
	if _, err = m.CreateFile(ctx, p); err == nil {
		t.Fatal("overwrote source")
	}
	if runtime.GOOS != "windows" {
		p.Path = "alias"
		if err = os.Symlink(filepath.Join(dir, "原件.md"), filepath.Join(dir, p.Path)); err != nil {
			t.Fatal(err)
		}
		if _, err = m.CreateFile(ctx, p); err == nil {
			t.Fatal("followed final symlink")
		}
	}
	p.Path = "nested/副本.png"
	p.Encoding = "base64"
	p.Content = base64.StdEncoding.EncodeToString([]byte{137, 80, 78, 71, 0, 255})
	results := make(chan error, 2)
	for range 2 {
		go func() { _, err := m.CreateFile(ctx, p); results <- err }()
	}
	a, b := <-results, <-results
	if (a == nil) == (b == nil) {
		t.Fatal("expected exactly one copy", a, b)
	}
	file, err := m.ReadFile(ctx, wt.ID, p.Path)
	if err != nil || file.Content != p.Content {
		t.Fatal(err, file)
	}
	source, _ := m.ReadFile(ctx, wt.ID, "原件.md")
	if source.Content != "hello" {
		t.Fatal("source changed")
	}
}
