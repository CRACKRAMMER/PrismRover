package store

import (
	"context"
	"path/filepath"
	"slices"
	"testing"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

func TestFolderScopes(t *testing.T) {
	ctx := context.Background()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	db := filepath.Join(t.TempDir(), "data.sqlite")
	s, e := Open(db)
	must(e)
	paths := map[string]string{}
	for _, id := range []string{"a", "b", "c", "d"} {
		p, e := filepath.EvalSymlinks(t.TempDir())
		must(e)
		paths[id] = p
		must(s.UpsertRepository(ctx, protocol.Repository{ID: id, Name: id, Path: p}))
		must(s.UpsertWorktree(ctx, protocol.Worktree{ID: id, RepoID: id, Path: p, Name: id, IsMain: true}))
	}
	for _, id := range []string{"one", "two"} {
		must(s.UpsertThread(ctx, protocol.Thread{ID: id, RepoID: "a", WorktreeID: "a"}))
	}
	project := protocol.FolderLink{RepoID: "a", TargetID: "b"}
	session := protocol.FolderLink{RepoID: "a", ThreadID: "one", TargetID: "c"}
	must(s.ChangeFolder(ctx, project, false))
	must(s.ChangeFolder(ctx, session, false))
	for _, bad := range []protocol.FolderLink{project, session, {RepoID: "a", TargetID: "a"}, {RepoID: "b", ThreadID: "one", TargetID: "d"}, {RepoID: "b", TargetID: "missing"}} {
		if s.ChangeFolder(ctx, bad, false) == nil {
			t.Fatal("invalid link accepted", bad)
		}
	}
	must(s.Close())
	s, e = Open(db)
	must(e)
	defer s.Close()
	check := func(id string, expected ...string) {
		t.Helper()
		got, e := s.ThreadFolders(ctx, id)
		must(e)
		if !slices.Equal(got, expected) {
			t.Fatalf("%s: %v != %v", id, got, expected)
		}
	}
	check("one", paths["b"], paths["c"])
	check("two", paths["b"])
	must(s.ChangeFolder(ctx, project, true))
	check("one", paths["c"])
	check("two")
	if _, e := s.GetRepository(ctx, "b"); e != nil {
		t.Fatal("unlink removed target")
	}
	_, e = s.DeleteWorktree(ctx, "c")
	must(e)
	ls, e := s.FolderLinks(ctx, "")
	must(e)
	if len(ls) != 0 {
		t.Fatal("orphaned links", ls)
	}
}
