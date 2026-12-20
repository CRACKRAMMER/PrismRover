package agent

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/agy"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/store"
)

func TestHostProviderCatalog(t *testing.T) {
	ctx := context.Background()
	m, _, _, _, _ := newTestHarness(t, nil, nil)
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	p := CustomProvider{ID: "local-agent", Label: "My Agent", Command: exe, Args: []string{"private argument"}, Protocol: ProtocolACP}
	for _, id := range []string{"pi", "opencode", "codex", "claude_code", "agy", "gemini", "api", "../agent", "", "bad id"} {
		bad := p
		bad.ID = id
		if m.SaveProvider(ctx, bad) == nil {
			t.Fatalf("accepted invalid ID %q", id)
		}
	}
	for _, cmd := range []string{"./myagent", "agent --arg", "bin/agent", ""} {
		bad := p
		bad.Command = cmd
		if m.SaveProvider(ctx, bad) == nil {
			t.Fatalf("accepted invalid executable %q", cmd)
		}
	}
	if err = m.SaveProvider(ctx, p); err != nil {
		t.Fatal(err)
	}
	p.Args[0] = "mutated"
	for _, owner := range []bool{true, false} {
		catalog := m.discover(ctx, owner, false)
		found := false
		for _, a := range catalog {
			if a.ID != p.ID {
				continue
			}
			found = true
			if !a.Custom || !a.Available || !a.SupportsMCP || !a.SupportsPolicy {
				t.Fatal(a)
			}
			if owner && (a.Config == nil || a.Config.Args[0] != "private argument" || a.Path == "") {
				t.Fatal(a)
			}
			if !owner && (a.Path != "" || a.Config != nil) {
				t.Fatal("remote received launch configuration")
			}
		}
		if !found {
			t.Fatal("missing custom agent")
		}
	}
	p.Label = "Updated"
	if err = m.SaveProvider(ctx, p); err != nil {
		t.Fatal(err)
	}
	restored, err := NewManager(m.opts)
	if err != nil {
		t.Fatal(err)
	}
	defer restored.Close()
	if cfg, ok := restored.provider(p.ID); !ok || cfg.DisplayName != p.Label {
		t.Fatal(cfg)
	}
	if restored.DeleteProvider(ctx, "pi") == nil {
		t.Fatal("deleted builtin")
	}
	if err = restored.DeleteProvider(ctx, p.ID); err != nil {
		t.Fatal(err)
	}
	if _, ok := restored.provider(p.ID); ok {
		t.Fatal("still registered")
	}
	if _, err = restored.CreateThread(ctx, protocol.ThreadCreateParams{WorktreeID: "wt_1", Provider: p.ID}); err == nil {
		t.Fatal("deleted agent still usable")
	}
}

func TestPiHelper(t *testing.T) {
	if os.Getenv("ROVER_TEST_PI") != "1" {
		return
	}
	sc := bufio.NewScanner(os.Stdin)
	for sc.Scan() {
		var req struct{ Type, ID, Message string }
		if json.Unmarshal(sc.Bytes(), &req) != nil {
			os.Exit(2)
		}
		switch req.Type {
		case "get_state":
			fmt.Printf("{\"type\":\"response\",\"id\":%q,\"success\":true}\n", req.ID)
		case "prompt":
			if strings.Contains(req.Message, "reject") {
				fmt.Printf("{\"type\":\"response\",\"id\":%q,\"success\":false,\"error\":\"model unavailable\"}\n", req.ID)
				continue
			}
			fmt.Printf("{\"type\":\"response\",\"id\":%q,\"success\":true,\"command\":\"prompt\",\"data\":{\"disposition\":\"started\"}}\n", req.ID)
			if strings.Contains(req.Message, "hold") {
				continue
			}
			fmt.Println(`{"type":"tool_execution_start","toolName":"read","toolCallId":"t","args":{"path":"hello"}}`)
			fmt.Println(`{"type":"tool_execution_end","toolName":"read","toolCallId":"t","result":{"content":[{"type":"text","text":"ok"}]}}`)
			fmt.Println(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"hello"}}`)
			fmt.Println(`{"type":"agent_end"}`)
			fmt.Println(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":" world"}}`)
			fmt.Println(`{"type":"message_end","message":{"role":"assistant","usage":{"input":4,"output":2}}}`)
			fmt.Println(`{"type":"agent_settled","aborted":false}`)
		case "steer":
			fmt.Printf("{\"type\":\"response\",\"command\":\"steer\",\"id\":%q,\"success\":true}\n", req.ID)
		case "abort":
			fmt.Println(`{"type":"agent_settled","aborted":true}`)
		}
	}
	os.Exit(0)
}

func TestPiLifecycle(t *testing.T) {
	exe, _ := os.Executable()
	m, _, _, _, _ := newTestHarness(t, map[string]ProviderConfig{"pi": {Command: exe, Protocol: ProtocolPi, Args: []string{"-test.run=^TestPiHelper$"}, Env: map[string]string{"ROVER_TEST_PI": "1"}}}, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	th, err := m.CreateThread(ctx, protocol.ThreadCreateParams{WorktreeID: "wt_1", Provider: "pi"})
	if err != nil {
		t.Fatal(err)
	}
	ts, _ := m.state(th.ID)
	for _, text := range []string{"hold", "hello", "reject"} {
		if _, err = m.SendPrompt(ctx, protocol.ThreadPromptParams{ThreadID: th.ID, Text: text}); err != nil {
			t.Fatal(err)
		}
		if text == "hold" {
			ts.mu.Lock()
			rt := ts.runtime.(*piRuntime)
			ts.mu.Unlock()
			for {
				rt.turnMu.Lock()
				ready := rt.streaming
				rt.turnMu.Unlock()
				if ready {
					break
				}
				select {
				case <-ctx.Done():
					t.Fatal(ctx.Err())
				case <-time.After(10 * time.Millisecond):
				}
			}
			if err := m.EditDesk(ctx, DeskEdit{ThreadID: th.ID, ID: "test-steer", Action: "steer", Prompt: protocol.ThreadPromptParams{Text: "keep working"}}, true); err != nil {
				t.Fatal(err)
			}
			if queued, _ := m.DeskActive(); queued || !ts.isTurnActive() {
				t.Fatal("steering interrupted or queued")
			}

			if _, err = m.CancelThread(ctx, th.ID); err != nil {
				t.Fatal(err)
			}
		}
		waitForCompletion(t, ctx, ts)
	}
	result, err := m.GetThread(ctx, th.ID)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(result.Events)
	for _, want := range []string{"hello world", "tool_call", "tool_result", "model unavailable", "cancelled"} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("missing %q: %s", want, raw)
		}
	}
	if result.Thread.InputTokens != 4 || result.Thread.OutputTokens != 2 {
		t.Fatal(result.Thread)
	}
}
func waitForCompletion(t *testing.T, ctx context.Context, ts *threadState) {
	t.Helper()
	for ts.isTurnActive() {
		select {
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(10 * time.Millisecond):
		}
	}
}

// Opt-in, using an empty agent home and a loopback-only synthetic model.
func TestInstalledAgents(t *testing.T) {
	if os.Getenv("PRISM_TEST_INSTALLED") != "1" {
		t.Skip("opt-in integration")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Second)
	defer cancel()
	home := t.TempDir()
	for _, name := range []string{"HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "PI_CODING_AGENT_DIR"} {
		t.Setenv(name, home)
	}
	m, _, _, _, _ := newTestHarness(t, nil, nil)
	m.opts.Worktrees.(*fakeWorktreeResolver).info["wt_1"].ProjectConfig.MCPServers = nil
	for _, a := range m.Discover(ctx, false) {
		t.Log(a.ID, a.Available, a.Version)
	}
	options, err := m.ListModels(ctx, "opencode", "")
	if err != nil || len(options) == 0 {
		t.Fatalf("OpenCode catalog: %v", err)
	}
	t.Log("OpenCode catalog", len(options))
	th, err := m.CreateThread(ctx, protocol.ThreadCreateParams{WorktreeID: "wt_1", Provider: "opencode", Model: options[0].ID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = m.SetViewMode(ctx, th.ID, "raw_cli"); err != nil {
		t.Fatal(err)
	}
	t.Log("OpenCode session/new OK")
	if os.Getenv("PRISM_TEST_AGY") == "1" {
		m.opts.Agy.Safety.Roots = []string{m.opts.Worktrees.(*fakeWorktreeResolver).info["wt_1"].Worktree.Path}
		if _, err = m.Handoff(ctx, protocol.ThreadHandoffParams{ThreadID: th.ID, ToProvider: "agy"}); err != nil {
			t.Fatal(err)
		}
		if _, err = m.SetViewMode(ctx, th.ID, "raw_cli"); errors.Is(err, errAgyLogin) {
			t.Log("Antigravity requires official login in the isolated account")
		} else if err != nil {
			t.Fatal(err)
		} else {
			t.Log("Antigravity session/new OK")
		}
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"id\":\"1\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"Rover Pi OK\"},\"finish_reason\":null}]}\n\ndata: {\"id\":\"1\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
	}))
	defer srv.Close()
	if err = os.WriteFile(filepath.Join(home, "models.json"), []byte(fmt.Sprintf(`{"providers":{"roverlocal":{"baseUrl":"%s/v1","api":"openai-completions","apiKey":"test-local","models":[{"id":"rover-test"}]}}}`, srv.URL)), 0600); err != nil {
		t.Fatal(err)
	}
	options, err = m.ListModels(ctx, "pi", "")
	if err != nil || len(options) != 1 || options[0].ID != "roverlocal/rover-test" {
		t.Fatalf("Pi catalog: %v %v", options, err)
	}
	if _, err = m.Handoff(ctx, protocol.ThreadHandoffParams{ThreadID: th.ID, ToProvider: "pi", ToModel: options[0].ID}); err != nil {
		t.Fatal(err)
	}
	ts, _ := m.state(th.ID)
	for i := 0; i < 2; i++ {
		if _, err = m.SendPrompt(ctx, protocol.ThreadPromptParams{ThreadID: th.ID, Text: "say hello"}); err != nil {
			t.Fatal(err)
		}
		waitForCompletion(t, ctx, ts)
	}
	result, err := m.GetThread(ctx, th.ID)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(result.Events)
	if strings.Count(string(raw), "Rover Pi OK") < 2 {
		t.Fatalf("unexpected events %s", raw)
	}
	t.Log("Pi RPC: two local turns OK")
}

func TestRuntimeCommands(t *testing.T) {
	rt := &acpRuntime{}
	rt.handleNotification(&rpcMessage{Method: "session/update", Params: json.RawMessage(`{"sessionId":"s","update":{"sessionUpdate":"available_commands_update","availableCommands":[{"name":"custom","description":"hello"},{"name":"/custom"}]}}`)})
	got := rt.appendCommands(nil, "agy")
	if len(got) != 1 || got[0].Name != "/custom" || got[0].Provider != "agy" || got[0].Description != "hello" {
		t.Fatal(got)
	}
}

func TestCustomProviderLaunchAndHandoff(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	m, _, _, _, _ := newTestHarness(t, nil, nil)
	helper := acpHelperProvider(t, "test-acp", "echo")
	for k, v := range helper.Env {
		t.Setenv(k, v)
	}
	p := CustomProvider{ID: "custom-acp", Label: "ACP extension", Protocol: ProtocolACP, Command: helper.Command, Args: helper.Args}
	if err := m.SaveProvider(ctx, p); err != nil {
		t.Fatal(err)
	}
	th, err := m.CreateThread(ctx, protocol.ThreadCreateParams{WorktreeID: "wt_1", Provider: p.ID})
	if err != nil {
		t.Fatal(err)
	}
	ts, _ := m.state(th.ID)
	for _, msg := range []string{"first", "second"} {
		if _, err = m.SendPrompt(ctx, protocol.ThreadPromptParams{ThreadID: th.ID, Text: msg}); err != nil {
			t.Fatal(err)
		}
		waitForCompletion(t, ctx, ts)
		if msg == "first" {
			p.Command = "no-such-executable-prism-test"
			if err = m.SaveProvider(ctx, p); err != nil {
				t.Fatal(err)
			}
			if _, err = m.Handoff(ctx, protocol.ThreadHandoffParams{ThreadID: th.ID, ToProvider: p.ID}); err == nil {
				t.Fatal("invalid target should preserve previous runtime")
			}
		}
	}
	result, err := m.GetThread(ctx, th.ID)
	if err != nil {
		t.Fatal(err)
	}
	if result.Thread.TurnCount != 2 || result.Thread.Status != "idle" {
		t.Fatal(result.Thread)
	}
}

func TestAgyReadOnlyAndRetiredCLI(t *testing.T) {
	m, _, _, _, workdir := newTestHarness(t, nil, nil)
	if _, err := m.CreateThread(t.Context(), protocol.ThreadCreateParams{WorktreeID: "wt_1", Provider: "agy"}); err == nil {
		t.Fatal("accepted thread before workspace approval")
	}
	if _, ok := m.provider("gemini"); ok {
		t.Fatal("Gemini CLI must not be advertised")
	}
	for _, a := range m.discover(t.Context(), true, false) {
		if a.ID == "agy" && (!a.ReadOnly || a.SupportsMCP || a.Available || a.SupportsPolicy) {
			t.Fatal("incorrect agy capabilities")
		}
	}
	m.opts.Agy.Safety.Roots = []string{workdir}
	th, err := m.CreateThread(t.Context(), protocol.ThreadCreateParams{WorktreeID: "wt_1", Provider: "agy", Policy: PolicyTurbo})
	if err != nil || th.Policy != PolicyRequestReview {
		t.Fatal("unsafe agy policy", err)
	}
	if _, err := m.SetPolicy(t.Context(), th.ID, PolicyAuto); err == nil {
		t.Fatal("accepted policy escalation")
	}
}

func TestAgyDeniedLaunchConsumesNoBudget(t *testing.T) {
	m, st, _, _, root := newTestHarness(t, nil, nil)
	m.opts.Agy.Safety.Roots = []string{root}
	th, err := m.CreateThread(t.Context(), protocol.ThreadCreateParams{WorktreeID: "wt_1", Provider: "agy"})
	if err != nil {
		t.Fatal(err)
	}
	m.opts.Agy.Safety.Roots = nil
	m.opts.Agy.BinPath = "invalid"
	if _, err = m.SendPrompt(t.Context(), protocol.ThreadPromptParams{ThreadID: th.ID, Text: "offline"}); err == nil || !strings.Contains(err.Error(), "allowlist") {
		t.Fatal(err)
	}
	if _, err = m.SetViewMode(t.Context(), th.ID, "raw_cli"); err == nil || !strings.Contains(err.Error(), "allowlist") {
		t.Fatal(err)
	}
	if _, err = st.GetMeta(t.Context(), agy.StateKey); !errors.Is(err, store.ErrNotFound) {
		t.Fatal("denied launch modified budget", err)
	}
}

func TestHandoffExportAfterLongConversation(t *testing.T) {
	m, st, _, _, _ := newTestHarness(t, nil, nil)
	th, err := m.CreateThread(t.Context(), protocol.ThreadCreateParams{WorktreeID: "wt_1", Provider: "codex"})
	if err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 211; i++ {
		ev := protocol.ThreadEvent{ThreadID: th.ID, ID: fmt.Sprint(i), EventID: int64(i), Turn: i, Kind: "user_message", Payload: json.RawMessage(fmt.Sprintf(`{"text":"message-%d"}`, i))}
		if err = st.AppendThreadEvent(t.Context(), ev); err != nil {
			t.Fatal(err)
		}
	}
	bundle, err := m.ExportHandoffBundle(t.Context(), th.ID)
	if err != nil || !strings.Contains(bundle.Summary, "message-211") || strings.Contains(bundle.Summary, "message-200") {
		t.Fatal(bundle.Summary, err)
	}
}

func TestAgyLocalHandshake(t *testing.T) {
	if os.Getenv("PRISM_TEST_AGY") != "1" {
		t.Skip("opt-in isolated ACP handshake")
	}
	home := t.TempDir()
	for _, name := range []string{"HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR"} {
		t.Setenv(name, home)
	}
	t.Setenv("DBUS_SESSION_BUS_ADDRESS", "")
	t.Setenv("DISPLAY", "")
	t.Setenv("WAYLAND_DISPLAY", "")
	m, _, _, _, workdir := newTestHarness(t, nil, nil)
	m.opts.Agy.Safety.Roots = []string{workdir}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	th, err := m.CreateThread(ctx, protocol.ThreadCreateParams{Provider: "agy", WorktreeID: "wt_1"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = m.SetViewMode(ctx, th.ID, "raw_cli"); errors.Is(err, errAgyLogin) {
		t.Log("ACP initialize OK. session/new returned authentication required. No prompt sent.")
		return
	} else if err != nil {
		t.Fatal(err)
	}
	ts, _ := m.state(th.ID)
	ts.mu.Lock()
	rt := ts.runtime.(*acpRuntime)
	ts.mu.Unlock()
	if rt.sessionID == "" || rt.guard == nil || strings.Contains(string(rt.MirrorSnapshot()), workdir) {
		t.Fatal("unsafe handshake")
	}
	t.Log("agy ACP initialized and session created. No prompt sent.")
}

type writeCloser struct{ *strings.Builder }

func (writeCloser) Close() error { return nil }

func TestAgyHostDeniesWriteAndPermissionRequests(t *testing.T) {
	m, _, _, _, root := newTestHarness(t, nil, nil)
	w := writeCloser{&strings.Builder{}}
	rt := &acpRuntime{guard: m.agyGuard, stdin: w, spec: runtimeSpec{Cwd: root}, mirror: &terminalMirror{muted: true}}
	for _, method := range []string{"fs/write_text_file", "session/request_permission"} {
		rt.handleRequest(&rpcMessage{ID: json.RawMessage("1"), Method: method, Params: json.RawMessage(`{"path":"test.txt","content":"private-example"}`)})
	}
	if strings.Contains(w.String(), "private-example") || !strings.Contains(w.String(), "cancelled") || !strings.Contains(w.String(), "read-only") || len(rt.MirrorSnapshot()) != 0 {
		t.Fatal("unsafe ACP response")
	}
	if _, err := os.Stat(filepath.Join(root, "test.txt")); !os.IsNotExist(err) {
		t.Fatal("unexpected write")
	}
}
