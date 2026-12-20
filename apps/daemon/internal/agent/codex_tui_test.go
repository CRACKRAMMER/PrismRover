package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestCodexScrollback(t *testing.T) {
	input := "^[[200~[Handoff Context]\nold echo^[[201~\nReal answer."
	if dropInputEcho(input) != "Real answer." || dropInputEcho("^[[200~[Mode: Plan only —") != "" {
		t.Fatal("legacy paste")
	}
	region := func(text string) string { return "\x1b[1;24r\x1b[23;1H\r\n" + text + "\x1b[r" }
	raw := region("› [Handoff Context]\r\n  recent turns") + region("• Hello world\r\n  第二行\r\n\r\n  Worked for <1s • 5:46 PM") + "\x1b[19;1HWorking" + region("  Worked for 1s")
	if s, ok := codexTranscript(raw); !ok || s != "Hello world\n第二行" {
		t.Fatal(s)
	}
	r := &cliRuntime{console: &codexConsole{ready: make(chan struct{})}, turn: &cliTurn{}}
	for _, c := range []byte("\x1b]7501;state=idle:app=codex\x1b\\\x1b]7501;state=working:app=codex\x1b\\\x1b]7501;state=done:app=codex\x1b\\") {
		r.observeCodex([]byte{c})
	}
	if !r.turn.started || r.turn.settled.IsZero() {
		t.Fatal("missed split terminal events")
	}
}

// Opt-in test with the installed binary. No account, real provider or user directory.
func TestInstalledCodexChat(t *testing.T) {
	if os.Getenv("PRISM_TEST_CODEX_TUI") != "1" {
		t.Skip("opt-in Codex TUI fixture")
	}
	home := t.TempDir()
	for _, name := range []string{"HOME", "CODEX_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"} {
		t.Setenv(name, home)
	}
	for _, name := range []string{"OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORG_ID", "CODEX_THREAD_ID", "CODEX_INTERNAL_ORIGINATOR_OVERRIDE"} {
		t.Setenv(name, "")
	}
	m, _, _, _, wt := newTestHarness(t, nil, nil)
	m.opts.Worktrees.(*fakeWorktreeResolver).info["wt_1"].ProjectConfig.MCPServers = nil
	var turns atomic.Int32
	var verifiedBranch, askedTool, sawResult atomic.Bool
	var owner atomic.Value
	m.opts.Automation = func(ctx context.Context, id, tool string, args map[string]any) (string, error) {
		if tool != "browser_use" || args["op"] != "inspect" {
			t.Error("wrong dynamic tool")
		}
		owner.Store(id)
		return "private fixture snapshot", nil
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Method != "POST" || req.URL.Path != "/v1/responses" {
			http.NotFound(w, req)
			return
		}
		data, _ := io.ReadAll(req.Body)
		if !strings.Contains(string(data), "Fixture question") {
			t.Error("question missing")
		}
		if !strings.Contains(string(data), "Generate a short") {
			turns.Add(1)
			body := string(data)
			if strings.Contains(body, "Fixture question branched") {
				if !strings.Contains(body, "Fixture question 1") || !strings.Contains(body, "Actual reply from fixture.") || strings.Contains(body, "Fixture question 2") || strings.Contains(body, "Fixture question 3") {
					t.Error("branch did not isolate the chosen prefix")
				}
				verifiedBranch.Store(true)
				if !strings.Contains(body, `"browser_use"`) {
					t.Error("Codex tools missing")
				}
				if askedTool.CompareAndSwap(false, true) {
					w.Header().Set("Content-Type", "text/event-stream")
					fmt.Fprint(w, `data: {"type":"response.created","response":{"id":"resp_call"}}

data: {"type":"response.output_item.done","item":{"type":"function_call","id":"fc_fixture","name":"browser_use","call_id":"call_fixture","arguments":"{\"op\":\"inspect\"}"}}

data: {"type":"response.completed","response":{"id":"resp_call"}}

`)
					return
				}
				sawResult.Store(strings.Contains(body, "private fixture snapshot"))
			}
		}
		w.Header().Set("Content-Type", "text/event-stream")
		reply := "Actual reply from fixture.\n\nSecond line: 中文内容."
		if !strings.Contains(string(data), "Fixture question 2") {
			reply += "\n\n\x60\x60\x60prover-question\n{\"prompt\":\"Pick a scope\",\"options\":[{\"id\":\"a\",\"label\":\"Small\"}]}\n\x60\x60\x60"
		}
		body, _ := json.Marshal(reply)
		fmt.Fprintf(w, `data: {"type":"response.created","response":{"id":"resp_test"}}

data: {"type":"response.output_item.done","item":{"type":"message","role":"assistant","content":[{"type":"output_text","text":%s}]}}

data: {"type":"response.completed","response":{"id":"resp_test","usage":{"input_tokens":10,"output_tokens":6,"total_tokens":16}}}

`, body)
	}))
	defer srv.Close()
	cfg := fmt.Sprintf(`model_provider="fixture"
model="gpt-5"
check_for_update_on_startup=false
[model_providers.fixture]
name="Fixture"
base_url="%s/v1"
wire_api="responses"
[projects.%q]
trust_level="trusted"
`, srv.URL, wt)
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(cfg), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 28*time.Second)
	defer cancel()
	th, err := m.CreateThread(ctx, protocol.ThreadCreateParams{WorktreeID: "wt_1", Provider: "codex", Model: "gpt-5"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.SetViewMode(ctx, th.ID, "raw_cli"); err == nil || !strings.Contains(err.Error(), "no saved session") {
		t.Fatalf("must stay in chat before the first persisted turn: %v", err)
	}
	ts, _ := m.state(th.ID)
	ts.mu.Lock()
	ts.pendingHandoff = "Handoff from codex to codex (gpt-5) on worktree test\nRecent turns:\n- [Turn 1 · User] hello"
	ts.mu.Unlock()
	for i := 1; i <= 2; i++ {
		if i == 2 {
			original := ts.runtime.(*codexServer).thread
			options := m.opts
			if err := m.Close(); err != nil {
				t.Fatal(err)
			}
			m, err = NewManager(options)
			if err != nil {
				t.Fatal(err)
			}
			defer m.Close()
			ts, _ = m.state(th.ID)
			raw, err := m.SetViewMode(ctx, th.ID, "raw_cli")
			if err != nil {
				t.Fatal(err)
			}
			server := ts.runtime.(*codexServer)
			if server.thread != original || !server.resumed || ts.restored || ts.pendingHandoff != "" {
				t.Fatal("expected original native thread without a handoff")
			}
			deadline := time.Now().Add(10 * time.Second)
			for {
				view, err := m.opts.PTY.Attach(raw.PTYSessionID, "test", 0)
				if err != nil {
					t.Fatal(err)
				}
				view.Detach()
				body := string(view.Snapshot)
				if strings.Contains(body, "Failed to resume") || strings.Contains(body, "no rollout found") {
					t.Fatal("native resume failed")
				}
				if strings.Contains(body, "Actual reply") {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("no resumed history, last output: %.350q", body)
				}
				time.Sleep(80 * time.Millisecond)
			}
			if _, err := m.SetViewMode(ctx, th.ID, "chat"); err != nil {
				t.Fatal(err)
			}
		}
		if _, err = m.SendPrompt(ctx, protocol.ThreadPromptParams{ThreadID: th.ID, Text: fmt.Sprintf("Fixture question %d 这是什么项目", i), GrillMe: i == 1}); err != nil {
			t.Fatal(err)
		}
		waitForCompletion(t, ctx, ts)
		result, err := m.GetThread(ctx, th.ID)
		if err != nil {
			t.Fatal(err)
		}
		reply := ""
		for _, ev := range result.Events {
			if ev.Turn == i && ev.Kind == "assistant_message" {
				reply = string(ev.Payload)
			}
			if ev.Kind == "error" {
				t.Logf("error %.180s", ev.Payload)
			}
		}
		if i == 1 {
			qs := m.PendingQuestions(th.ID)
			if len(qs) != 1 {
				t.Fatalf("missing question %.530s", reply)
			}
			if _, err := m.AnswerQuestion(ctx, protocol.QuestionAnswerParams{QuestionID: qs[0].ID, Cancelled: true}); err != nil {
				t.Fatal(err)
			}
		}
		if !strings.Contains(reply, "Actual reply from fixture.") || !strings.Contains(reply, "Second line: 中文内容.") || strings.Contains(reply, "Worked for") || strings.Contains(reply, "Handoff") || strings.Contains(reply, "Fixture question") || strings.Contains(reply, "[200~") {
			t.Fatalf("turn %d unexpected response %.320s", i, reply)
		}
	}
	if turns.Load() < 2 {
		t.Fatal("missing turn")
	}

	// Simulate a missing native recording in the isolated test home. Opening
	// the terminal must never replay an old prompt or attach another thread.
	src, err := m.GetThread(ctx, th.ID)
	if err != nil {
		t.Fatal(err)
	}
	var anchor string
	for _, ev := range src.Events {
		if ev.Turn == 1 && ev.Kind == "assistant_message" {
			anchor = ev.ID
			break
		}
	}
	child, err := m.ForkThread(ctx, th.ID, anchor)
	if err != nil {
		t.Fatal(err)
	}
	prior := ts.runtime.(*codexServer)
	options := m.opts
	if err := m.Close(); err != nil {
		t.Fatal(err)
	}
	rel, err := filepath.Rel(home, prior.rollout)
	if err != nil || !filepath.IsLocal(rel) {
		t.Fatal("expected a temporary Codex rollout")
	}
	if err := os.Rename(prior.rollout, filepath.Join(home, "saved-test-rollout")); err != nil {
		t.Fatal(err)
	}
	m, err = NewManager(options)
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	before := turns.Load()
	if _, err = m.SetViewMode(ctx, th.ID, "raw_cli"); err == nil || !strings.Contains(err.Error(), "no saved session") {
		t.Fatalf("missing rollout should stay in chat: %v", err)
	}
	if turns.Load() != before {
		t.Fatal("unexpected turn on opening terminal")
	}
	ts, _ = m.state(th.ID)
	if _, err = m.SendPrompt(ctx, protocol.ThreadPromptParams{ThreadID: th.ID, Text: "Fixture question 3"}); err != nil {
		t.Fatal(err)
	}
	waitForCompletion(t, ctx, ts)
	if ts.thread.CodexThreadID == prior.thread || ts.thread.CodexThreadID == "" || turns.Load() <= before {
		t.Fatal("missing fresh binding after sending in chat")
	}
	branch, _ := m.state(child.ID)
	if _, err = m.SendPrompt(ctx, protocol.ThreadPromptParams{ThreadID: child.ID, Text: "Fixture question branched"}); err != nil {
		t.Fatal(err)
	}
	waitForCompletion(t, ctx, branch)
	if !verifiedBranch.Load() || branch.thread.CodexThreadID == "" || branch.thread.CodexThreadID == prior.thread || branch.thread.CodexThreadID == ts.thread.CodexThreadID {
		t.Fatal("branch did not start independently after restart")
	}
	if !sawResult.Load() || owner.Load() != child.ID {
		t.Fatal("missing native tool response")
	}
	result, _ := m.GetThread(ctx, child.ID)
	for _, e := range result.Events {
		if strings.Contains(string(e.Payload), "private fixture snapshot") {
			t.Fatal("tool contents persisted in chat")
		}
	}
}

func TestAutomationPlanReadOnly(t *testing.T) {
	m, id := deskFixture(t)
	ts, err := m.state(id)
	if err != nil {
		t.Fatal(err)
	}
	h := &threadHost{mgr: m, ts: ts}
	ts.mu.Lock()
	ts.currentMode = "plan"
	ts.mu.Unlock()
	var calls int
	m.opts.Automation = func(_ context.Context, thread, tool string, args map[string]any) (string, error) {
		if thread != id || args["op"] != "inspect" && args["op"] != "assert" {
			t.Fatal("unauthorized call")
		}
		calls++
		return "ok", nil
	}
	for _, tool := range []string{"computer_use", "browser_use"} {
		for _, op := range []string{"click", "fill", "scroll", "inspect", "assert"} {
			out := runAutomationTool(context.Background(), h, tool, map[string]any{"op": op})
			if out.OK != (op == "inspect" || op == "assert") {
				t.Fatalf("incorrect plan permission for %s %s", tool, op)
			}
		}
	}
	if calls != 4 {
		t.Fatal("missing inspection or assertion")
	}
}
