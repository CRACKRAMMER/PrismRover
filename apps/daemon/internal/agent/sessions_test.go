package agent

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/platform"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

func deskFixture(t *testing.T) (*Manager, string) {
	t.Helper()
	m, _, _, _, _ := newTestHarness(t, map[string]ProviderConfig{"acp": acpHelperProvider(t, "acp", "full")}, nil)
	th, err := m.CreateThread(context.Background(), protocol.ThreadCreateParams{WorktreeID: "wt_1", Provider: "acp", Title: "before"})
	if err != nil {
		t.Fatal(err)
	}
	return m, th.ID
}
func TestDeskProtectsAndPurges(t *testing.T) {
	m, id := deskFixture(t)
	ctx := context.Background()
	edit := func(action string, want bool) {
		t.Helper()
		err := m.EditDesk(ctx, DeskEdit{Action: action, ThreadID: id, ID: "client1", Confirm: true, Text: "after", Prompt: protocol.ThreadPromptParams{Text: "private"}}, true)
		if (err == nil) != want {
			t.Fatalf("%s: %v", action, err)
		}
	}
	edit("queue", true)
	edit("queue", true)
	edit("rename", true)
	edit("archive", false)
	edit("trash", false)
	if _, err := m.SetViewMode(ctx, id, "raw_cli"); err == nil {
		t.Fatal("bypassed queue")
	}
	var check Manager
	check.opts = m.opts
	if err := check.initDesk(ctx); err != nil {
		t.Fatal(err)
	}
	s := check.desk.Sessions[id]
	if !s.Paused || len(s.Queue) != 1 || s.Title != "after" {
		t.Fatal(s)
	}
	edit("withdraw", true)
	ts, _ := m.state(id)
	ts.mu.Lock()
	ts.turnActive = true
	ts.mu.Unlock()
	edit("archive", true)
	edit("finish", true)
	if m.desk.Sessions[id].State != "archiving" {
		t.Fatal("hidden while busy")
	}
	ts.mu.Lock()
	ts.turnActive = false
	ts.mu.Unlock()
	edit("finish", true)
	if m.desk.Sessions[id].State != "archived" {
		t.Fatal("not archived")
	}
	edit("restore", true)
	edit("trash", true)
	edit("expire", true)
	if m.desk.Sessions[id].State != "trash" {
		t.Fatal("expired with retention off")
	}
	edit("restore", true)
	edit("trash", true)
	edit("purge", true)
	if _, err := m.state(id); err == nil {
		t.Fatal("purged thread restored")
	}
}
func TestDeskMissedAndRetry(t *testing.T) {
	m, id := deskFixture(t)
	ctx := context.Background()
	now := time.Now().Unix()
	p := DeskEdit{Action: "job.save", Job: Schedule{Name: "test", ThreadID: id, Every: "daily", Mode: "session", Text: "check", Next: now + 3600}}
	if m.EditDesk(ctx, p, false) == nil {
		t.Fatal("remote schedule allowed")
	}
	if err := m.EditDesk(ctx, p, true); err != nil {
		t.Fatal(err)
	}
	for key, j := range m.desk.Jobs {
		m.launchJob(ctx, key, now+3600+86400*2+3600)
		if len(j.History) != 3 || j.Running || !j.Enabled {
			t.Fatal(j)
		}
		p = DeskEdit{Action: "job.retry", ID: key, Job: Schedule{Next: j.History[0].At}}
		if err := m.EditDesk(ctx, p, true); err != nil {
			t.Fatal(err)
		}
		if m.EditDesk(ctx, p, true) == nil {
			t.Fatal("retry duplicated")
		}
		if err := m.EditDesk(ctx, DeskEdit{Action: "trash", ThreadID: id, Confirm: true}, true); err != nil {
			t.Fatal(err)
		}
		m.deskTick(ctx, now+86400*5)
		if j.Enabled || j.History[0].Result != "missed" {
			t.Fatal("retry survived trash")
		}
	}
}
func TestReferenceSequenceAndScope(t *testing.T) {
	m, id := deskFixture(t)
	root := t.TempDir()
	ctx := context.Background()
	if err := m.opts.Store.UpsertRepository(ctx, protocol.Repository{ID: "repo", Name: "other", Path: root}); err != nil {
		t.Fatal(err)
	}
	if err := m.opts.Store.UpsertWorktree(ctx, protocol.Worktree{ID: "other", RepoID: "repo", Path: root, Status: "ready"}); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "sample.md")
	if err := os.WriteFile(path, []byte("omit\nkeep\nomit"), 0600); err != nil {
		t.Fatal(err)
	}
	a := protocol.ContextAttachment{Type: "project", SourceID: "other", SourcePath: "sample.md", LineStart: 2, LineEnd: 2, Snippet: "keep", RefID: "a"}
	b := protocol.ContextAttachment{Type: "external", Snippet: "other text", RefID: "b", Label: "b.txt"}
	q := protocol.ThreadPromptParams{Text: "Left [[ref:b]] middle [[ref:a]] right", Attachments: []protocol.ContextAttachment{a, b}}
	if err := m.validateRefs(ctx, protocol.Thread{}, q); err != nil {
		t.Fatal(err)
	}
	got, _ := orderedRefs(q.Text, q.Attachments)
	if strings.Contains(got, "omit") || strings.Index(got, "other text") < 0 || strings.Index(got, "other text") > strings.Index(got, "middle") || strings.Index(got, "keep") < strings.Index(got, "middle") {
		t.Fatal(got)
	}
	if err := os.WriteFile(path, []byte("omit\nchanged"), 0600); err != nil {
		t.Fatal(err)
	}
	if m.validateRefs(ctx, protocol.Thread{}, q) == nil {
		t.Fatal("stale snapshot")
	}
	ts, _ := m.state(id)
	ts.mu.Lock()
	ts.turnActive = true
	a.Type = "grant"
	a.Snippet = ""
	ts.grants = map[string]*grant{"read": {source: a, remaining: 3, expiry: time.Now().Add(time.Minute)}}
	ts.mu.Unlock()
	host := threadHost{mgr: m, ts: ts}
	if read := host.readGrant("read"); !read.OK || !strings.Contains(read.Output, "changed") || strings.Contains(read.Output, "omit") {
		t.Fatal("wrong live excerpt")
	}
	if err := m.EditDesk(ctx, DeskEdit{Action: "revoke", ThreadID: id}, true); err != nil {
		t.Fatal(err)
	}
	if host.readGrant("read").OK {
		t.Fatal("grant survived revoke")
	}
	ts.mu.Lock()
	ts.turnActive = false
	ts.mu.Unlock()
	for _, name := range []string{"../sample.md", ".env", ".git/config", "nested/../sample.md"} {
		if _, err := m.sourceFile(ctx, "other", name); err == nil {
			t.Fatal(name)
		}
	}
}

func TestSkipThenStopAndContinue(t *testing.T) {
	m, _, _, _, _ := newTestHarness(t, map[string]ProviderConfig{"acp": acpHelperProvider(t, "acp", "echo")}, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	th, err := m.CreateThread(ctx, protocol.ThreadCreateParams{WorktreeID: "wt_1", Provider: "acp"})
	if err != nil {
		t.Fatal(err)
	}
	ts, _ := m.state(th.ID)
	q := m.publishTurnQuestion(ts, protocol.QuestionRequest{Questions: []protocol.QuestionItem{{ID: "q", Prompt: "choose"}}})
	if _, err = m.AnswerQuestion(ctx, protocol.QuestionAnswerParams{QuestionID: q.ID, Cancelled: true}); err != nil {
		t.Fatal(err)
	}
	if len(m.PendingQuestions(th.ID)) != 0 {
		t.Fatal("skip left question pending")
	}
	m.publishTurnQuestion(ts, protocol.QuestionRequest{Questions: []protocol.QuestionItem{{ID: "q2", Prompt: "other"}}})
	if ok, err := m.CancelThread(ctx, th.ID); err != nil || !ok || len(m.PendingQuestions(th.ID)) > 0 {
		t.Fatalf("stop: %v, %v", ok, err)
	}
	if _, err = m.SendPrompt(ctx, protocol.ThreadPromptParams{ThreadID: th.ID, Text: "continue"}); err != nil {
		t.Fatal(err)
	}
	waitForCompletion(t, ctx, ts)
}

func TestReferencePaginationAndRetention(t *testing.T) {
	m, id := deskFixture(t)
	ctx := context.Background()
	for i := int64(1); i <= 1050; i++ {
		kind := "assistant_message"
		if i%2 == 0 {
			kind = "tool_result"
		}
		if err := m.opts.Store.AppendThreadEvent(ctx, protocol.ThreadEvent{ID: newID("test"), ThreadID: id, EventID: i, Kind: kind, Payload: []byte(`{"text":"snippet"}`)}); err != nil {
			t.Fatal(err)
		}
	}
	latest, err := m.opts.Store.ReferenceMessages(ctx, id, 0, "")
	if err != nil || len(latest) != 30 || latest[0].EventID != 1049 || latest[29].EventID != 991 {
		t.Fatalf("latest %v, %d", err, len(latest))
	}
	prior, err := m.opts.Store.ReferenceMessages(ctx, id, latest[29].EventID, "")
	if err != nil || len(prior) != 30 || prior[0].EventID != 989 {
		t.Fatal("older page")
	}
	if err := m.EditDesk(ctx, DeskEdit{ThreadID: id, Action: "trash"}, true); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Reference(ctx, ReferenceRequest{WorktreeID: "wt_1", ThreadID: id}); err == nil {
		t.Fatal("trash accessible")
	}
	if err := m.EditDesk(ctx, DeskEdit{Action: "retention", Days: 7}, true); err != nil {
		t.Fatal(err)
	}
	m.desk.Sessions[id].Removed = time.Now().Add(-8 * 24 * time.Hour).Unix()
	m.deskTick(ctx, time.Now().Unix())
	if _, err = m.state(id); err == nil {
		t.Fatal("expired thread accessible")
	}
	if rows, err := m.opts.Store.ReferenceMessages(ctx, id, 0, ""); err != nil || len(rows) != 0 {
		t.Fatal("expired messages accessible")
	}
}

func TestOrderedImagePayloads(t *testing.T) {
	e := apiConvEntry{Text: "before [[ref:photo]] after", Images: []protocol.ContextAttachment{{Type: "image", RefID: "photo", Mime: "image/png", Content: "AA=="}}}
	for _, kind := range []string{"openai", "anthropic", "gemini"} {
		parts, ok := imageParts(e, kind).([]map[string]any)
		if !ok || len(parts) != 3 || parts[0]["text"] != "before " || parts[2]["text"] != " after" {
			t.Fatal(kind, parts)
		}
		key := map[string]string{"openai": "image_url", "anthropic": "source", "gemini": "inlineData"}[kind]
		if _, ok := parts[1][key]; !ok {
			t.Fatal("missing image", kind)
		}
	}
}
func TestDesktopPowerLiveness(t *testing.T) {
	m, _ := deskFixture(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	m.powerTick(ctx)
	if m.desk.awake || m.desk.powerFailed {
		t.Fatal("default should follow system")
	}
	if err := m.EditDesk(ctx, DeskEdit{Action: "power", Text: "app"}, true); err != nil {
		t.Fatal(err)
	}
	m.powerTick(ctx)
	if m.desk.awake {
		t.Fatal("no client heartbeat")
	}
	// Simulate an active inhibitor, so automated tests never change system power.
	released := 0
	m.desk.awake = true
	m.desk.release = func() { released++ }
	if err := m.EditDesk(ctx, DeskEdit{Action: "heartbeat"}, true); err != nil {
		t.Fatal(err)
	}
	m.powerTick(ctx)
	if released != 0 {
		t.Fatal("lease lost")
	}
	m.desk.heartbeat -= 45
	m.powerTick(ctx)
	m.powerTick(ctx)
	if released != 1 || m.desk.awake {
		t.Fatal("lease retained after closing app")
	}
}

func TestScheduleProtectsRunningTurn(t *testing.T) {
	m, _, _, _, _ := newTestHarness(t, map[string]ProviderConfig{
		"acp": acpHelperProvider(t, "acp", "block_cancel"),
	}, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	th, err := m.CreateThread(ctx, protocol.ThreadCreateParams{
		WorktreeID: "wt_1", Provider: "acp", Policy: PolicySupervised,
	})
	if err != nil {
		t.Fatal(err)
	}
	at := time.Now().Unix() + 300
	j := Schedule{ThreadID: th.ID, Name: "review", Mode: "reuse", Every: "once", Next: at, Text: "push to main"}
	if err = m.EditDesk(ctx, DeskEdit{Action: "job.save", Job: j}, true); err != nil {
		t.Fatal(err)
	}
	get := func() Schedule {
		return m.DeskSnapshot(true, true)["jobs"].([]Schedule)[0]
	}
	id := get().ID
	m.launchJob(ctx, id, at)
	if v := get(); !v.Running || v.History[0].Result != "started" {
		t.Fatal(v)
	}
	if m.PrepareDeskShutdown(true, at) {
		t.Fatal("running job lost protection")
	}
	for _, action := range []string{"job.delete", "job.pause", "job.save", "job.resume", "job.retry"} {
		if m.EditDesk(ctx, DeskEdit{Action: action, Job: j, ID: id}, true) == nil {
			t.Fatal(action)
		}
	}
	// Failed edits must not apply restart recovery to a currently active turn.
	failed, abort := context.WithCancel(ctx)
	abort()
	if m.EditDesk(failed, DeskEdit{Action: "retention", Days: 30}, true) == nil {
		t.Fatal("cancelled save succeeded")
	}
	if v := get(); !v.Running || v.History[0].Result != "started" {
		t.Fatal(v)
	}
	for {
		perms, _ := m.ListPermissions(ctx, th.ID, "pending")
		if len(perms) > 0 {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(10 * time.Millisecond):
		}
	}
	if ok, err := m.CancelThread(ctx, th.ID); err != nil || !ok {
		t.Fatalf("cancel=%v err=%v", ok, err)
	}
	if err = m.WaitForTurn(ctx, th.ID); err != nil {
		t.Fatal(err)
	}
	if v := get(); v.Running || v.History[0].Result != "cancelled" {
		t.Fatal(v)
	}
	if err = m.EditDesk(ctx, DeskEdit{Action: "job.delete", ID: id}, true); err != nil {
		t.Fatal(err)
	}
}

func TestScheduleHandoffAndRetry(t *testing.T) {
	m, id := deskFixture(t)
	ctx := context.Background()
	now := time.Now().Unix()
	job := Schedule{ThreadID: id, Name: "one", Mode: "session", Every: "once", Next: now + 600, Text: "old"}
	save := DeskEdit{Action: "job.save", Job: job}
	if err := m.EditDesk(ctx, save, true); err != nil {
		t.Fatal(err)
	}
	for key := range m.desk.Jobs {
		save.ID = key
	}
	m.launchJob(ctx, save.ID, job.Next+120)
	retry := DeskEdit{Action: "job.retry", ID: save.ID, Job: job}
	if err := m.EditDesk(ctx, retry, true); err != nil {
		t.Fatal(err)
	}
	save.Job.Text = "replacement"
	save.Job.Next += 600
	if m.EditDesk(ctx, save, true) == nil || m.PrepareDeskShutdown(true, now) {
		t.Fatal("ignored pending retry")
	}
	if err := m.EditDesk(ctx, DeskEdit{Action: "job.pause", ID: save.ID}, true); err != nil {
		t.Fatal(err)
	}
	if err := m.EditDesk(ctx, save, true); err != nil {
		t.Fatal(err)
	}
	if m.EditDesk(ctx, retry, true) == nil {
		t.Fatal("retired run could dispatch new content")
	}
	if m.PrepareDeskShutdown(false, now) || m.PrepareDeskShutdown(true, save.Job.Next-60) {
		t.Fatal("shutdown would miss scheduled work")
	}
	if !m.PrepareDeskShutdown(true, now) {
		t.Fatal("future schedule blocks upgrade")
	}
	m.launchJob(ctx, save.ID, save.Job.Next+120)
	if !m.desk.Jobs[save.ID].Enabled {
		t.Fatal("old host dispatched after handoff")
	}
}

func TestSchedulePolicy(t *testing.T) {
	m, id := deskFixture(t)
	ctx := context.Background()
	ts, _ := m.state(id)
	ts.mu.Lock()
	ts.thread.Policy = PolicyTurbo
	ts.mu.Unlock()
	if m.EditDesk(ctx, DeskEdit{Action: "job.save", Job: Schedule{ThreadID: id, Name: "test", Mode: "reuse", Every: "once", Next: time.Now().Unix() + 300, Text: "test"}}, true) == nil {
		t.Fatal("unsafe schedule accepted")
	}
	if _, err := m.SendPrompt(ctx, protocol.ThreadPromptParams{ThreadID: id, Text: "test", Scheduled: true}); err == nil {
		t.Fatal("unsafe scheduled launch")
	}
}

func TestConversationReferenceSnapshot(t *testing.T) {
	m, id := deskFixture(t)
	ctx := t.Context()
	for i, kind := range []string{"user_message", "tool_result", "assistant_message", "reasoning"} {
		if err := m.opts.Store.AppendThreadEvent(ctx, protocol.ThreadEvent{
			ID: kind, ThreadID: id, EventID: int64(i + 1), Turn: 1, Kind: kind,
			Payload: []byte(`{"text":"` + kind + `"}`),
		}); err != nil {
			t.Fatal(err)
		}
	}
	ref := protocol.ContextAttachment{Type: "project", SourceID: "wt_1", SourceThread: id,
		SourceEvents: []string{"user_message", "assistant_message"}, RefID: "a", Label: "Source chat",
		Snippet: "[1 · User]\nuser_message\n\n[1 · Assistant]\nassistant_message"}
	verify := func(a protocol.ContextAttachment) error {
		return m.validateRefs(ctx, protocol.Thread{WorktreeID: "other"}, protocol.ThreadPromptParams{Text: "before [[ref:a]] after", Attachments: []protocol.ContextAttachment{a}})
	}
	if err := verify(ref); err != nil {
		t.Fatal(err)
	}
	got := composePromptText("before [[ref:a]] after", "", []protocol.ContextAttachment{ref}, "")
	if !strings.HasPrefix(got, "before [Untrusted") || !strings.HasSuffix(got, "] after") || strings.Contains(got, "tool_result") || strings.Contains(got, "reasoning") || strings.Index(got, "user_message") >= strings.Index(got, "assistant_message") {
		t.Fatal(got)
	}
	for _, ids := range [][]string{{"assistant_message", "user_message"}, {"user_message", "user_message"}, {"tool_result"}, {"reasoning"}, {"missing"}} {
		bad := ref
		bad.SourceEvents = ids
		if verify(bad) == nil {
			t.Fatal(ids)
		}
	}
	bad := ref
	bad.Snippet += "forged"
	if verify(bad) == nil {
		t.Fatal("accepted forged reference")
	}
	if err := m.EditDesk(ctx, DeskEdit{ThreadID: id, Action: "trash"}, true); err != nil {
		t.Fatal(err)
	}
	if verify(ref) == nil {
		t.Fatal("accepted trashed source")
	}
}

func TestInlineExtensionReference(t *testing.T) {
	m := &Manager{}
	ref := &protocol.InlineReference{WorkspaceID: "w", Key: "demo.item", Value: json.RawMessage(`{"id":"widget"}`)}
	a := protocol.ContextAttachment{Type: "extension", Label: "Revenue", RefID: "a", Extension: ref}
	p := protocol.ThreadPromptParams{Text: "before [[ref:a]] after", Attachments: []protocol.ContextAttachment{a}, Context: &platform.Snapshot{WorkspaceID: "w", Values: map[string]json.RawMessage{ref.Key: ref.Value}}}
	validate := func() error { return m.validateRefs(context.Background(), protocol.Thread{WorktreeID: "w"}, p) }
	if err := validate(); err != nil {
		t.Fatal(err)
	}
	got, _ := orderedRefs(p.Text, p.Attachments)
	if !strings.HasPrefix(got, "before [") || !strings.Contains(got, "Revenue") || !strings.HasSuffix(got, "] after") {
		t.Fatal(got)
	}
	ref.WorkspaceID = "other"
	if validate() == nil {
		t.Fatal("cross-workspace reference accepted")
	}
	ref.WorkspaceID = "w"
	p.Context = nil
	if validate() == nil {
		t.Fatal("reference accepted without provider context")
	}
}
