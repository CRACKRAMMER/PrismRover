package git

import (
	"context"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"os"
	"path/filepath"
	"testing"
)

func TestFolderWorkspace(t *testing.T) {
	ctx := context.Background()
	m, _, _ := newTestManager(t)
	root := t.TempDir()
	t.Setenv("PATH", t.TempDir())
	for k, v := range map[string]string{"sales.csv": "orders\n1", "prover.yaml": "[invalid"} {
		if err := os.WriteFile(filepath.Join(root, k), []byte(v), 0600); err != nil {
			t.Fatal(err)
		}
	}
	repo, err := m.AddRepository(ctx, root, "")
	if err != nil || repo.Kind != "folder" || repo.Config != nil || repo.DefaultBranch != "" {
		t.Fatal(repo, err)
	}
	wt := mainWorktree(t, m, repo.ID)
	again, err := m.AddRepository(ctx, root, "")
	if err != nil || again.ID != repo.ID || mainWorktree(t, m, again.ID).ID != wt.ID || wt.GitEnabled() {
		t.Fatal(again, wt, err)
	}
	if _, err = m.Status(ctx, wt.ID); err == nil {
		t.Fatal("accepted Git")
	}
	if _, err = m.CreateWorktree(ctx, protocol.WorktreeCreateParams{RepoID: repo.ID, Branch: "bad"}); err == nil {
		t.Fatal("created linked workspace")
	}
	if cp, err := m.CreateCheckpoint(ctx, "thread_1", wt.ID, 1, ""); err != nil || cp.ID != "" {
		t.Fatal(cp, err)
	}
	if hits, err := m.SearchFiles(ctx, wt.ID, "sales", 8); err != nil || len(hits) != 1 {
		t.Fatal(hits, err)
	}
	if ls, _ := os.ReadDir(root); len(ls) != 2 {
		t.Fatal(ls)
	}
}
func TestMixedRoots(t *testing.T) {
	requireGit(t)
	ctx := context.Background()
	m, _, _ := newTestManager(t)
	dir := initRepo(t, map[string]string{"inner/data.csv": "one"})
	r, err := m.AddRepository(ctx, dir, "")
	if err != nil {
		t.Fatal(err)
	}
	f, err := m.AddRepository(ctx, filepath.Join(dir, "inner"), "")
	if err != nil || f.ID == r.ID || f.Path == r.Path {
		t.Fatal(f, err)
	}
	if _, err = m.Status(ctx, mainWorktree(t, m, f.ID).ID); err == nil {
		t.Fatal("nested folder reached parent repository")
	}
	if _, err = m.Status(ctx, mainWorktree(t, m, r.ID).ID); err != nil {
		t.Fatal(err)
	}
}
