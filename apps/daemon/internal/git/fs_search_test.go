package git

import (
	"context"
	"path/filepath"
	"testing"
)

func TestSearchFilesRespectsGitignoreAndRanksMatches(t *testing.T) {
	requireGit(t)
	repoDir := initRepo(t, map[string]string{
		".gitignore":                             "ignored_dir/\n*.log\n",
		"apps/web/src/components/Composer.tsx":   "export const Composer = () => null;\n",
		"apps/web/src/components/Sidebar.tsx":    "export const Sidebar = () => null;\n",
		"apps/daemon/internal/agent/catalog.go":  "package agent\n",
	})
	writeFile(t, filepath.Join(repoDir, "ignored_dir", "secret.ts"), "ignored\n")
	writeFile(t, filepath.Join(repoDir, "debug.log"), "ignored\n")

	mgr, _, _ := newTestManager(t)
	ctx := context.Background()
	repo, err := mgr.AddRepository(ctx, repoDir, "demo")
	if err != nil {
		t.Fatalf("AddRepo: %v", err)
	}
	mainWT := mainWorktree(t, mgr, repo.ID)

	all, err := mgr.SearchFiles(ctx, mainWT.ID, "", 50)
	if err != nil {
		t.Fatalf("SearchFiles all: %v", err)
	}
	for _, f := range all {
		if f.Path == "ignored_dir/secret.ts" || f.Path == "debug.log" {
			t.Fatalf("gitignore entry should not be indexed: %s", f.Path)
		}
	}

	res, err := mgr.SearchFiles(ctx, mainWT.ID, "composer", 10)
	if err != nil {
		t.Fatalf("SearchFiles query: %v", err)
	}
	if len(res) == 0 || res[0].Path != "apps/web/src/components/Composer.tsx" {
		t.Fatalf("expected Composer.tsx ranked first, got %+v", res)
	}

	fuzzy, err := mgr.SearchFiles(ctx, mainWT.ID, "agcat", 10)
	if err != nil {
		t.Fatalf("SearchFiles fuzzy: %v", err)
	}
	if len(fuzzy) == 0 || fuzzy[0].Path != "apps/daemon/internal/agent/catalog.go" {
		t.Fatalf("expected catalog.go via fuzzy subsequence, got %+v", fuzzy)
	}
}
