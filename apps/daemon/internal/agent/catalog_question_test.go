package agent

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

func TestDiscoverCommandsClaudeAndCodex(t *testing.T) {
	home := t.TempDir()
	wt := t.TempDir()

	// Claude skill + custom command + MCP config
	mustWriteFile(t, filepath.Join(wt, ".claude", "skills", "audit-sec", "SKILL.md"), "---\nname: audit-sec\ndescription: Audit security boundaries\n---\nBody")
	mustWriteFile(t, filepath.Join(home, ".claude", "commands", "deploy", "prod.md"), "Deploy to production safely\n")
	mustWriteFile(t, filepath.Join(home, ".claude.json"), `{"mcpServers":{"linear":{"url":"https://mcp.linear.app"}}}`)

	// Codex skill + prompt + config.toml MCP
	mustWriteFile(t, filepath.Join(wt, ".agents", "skills", "refactor-go", "SKILL.md"), "---\nname: refactor-go\ndescription: Idiomatic Go refactor\n---\n")
	mustWriteFile(t, filepath.Join(home, ".codex", "prompts", "perf.md"), "Profile hotspots and allocations")
	mustWriteFile(t, filepath.Join(home, ".codex", "config.toml"), "[mcp_servers.github]\ncommand = \"npx\"\n")

	proverMCP := map[string]protocol.MCPServerConfig{
		"context7": {Command: "npx", Args: []string{"-y", "@upstash/context7-mcp"}},
	}

	claudeCmds := discoverCommandsWithHome(home, wt, "claude_code", proverMCP)
	assertHasCommand(t, claudeCmds, "/audit-sec", "skill")
	assertHasCommand(t, claudeCmds, "/deploy:prod", "command")
	assertHasCommand(t, claudeCmds, "/mcp:linear", "mcp")
	assertHasCommand(t, claudeCmds, "/mcp:context7", "mcp")
	assertHasCommand(t, claudeCmds, "/compact", "builtin")

	codexCmds := discoverCommandsWithHome(home, wt, "codex", proverMCP)
	assertHasCommand(t, codexCmds, "/refactor-go", "skill")
	assertHasCommand(t, codexCmds, "/perf", "command")
	assertHasCommand(t, codexCmds, "/mcp:github", "mcp")
	assertHasCommand(t, codexCmds, "/mcp:context7", "mcp")
	assertHasCommand(t, codexCmds, "/approvals", "builtin")
}

func TestAccessModesAndSafeAutoShell(t *testing.T) {
	if got := NormalizePolicy("supervised"); got != PolicyRequestReview {
		t.Fatalf("expected request_review, got %q", got)
	}
	if got := NormalizePolicy("auto_edit"); got != PolicyAuto {
		t.Fatalf("expected auto, got %q", got)
	}
	if got := NormalizePolicy("full_access"); got != PolicyTurbo {
		t.Fatalf("expected turbo, got %q", got)
	}

	// Auto allows read-only safe commands, gates mutating or chained shell commands.
	if isAskGated(PolicyAuto, PermissionAsk{ActionKind: ActionShell, Command: "git status"}) {
		t.Fatalf("expected 'git status' auto-allowed in PolicyAuto")
	}
	if !isAskGated(PolicyAuto, PermissionAsk{ActionKind: ActionShell, Command: "git status && rm -rf /tmp/x"}) {
		t.Fatalf("expected chained command gated in PolicyAuto")
	}
	if !isAskGated(PolicyRequestReview, PermissionAsk{ActionKind: ActionShell, Command: "git status"}) {
		t.Fatalf("expected 'git status' gated in PolicyRequestReview")
	}
	if isAskGated(PolicyTurbo, PermissionAsk{ActionKind: ActionGitPush, Command: "git push origin main"}) {
		t.Fatalf("expected PolicyTurbo to auto-allow all actions")
	}
}

func TestParseStructuredQuestionAndAnswerFlow(t *testing.T) {
	sample := "Let's clarify the architecture first.\n```prover-question\n{\"title\":\"Grill-Me\",\"stepIndex\":1,\"totalSteps\":3,\"prompt\":\"Choose storage backend\",\"options\":[{\"id\":\"sqlite\",\"label\":\"SQLite\",\"recommended\":true},{\"id\":\"pg\",\"label\":\"PostgreSQL\"}]}\n```"
	q, ok := ParseStructuredQuestion(sample)
	if !ok || q == nil {
		t.Fatalf("expected structured question to parse")
	}
	if len(q.Questions) != 1 || q.Questions[0].Prompt != "Choose storage backend" || len(q.Questions[0].Options) != 2 {
		t.Fatalf("unexpected parsed question: %+v", q)
	}

	mgr, _, _, _, _ := newTestHarness(t, nil, nil)
	ctx := context.Background()
	th, err := mgr.CreateThread(ctx, protocol.ThreadCreateParams{WorktreeID: "wt_1", Provider: "codex"})
	if err != nil {
		t.Fatalf("CreateThread: %v", err)
	}
	if th.Policy != PolicyAuto {
		t.Fatalf("expected default policy auto, got %q", th.Policy)
	}

	doneCh := make(chan protocol.QuestionRequest, 1)
	go func() {
		res, aerr := mgr.AskQuestion(ctx, th.ID, *q)
		if aerr == nil {
			doneCh <- res
		}
	}()

	var pending []protocol.QuestionRequest
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		pending = mgr.PendingQuestions(th.ID)
		if len(pending) == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if len(pending) != 1 {
		t.Fatalf("expected 1 pending question, got %d", len(pending))
	}

	ans, err := mgr.AnswerQuestion(ctx, protocol.QuestionAnswerParams{
		QuestionID: pending[0].ID,
		Answers:    map[string][]string{"q1": {"SQLite"}},
	})
	if err != nil {
		t.Fatalf("AnswerQuestion: %v", err)
	}
	if ans.Status != "answered" {
		t.Fatalf("expected answered status, got %q", ans.Status)
	}
	select {
	case got := <-doneCh:
		if len(got.Answers["q1"]) != 1 || got.Answers["q1"][0] != "SQLite" {
			t.Fatalf("unexpected unblocked answer: %+v", got.Answers)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for AskQuestion to unblock")
	}
}

func mustWriteFile(t *testing.T, p, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", p, err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", p, err)
	}
}

func assertHasCommand(t *testing.T, cmds []protocol.AgentCommandItem, name, category string) {
	t.Helper()
	for _, c := range cmds {
		if strings.EqualFold(c.Name, name) && c.Category == category {
			return
		}
	}
	t.Fatalf("expected command %s (%s) in %+v", name, category, cmds)
}

func TestTurnAnswerRetainsPlanAndSurvivesRetry(t *testing.T) {
	mgr, _, _, _, _ := newTestHarness(t, map[string]ProviderConfig{"acp": acpHelperProvider(t, "acp", "echo")}, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	th, err := mgr.CreateThread(ctx, protocol.ThreadCreateParams{WorktreeID: "wt_1", Provider: "acp"})
	if err != nil {
		t.Fatal(err)
	}
	ts, err := mgr.state(th.ID)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	ts.mu.Lock()
	ts.currentMode = "plan"
	ts.turnDone = done
	ts.mu.Unlock()
	q := mgr.publishTurnQuestion(ts, protocol.QuestionRequest{Questions: []protocol.QuestionItem{{ID: "q", Prompt: "scope"}}})
	input := protocol.QuestionAnswerParams{QuestionID: q.ID, Answers: map[string][]string{"q": {"offline"}}}
	expired, stop := context.WithCancel(ctx)
	stop()
	if _, err = mgr.AnswerQuestion(expired, input); err == nil || len(mgr.PendingQuestions(th.ID)) != 1 {
		t.Fatal("lost question")
	}
	results := make(chan error, 2)
	for range 2 {
		go func() { _, err := mgr.AnswerQuestion(ctx, input); results <- err }()
	}
	close(done)
	a, b := <-results, <-results
	if (a == nil) == (b == nil) {
		t.Fatal(a, b)
	}
	if err = mgr.WaitForTurn(ctx, th.ID); err != nil {
		t.Fatal(err)
	}
	if ts.currentTurn() != 1 {
		t.Fatalf("turns=%d", ts.currentTurn())
	}
	got, err := mgr.GetThread(ctx, th.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, ev := range got.Events {
		if ev.Kind == "user_message" && strings.Contains(string(ev.Payload), "\"mode\":\"plan\"") {
			return
		}
	}
	t.Fatal("missing plan continuation")
}

func TestRestoreForkPreservesOriginal(t *testing.T) {
	mgr, _, _, _, _ := newTestHarness(t, nil, nil)
	ctx := context.Background()
	th, err := mgr.CreateThread(ctx, protocol.ThreadCreateParams{WorktreeID: "wt_1", Provider: "codex"})
	if err != nil {
		t.Fatal(err)
	}
	ts, _ := mgr.state(th.ID)
	mgr.emit(ts, 1, "user_message", map[string]any{"text": "keep_this_turn"})
	mgr.emit(ts, 2, "user_message", map[string]any{"text": "discard_this_turn"})
	cp := protocol.Checkpoint{ID: "cp_1", ThreadID: th.ID, WorktreeID: th.WorktreeID, Turn: 1}
	result, err := mgr.Restore(ctx, cp, true, func() (protocol.CheckpointRollbackResult, error) {
		return protocol.CheckpointRollbackResult{RolledBack: true, BackupRef: "backup"}, nil
	})
	if err != nil || result.RestoredThread == nil {
		t.Fatal(err)
	}
	fork, err := mgr.state(result.RestoredThread.ID)
	if err != nil || fork == ts || !strings.Contains(fork.pendingHandoff, "keep_this_turn") || strings.Contains(fork.pendingHandoff, "discard_this_turn") {
		t.Fatal(err, fork.pendingHandoff)
	}
	src, err := mgr.GetThread(ctx, th.ID)
	if err != nil || len(src.Events) != 3 {
		t.Fatal(err, len(src.Events))
	}
}
