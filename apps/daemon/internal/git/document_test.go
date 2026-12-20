package git

import (
	"context"
	"encoding/base64"
	"errors"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

func TestWorkspaceDocumentNamesAndEncoding(t *testing.T) {
	requireGit(t)
	ctx := context.Background()
	m, _, _ := newTestManager(t)
	dir := initRepo(t, map[string]string{"data.csv": "same"})
	repo, err := m.AddRepository(ctx, dir, "demo")
	if err != nil {
		t.Fatal(err)
	}
	wt := mainWorktree(t, m, repo.ID)

	// Even identical revisions do not make " data.csv" and "data.csv" interchangeable.
	const name = " data.csv"
	writeFile(t, filepath.Join(dir, name), "same")
	results, err := m.SearchFiles(ctx, wt.ID, "data.csv", 10)
	if err != nil || len(results) != 2 || results[1].Path != name {
		t.Fatalf("search: %+v %v", results, err)
	}
	before, err := m.ReadFile(ctx, wt.ID, name)
	if err != nil || before.Path != name {
		t.Fatalf("open: %+v %v", before, err)
	}
	if _, err = m.WriteRevision(ctx, wt.ID, name, "changed", "", before.Revision); err != nil {
		t.Fatal(err)
	}
	if readFile(t, filepath.Join(dir, name)) != "changed" || readFile(t, filepath.Join(dir, "data.csv")) != "same" {
		t.Fatal("save targeted the wrong file")
	}

	original := strings.Repeat("x", 10000) + "\x00data"
	writeFile(t, filepath.Join(dir, "binary"), original)
	read, err := m.ReadFile(ctx, wt.ID, "binary")
	if err != nil || read.Encoding != "base64" || read.Content != base64.StdEncoding.EncodeToString([]byte(original)) {
		t.Fatal("binary data beyond the Git sniff window must remain binary", err)
	}
	if _, err = m.WriteRevision(ctx, wt.ID, "binary", strings.Repeat("x", MaxReadFileBytes+1), "utf-8", read.Revision); err == nil {
		t.Fatal("saved a document that cannot be reopened")
	}
	if readFile(t, filepath.Join(dir, "binary")) != original {
		t.Fatal("failed save changed the original")
	}
}

func TestDocumentCommitRechecksRoleAndRevision(t *testing.T) {
	requireGit(t)
	ctx := context.Background()
	m, _, _ := newTestManager(t)
	dir := initRepo(t, map[string]string{"sub/example": "original"})
	repo, err := m.AddRepository(ctx, dir, "demo")
	if err != nil {
		t.Fatal(err)
	}
	wt := mainWorktree(t, m, repo.ID)
	p := protocol.FSWriteFileParams{WorktreeID: wt.ID, Path: "sub/example", Content: "new"}
	allow := func() bool { return true }
	if _, err := m.SaveDocument(ctx, p, false, allow); rpcCode(err) != protocol.ErrCodeConflict {
		t.Fatalf("unversioned overwrite: %v", err)
	}
	file, err := m.ReadFile(ctx, wt.ID, p.Path)
	if err != nil {
		t.Fatal(err)
	}
	p.ExpectedRevision = file.Revision
	for _, copyOnly := range []bool{false, true} {
		attempt := p
		if copyOnly {
			attempt.Path = "sub/copy"
		}
		calls := 0
		downgrade := func() bool { calls++; return calls == 1 }
		if _, err := m.SaveDocument(ctx, attempt, copyOnly, downgrade); rpcCode(err) != protocol.ErrCodePermissionDenied {
			t.Fatalf("unpublished role change: %v", err)
		}
	}
	if readFile(t, filepath.Join(dir, p.Path)) != "original" {
		t.Fatal("overwrote original despite downgrade")
	}
	if files, err := os.ReadDir(filepath.Join(dir, "sub")); err != nil || len(files) != 1 {
		t.Fatalf("copy or temporary left behind: %+v %v", files, err)
	}
	if err := os.Rename(filepath.Join(dir, "sub"), filepath.Join(dir, "moved")); err != nil {
		t.Fatal(err)
	}
	if _, err := m.SaveDocument(ctx, p, false, allow); rpcCode(err) != protocol.ErrCodeConflict {
		t.Fatalf("missing original: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "sub")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("save recreated removed folder: %v", err)
	}
	if len(m.locks) != 0 {
		t.Fatal("document locks leaked")
	}
}

func TestWorkspaceDocumentDoesNotReplaceSocket(t *testing.T) {
	requireGit(t)
	if runtime.GOOS == "windows" {
		t.Skip("Unix socket")
	}
	ctx := context.Background()
	m, _, _ := newTestManager(t)
	dir := initRepo(t, map[string]string{"data": "same"})
	repo, err := m.AddRepository(ctx, dir, "demo")
	if err != nil {
		t.Fatal(err)
	}
	wt := mainWorktree(t, m, repo.ID)
	sock, err := net.Listen("unix", filepath.Join(dir, "dev.sock"))
	if err != nil {
		t.Skipf("Unix socket unavailable: %v", err)
	}
	defer sock.Close()
	if _, err := m.ReadFile(ctx, wt.ID, "dev.sock"); err == nil {
		t.Fatal("read socket")
	}
	if _, err := m.WriteFile(ctx, wt.ID, "dev.sock", "text", ""); err == nil {
		t.Fatal("replaced socket")
	}
}

func TestSearchRespectsIgnoredFilesInEmptyIndex(t *testing.T) {
	requireGit(t)
	ctx := context.Background()
	m, _, _ := newTestManager(t)
	dir := initRepo(t, map[string]string{"demo": "ignored"})
	repo, err := m.AddRepository(ctx, dir, "demo")
	if err != nil {
		t.Fatal(err)
	}
	wt := mainWorktree(t, m, repo.ID)
	gitCmd(t, dir, "rm", "--cached", "demo")
	writeFile(t, filepath.Join(dir, ".gitignore"), "*\n")
	if files, err := m.SearchFiles(ctx, wt.ID, "", 20); err != nil || len(files) != 0 {
		t.Fatalf("ignored results: %+v %v", files, err)
	}
}
