package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

func TestAPIProfilesPersistenceMaskingEnvRefAndCLIPassthrough(t *testing.T) {
	dataDir := t.TempDir()
	t.Setenv("TEST_PRISM_ANTHROPIC_KEY", "sk-ant-resolved-998877")

	mockSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			if r.Header.Get("Authorization") == "Bearer sk-openai-secret-1234" || r.Header.Get("x-api-key") == "sk-ant-resolved-998877" {
				w.Header().Set("Content-Type", "application/json")
				fmt.Fprint(w, `{"data":[{"id":"ok"}]}`)
				return
			}
			w.WriteHeader(http.StatusUnauthorized)
			fmt.Fprint(w, `{"error":"bad key"}`)
		case "/v1beta/models":
			if r.Header.Get("x-goog-api-key") == "AIza-test-key-4321" {
				w.Header().Set("Content-Type", "application/json")
				fmt.Fprint(w, `{"models":[{"name":"models/gemini-2.5-pro"}]}`)
				return
			}
			w.WriteHeader(http.StatusForbidden)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer mockSrv.Close()

	ps, err := NewProfileStore(dataDir)
	if err != nil {
		t.Fatalf("NewProfileStore: %v", err)
	}

	passthrough := true
	pOpenAI, err := ps.Upsert(protocol.ProviderUpsertProfileParams{
		Name:           "Codex Proxy",
		Protocol:       APIProtocolOpenAICompat,
		BaseURL:        mockSrv.URL,
		APIKey:         "sk-openai-secret-1234",
		Model:          "gpt-5.2-codex",
		MaxTokens:      8192,
		ContextWindow:  200000,
		CLIPassthrough: &passthrough,
	})
	if err != nil {
		t.Fatalf("Upsert openai: %v", err)
	}
	if pOpenAI.APIKeyMasked != "sk-o••••1234" || !pOpenAI.HasAPIKey {
		t.Fatalf("unexpected masked key: %q (hasKey=%v)", pOpenAI.APIKeyMasked, pOpenAI.HasAPIKey)
	}

	pAnthropic, err := ps.Upsert(protocol.ProviderUpsertProfileParams{
		Name:           "Claude Env Ref",
		Protocol:       APIProtocolAnthropic,
		BaseURL:        mockSrv.URL,
		APIKey:         "${TEST_PRISM_ANTHROPIC_KEY}",
		Model:          "claude-sonnet-4-5",
		CLIPassthrough: &passthrough,
	})
	if err != nil {
		t.Fatalf("Upsert anthropic: %v", err)
	}
	if pAnthropic.APIKeyMasked != "${TEST_PRISM_ANTHROPIC_KEY}" {
		t.Fatalf("expected env var ref preserved in mask, got %q", pAnthropic.APIKeyMasked)
	}

	pGemini, err := ps.Upsert(protocol.ProviderUpsertProfileParams{
		Name:     "Gemini Direct",
		Protocol: APIProtocolGemini,
		BaseURL:  mockSrv.URL,
		APIKey:   "AIza-test-key-4321",
		Model:    "gemini-2.5-pro",
	})
	if err != nil {
		t.Fatalf("Upsert gemini: %v", err)
	}

	// Verify file permissions are 0600 on Unix.
	if runtime.GOOS != "windows" {
		fi, err := os.Stat(filepath.Join(dataDir, apiProfilesFileName))
		if err != nil {
			t.Fatalf("stat api_profiles.json: %v", err)
		}
		if fi.Mode().Perm() != 0o600 {
			t.Fatalf("api_profiles.json perms = %o, want 0600", fi.Mode().Perm())
		}
	}

	// Editing a profile with empty apiKey preserves existing secret.
	updated, err := ps.Upsert(protocol.ProviderUpsertProfileParams{
		ID:       pOpenAI.ID,
		Name:     "Codex Proxy Renamed",
		Protocol: APIProtocolOpenAICompat,
		BaseURL:  mockSrv.URL,
		Model:    "gpt-5.2-codex",
	})
	if err != nil || updated.APIKeyMasked != "sk-o••••1234" {
		t.Fatalf("expected secret preserved on edit, got %+v err=%v", updated, err)
	}

	// Reload from disk and verify all 3 profiles persist cleanly.
	ps2, err := NewProfileStore(dataDir)
	if err != nil {
		t.Fatalf("reload ProfileStore: %v", err)
	}
	if len(ps2.List()) != 3 {
		t.Fatalf("expected 3 reloaded profiles, got %d", len(ps2.List()))
	}

	// Test connectivity probes across all 3 protocols.
	ctx := context.Background()
	for _, id := range []string{pOpenAI.ID, pAnthropic.ID, pGemini.ID} {
		tr, err := ps2.Test(ctx, protocol.ProviderTestProfileParams{ID: id})
		if err != nil || !tr.OK || tr.StatusCode != 200 {
			t.Fatalf("TestProfile(%s) = %+v err=%v", id, tr, err)
		}
	}

	// Verify CLI env passthrough resolves literal & ${ENV_VAR} keys cleanly.
	claudeEnv := ps2.CLIPassthroughEnv("claude_code", "")
	if claudeEnv["ANTHROPIC_BASE_URL"] != mockSrv.URL || claudeEnv["ANTHROPIC_API_KEY"] != "sk-ant-resolved-998877" {
		t.Fatalf("unexpected claude_code passthrough env: %+v", claudeEnv)
	}
	codexEnv := ps2.CLIPassthroughEnv("codex", "")
	if codexEnv["OPENAI_BASE_URL"] != mockSrv.URL || codexEnv["OPENAI_API_KEY"] != "sk-openai-secret-1234" {
		t.Fatalf("unexpected codex passthrough env: %+v", codexEnv)
	}

	// Delete profile
	deleted, err := ps2.Delete(pGemini.ID)
	if err != nil || !deleted || len(ps2.List()) != 2 {
		t.Fatalf("Delete failed: deleted=%v len=%d err=%v", deleted, len(ps2.List()), err)
	}
}

func TestNativeAPIFiveToolSandboxedLoopAndPermissions(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell assertion in run_shell test")
	}

	var step atomic.Int32
	var receivedToolOutputs []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Messages []struct {
				Role    string `json:"role"`
				Content any    `json:"content"`
			} `json:"messages"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		if len(req.Messages) > 0 {
			last := req.Messages[len(req.Messages)-1]
			if last.Role == "tool" {
				if s, ok := last.Content.(string); ok {
					receivedToolOutputs = append(receivedToolOutputs, s)
				}
			}
		}

		n := step.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		switch n {
		case 1:
			// Step 1: call list_dir + read_file + grep_search (read-only tools)
			fmt.Fprint(w, `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"list_dir","arguments":"{\"path\":\".\"}"}},{"index":1,"id":"c2","function":{"name":"read_file","arguments":"{\"path\":\"hello.txt\"}"}},{"index":2,"id":"c3","function":{"name":"grep_search","arguments":"{\"query\":\"world\"}"}}]},"finish_reason":"tool_calls"}]}`+"\n\n")
			fmt.Fprint(w, "data: [DONE]\n\n")
		case 2:
			// Step 2: attempt sandbox escape via edit_file (rejected) + valid edit_file on hello.txt (gated in supervised)
			fmt.Fprint(w, `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c4","function":{"name":"edit_file","arguments":"{\"path\":\"../escape.txt\",\"content\":\"bad\"}"}},{"index":1,"id":"c5","function":{"name":"edit_file","arguments":"{\"path\":\"hello.txt\",\"old_string\":\"world\",\"new_string\":\"prismrover\"}"}}]},"finish_reason":"tool_calls"}]}`+"\n\n")
			fmt.Fprint(w, "data: [DONE]\n\n")
		case 3:
			// Step 3: call run_shell (will be denied first so we verify denial feedback!)
			fmt.Fprint(w, `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c6","function":{"name":"run_shell","arguments":"{\"command\":\"rm -rf tmp\"}"}}]},"finish_reason":"tool_calls"}]}`+"\n\n")
			fmt.Fprint(w, "data: [DONE]\n\n")
		case 4:
			// Step 4: model adjusts after denial and runs safe verification command
			fmt.Fprint(w, `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c7","function":{"name":"run_shell","arguments":"{\"command\":\"cat hello.txt\"}"}}]},"finish_reason":"tool_calls"}]}`+"\n\n")
			fmt.Fprint(w, "data: [DONE]\n\n")
		default:
			// Step 5: final streamed text answer
			fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"All 5 sandbox tools verified!"},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":20}}`+"\n\n")
			fmt.Fprint(w, "data: [DONE]\n\n")
		}
	}))
	defer srv.Close()

	cp := newFakeCheckpoints()
	mgr, _, bus, _, wtDir := newTestHarness(t, nil, cp)
	if err := os.WriteFile(filepath.Join(wtDir, "hello.txt"), []byte("hello world\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	prof, err := mgr.UpsertProfile(protocol.ProviderUpsertProfileParams{
		Name:     "Local OpenAI Mock",
		Protocol: APIProtocolOpenAICompat,
		BaseURL:  srv.URL,
		APIKey:   "sk-local-mock",
		Model:    "gpt-5.2-codex",
	})
	if err != nil {
		t.Fatalf("UpsertProfile: %v", err)
	}

	ctx := context.Background()
	subCh, unsub := bus.Subscribe("test-api-perms", 64)
	defer unsub()

	th, err := mgr.CreateThread(ctx, protocol.ThreadCreateParams{
		WorktreeID: "wt_1",
		Title:      "5-Tool Sandbox Loop",
		Provider:   "api",
		ProfileID:  prof.ID,
		Policy:     PolicySupervised,
	})
	if err != nil {
		t.Fatalf("CreateThread: %v", err)
	}

	if _, err := mgr.SendPrompt(ctx, protocol.ThreadPromptParams{
		ThreadID: th.ID,
		Text:     "Update hello.txt and verify it",
	}); err != nil {
		t.Fatalf("SendPrompt: %v", err)
	}

	// Expect 3 permission prompts in order:
	// 1) edit_file(hello.txt) -> allow_once
	// 2) run_shell(rm -rf tmp) -> deny with reason
	// 3) run_shell(cat hello.txt) -> allow_once
	waitPerm := func(wantTool string) protocol.PermissionRequest {
		t.Helper()
		deadline := time.After(5 * time.Second)
		for {
			select {
			case notif := <-subCh:
				if notif.Method == protocol.EventPermissionRequested {
					raw, _ := notif.Params.(json.RawMessage)
					var env protocol.PermissionNotification
					if json.Unmarshal(raw, &env) == nil && env.Permission.ThreadID == th.ID {
						if env.Permission.ToolName != wantTool {
							t.Fatalf("got permission for %q, want %q", env.Permission.ToolName, wantTool)
						}
						return env.Permission
					}
				}
			case <-deadline:
				t.Fatalf("timed out waiting for permission %q", wantTool)
			}
		}
	}

	p1 := waitPerm(toolEditFile)
	if _, err := mgr.ResolvePermission(ctx, p1.ID, DecisionAllowOnce, ""); err != nil {
		t.Fatalf("approve edit_file: %v", err)
	}

	p2 := waitPerm(toolRunShell)
	if _, err := mgr.ResolvePermission(ctx, p2.ID, DecisionDeny, "do not run rm, just cat hello.txt"); err != nil {
		t.Fatalf("deny rm: %v", err)
	}

	p3 := waitPerm(toolRunShell)
	if _, err := mgr.ResolvePermission(ctx, p3.ID, DecisionAllowOnce, ""); err != nil {
		t.Fatalf("approve cat: %v", err)
	}

	wctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := mgr.WaitForTurn(wctx, th.ID); err != nil {
		t.Fatalf("WaitForTurn: %v", err)
	}

	// Verify file edited on disk and sandbox escape never happened!
	gotBytes, err := os.ReadFile(filepath.Join(wtDir, "hello.txt"))
	if err != nil || string(gotBytes) != "hello prismrover\n" {
		t.Fatalf("hello.txt = %q (err=%v), want %q", string(gotBytes), err, "hello prismrover\n")
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(wtDir), "escape.txt")); !os.IsNotExist(err) {
		t.Fatalf("sandbox escape file must NOT exist!")
	}

	// Verify denial reason and shell output were fed back to the model.
	joinedToolOut := strings.Join(receivedToolOutputs, "\n---\n")
	if !strings.Contains(joinedToolOut, "do not run rm, just cat hello.txt") {
		t.Fatalf("expected denial reason fed back to model, got:\n%s", joinedToolOut)
	}
	if !strings.Contains(joinedToolOut, "hello prismrover") {
		t.Fatalf("expected cat output fed back to model, got:\n%s", joinedToolOut)
	}

	// Verify post-turn hidden checkpoint triggered!
	select {
	case c := <-cp.ch:
		if c.Turn != 1 {
			t.Fatalf("expected checkpoint turn 1, got %d", c.Turn)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for post-turn checkpoint")
	}
}

func TestNativeAPIAnthropicAndGeminiToolCalling(t *testing.T) {
	var antStep, gemStep atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		switch {
		case strings.HasSuffix(r.URL.Path, "/messages"):
			if antStep.Add(1) == 1 {
				fmt.Fprint(w, `data: {"type":"message_start","message":{"usage":{"input_tokens":15}}}`+"\n\n")
				fmt.Fprint(w, `data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_1","name":"read_file","input":{}}}`+"\n\n")
				fmt.Fprint(w, `data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"note.md\"}"}}`+"\n\n")
				fmt.Fprint(w, `data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":8}}`+"\n\n")
			} else {
				fmt.Fprint(w, `data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Anthropic read note.md OK"}}`+"\n\n")
				fmt.Fprint(w, `data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":6}}`+"\n\n")
			}
		case strings.Contains(r.URL.Path, ":streamGenerateContent"):
			if gemStep.Add(1) == 1 {
				fmt.Fprint(w, `data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"read_file","args":{"path":"note.md"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":20,"candidatesTokenCount":7}}`+"\n\n")
			} else {
				fmt.Fprint(w, `data: {"candidates":[{"content":{"parts":[{"text":"Gemini read note.md OK"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":25,"candidatesTokenCount":9}}`+"\n\n")
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	mgr, _, _, _, wtDir := newTestHarness(t, nil, nil)
	if err := os.WriteFile(filepath.Join(wtDir, "note.md"), []byte("# PrismRover\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()
	antProf, err := mgr.UpsertProfile(protocol.ProviderUpsertProfileParams{
		Name: "Anthropic Mock", Protocol: APIProtocolAnthropic, BaseURL: srv.URL, APIKey: "sk-ant", Model: "claude-sonnet-4-5",
	})
	if err != nil {
		t.Fatal(err)
	}
	gemProf, err := mgr.UpsertProfile(protocol.ProviderUpsertProfileParams{
		Name: "Gemini Mock", Protocol: APIProtocolGemini, BaseURL: srv.URL, APIKey: "AIza-gem", Model: "gemini-2.5-pro",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Test Anthropic tool loop
	thAnt, err := mgr.CreateThread(ctx, protocol.ThreadCreateParams{WorktreeID: "wt_1", Provider: "api", ProfileID: antProf.ID, Policy: PolicyAutoEdit})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.SendPrompt(ctx, protocol.ThreadPromptParams{ThreadID: thAnt.ID, Text: "Read note.md"}); err != nil {
		t.Fatal(err)
	}
	wctx1, c1 := context.WithTimeout(ctx, 5*time.Second)
	defer c1()
	if err := mgr.WaitForTurn(wctx1, thAnt.ID); err != nil {
		t.Fatal(err)
	}
	if snap := StripANSI(string(mgr.MirrorSnapshot(thAnt.ID))); !strings.Contains(snap, "Anthropic read note.md OK") {
		t.Fatalf("unexpected Anthropic mirror: %q", snap)
	}

	// Test Gemini tool loop
	thGem, err := mgr.CreateThread(ctx, protocol.ThreadCreateParams{WorktreeID: "wt_1", Provider: "api", ProfileID: gemProf.ID, Policy: PolicyAutoEdit})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.SendPrompt(ctx, protocol.ThreadPromptParams{ThreadID: thGem.ID, Text: "Read note.md"}); err != nil {
		t.Fatal(err)
	}
	wctx2, c2 := context.WithTimeout(ctx, 5*time.Second)
	defer c2()
	if err := mgr.WaitForTurn(wctx2, thGem.ID); err != nil {
		t.Fatal(err)
	}
	gotGem, err := mgr.GetThread(ctx, thGem.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotGem.Thread.InputTokens != 45 || gotGem.Thread.OutputTokens != 16 {
		t.Fatalf("unexpected Gemini token counts: in=%d out=%d", gotGem.Thread.InputTokens, gotGem.Thread.OutputTokens)
	}
	var contextFound bool
	for _, ev := range gotGem.Events {
		if ev.Kind == "assistant_message" && strings.Contains(string(ev.Payload), `"contextTokens":34`) {
			contextFound = true
		}
	}
	if !contextFound {
		t.Fatal("context should count only the last call, 25 input + 9 output")
	}
	if snap := StripANSI(string(mgr.MirrorSnapshot(thGem.ID))); !strings.Contains(snap, "Gemini read note.md OK") {
		t.Fatalf("unexpected Gemini mirror: %q", snap)
	}
}
