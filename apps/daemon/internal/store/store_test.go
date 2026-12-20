package store

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

func TestStoreEventSourcingAndReplay(t *testing.T) {
	ctx := context.Background()
	s, err := Open(":memory:")
	if err != nil {
		t.Fatalf("Open memory store: %v", err)
	}
	defer s.Close()

	latest, err := s.LatestEventID(ctx)
	if err != nil || latest != 0 {
		t.Fatalf("expected latest=0, got %d (err=%v)", latest, err)
	}

	ev1, err := s.AppendEvent(ctx, "node", protocol.EventNodeAlert, map[string]string{"msg": "first"})
	if err != nil {
		t.Fatalf("AppendEvent 1: %v", err)
	}
	ev2, err := s.AppendEvent(ctx, "thread:1", protocol.EventThreadEvent, map[string]string{"msg": "second"})
	if err != nil {
		t.Fatalf("AppendEvent 2: %v", err)
	}
	ev3, err := s.AppendEvent(ctx, "thread:1", protocol.EventPermissionRequested, map[string]string{"msg": "third"})
	if err != nil {
		t.Fatalf("AppendEvent 3: %v", err)
	}

	if !(ev1.EventID < ev2.EventID && ev2.EventID < ev3.EventID) {
		t.Fatalf("expected strictly increasing event IDs: %d, %d, %d", ev1.EventID, ev2.EventID, ev3.EventID)
	}

	// Replay after ev1 with limit=1 tests pagination
	missed, hasMore, err := s.ListEventsAfter(ctx, ev1.EventID, 1)
	if err != nil {
		t.Fatalf("ListEventsAfter: %v", err)
	}
	if !hasMore || len(missed) != 1 || missed[0].EventID != ev2.EventID {
		t.Fatalf("expected [ev2] with hasMore=true, got %+v (hasMore=%v)", missed, hasMore)
	}

	// Replay remaining after ev2
	missed2, hasMore2, err := s.ListEventsAfter(ctx, ev2.EventID, 10)
	if err != nil {
		t.Fatalf("ListEventsAfter 2: %v", err)
	}
	if hasMore2 || len(missed2) != 1 || missed2[0].EventID != ev3.EventID {
		t.Fatalf("expected [ev3] with hasMore=false, got %+v (hasMore=%v)", missed2, hasMore2)
	}

	latest, err = s.LatestEventID(ctx)
	if err != nil || latest != ev3.EventID {
		t.Fatalf("expected latest=%d, got %d", ev3.EventID, latest)
	}
}

func TestStorePersistenceAcrossReopen(t *testing.T) {
	ctx := context.Background()
	dbFile := filepath.Join(t.TempDir(), "proverd.db")

	s, err := Open(dbFile)
	if err != nil {
		t.Fatalf("Open file store: %v", err)
	}

	repo := protocol.Repository{
		ID:            "repo_1",
		Name:          "PrismRover",
		Path:          "/workspace/prover",
		DefaultBranch: "main",
	}
	if err := s.UpsertRepository(ctx, repo); err != nil {
		t.Fatalf("UpsertRepository: %v", err)
	}

	wt := protocol.Worktree{
		ID:         "wt_1",
		RepoID:     "repo_1",
		Name:       "fix-conpty",
		Branch:     "wt/fix-conpty",
		BaseBranch: "main",
		Path:       "/workspace/prover/.worktrees/fix-conpty",
		TargetID:   "local",
		SharedLinks: []protocol.SharedDirectoryLink{
			{RelativePath: "node_modules", SourcePath: "/workspace/prover/node_modules", LinkPath: "/workspace/prover/.worktrees/fix-conpty/node_modules", Kind: "symlink"},
		},
	}
	if err := s.UpsertWorktree(ctx, wt); err != nil {
		t.Fatalf("UpsertWorktree: %v", err)
	}

	th := protocol.Thread{
		ID:         "th_1",
		WorktreeID: "wt_1",
		RepoID:     "repo_1",
		TargetID:   "local",
		Title:      "Fix Windows ConPTY resize",
		Provider:   "claude_code",
		Model:      "claude-sonnet-4-5",
		Status:     "blocked",
		ViewMode:   "chat",
		Policy:     "supervised",
	}
	if err := s.UpsertThread(ctx, th); err != nil {
		t.Fatalf("UpsertThread: %v", err)
	}

	if err := s.AppendThreadEvent(ctx, protocol.ThreadEvent{
		ID:       "tev_1",
		EventID:  1,
		ThreadID: "th_1",
		Turn:     1,
		Kind:     "user_message",
		Payload:  json.RawMessage(`{"text":"Fix resize race"}`),
	}); err != nil {
		t.Fatalf("AppendThreadEvent: %v", err)
	}

	if err := s.UpsertPermission(ctx, protocol.PermissionRequest{
		ID:         "perm_1",
		ThreadID:   "th_1",
		WorktreeID: "wt_1",
		NodeID:     "node_local",
		ActionKind: "shell",
		Title:      "Run go test ./...",
		Command:    "go test ./...",
		Source:     "native",
		Status:     "pending",
	}); err != nil {
		t.Fatalf("UpsertPermission: %v", err)
	}

	if err := s.UpsertSSHTarget(ctx, protocol.SSHTargetConfig{
		ID:            "ssh_hk",
		Name:          "HK-Bastion",
		Host:          "hk-bastion",
		Hostname:      "10.0.0.5",
		User:          "ubuntu",
		Port:          22,
		ControlMaster: true,
		AutoBootstrap: true,
	}); err != nil {
		t.Fatalf("UpsertSSHTarget: %v", err)
	}

	if err := s.Close(); err != nil {
		t.Fatalf("Close store: %v", err)
	}

	// Reopen and verify all records persisted intact
	s2, err := Open(dbFile)
	if err != nil {
		t.Fatalf("Reopen store: %v", err)
	}
	defer s2.Close()

	repos, err := s2.ListRepositories(ctx)
	if err != nil || len(repos) != 1 || repos[0].Name != "PrismRover" {
		t.Fatalf("unexpected repos after reopen: %+v (err=%v)", repos, err)
	}
	wts, err := s2.ListWorktrees(ctx, "repo_1")
	if err != nil || len(wts) != 1 || len(wts[0].SharedLinks) != 1 {
		t.Fatalf("unexpected worktrees after reopen: %+v (err=%v)", wts, err)
	}
	active, blocked, err := s2.CountThreadsByStatus(ctx)
	if err != nil || active != 0 || blocked != 1 {
		t.Fatalf("unexpected thread counts: active=%d blocked=%d err=%v", active, blocked, err)
	}
	pending, err := s2.CountPendingPermissions(ctx)
	if err != nil || pending != 1 {
		t.Fatalf("unexpected pending permissions: %d (err=%v)", pending, err)
	}
	targets, err := s2.ListSSHTargets(ctx)
	if err != nil || len(targets) != 1 || targets[0].Host != "hk-bastion" {
		t.Fatalf("unexpected ssh targets: %+v (err=%v)", targets, err)
	}
	events, err := s2.ListThreadEvents(ctx, "th_1", 0, 10)
	if err != nil || len(events) != 1 || events[0].Kind != "user_message" {
		t.Fatalf("unexpected thread events: %+v (err=%v)", events, err)
	}
}

func TestUpgradeFromV2PreservesWorkAndDeviceAccess(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "工作 space.sqlite")
	open := func() *Store {
		s, err := Open(path)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = s.Close() })
		return s
	}
	s := open()
	// Reconstruct the pre-pairing schema without modifying global migrations.
	if _, err := s.db.Exec("DROP TABLE paired_devices; DROP TABLE remote_listener; DELETE FROM schema_migrations WHERE version = 3"); err != nil {
		t.Fatal(err)
	}
	ev, err := s.AppendEvent(ctx, "thread:1", protocol.EventThreadEvent, map[string]string{"text": "before upgrade"})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = open()
	if list, err := s.Devices(); err != nil || len(list) != 0 {
		t.Fatalf("unexpected devices on upgrade: %v %v", list, err)
	}
	device := Device{ID: "phone", Name: "test", Digest: "d", Fingerprint: "f", Access: "view"}
	if err := s.SaveDevice(device); err != nil {
		t.Fatal(err)
	}
	if err := s.RememberRemotePort(41123); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = open()
	if list, err := s.Devices(); err != nil || len(list) != 1 || list[0] != device {
		t.Fatalf("device after reopen: %v %v", list, err)
	}
	if port, err := s.RemotePort(); err != nil || port != 41123 {
		t.Fatalf("port after reopen: %d %v", port, err)
	}
	if events, _, err := s.ListEventsAfter(ctx, 0, 10); err != nil || len(events) != 1 || events[0].EventID != ev.EventID {
		t.Fatalf("lost events: %v %v", events, err)
	}
}
