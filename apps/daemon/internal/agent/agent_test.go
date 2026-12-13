package agent

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/pty"
	"github.com/prism-rover/prover/apps/daemon/internal/store"
)

type testEventBus struct {
	mu    sync.RWMutex
	store *store.Store
	subs  map[string]chan protocol.Notification
}

func newTestEventBus(st *store.Store) *testEventBus {
	return &testEventBus{store: st, subs: make(map[string]chan protocol.Notification)}
}

func (b *testEventBus) Subscribe(id string, buf int) (<-chan protocol.Notification, func()) {
	ch := make(chan protocol.Notification, buf)
	b.mu.Lock()
	b.subs[id] = ch
	b.mu.Unlock()
	return ch, func() {
		b.mu.Lock()
		if cur, ok := b.subs[id]; ok && cur == ch {
			delete(b.subs, id)
			close(cur)
		}
		b.mu.Unlock()
	}
}

func (b *testEventBus) PublishDurable(ctx context.Context, stream, method string, payload any) (protocol.StoredEvent, error) {
	stored, err := b.store.AppendEvent(ctx, stream, method, payload)
	if err != nil {
		return protocol.StoredEvent{}, err
	}
	b.fanout(protocol.Notification{
		JSONRPC:   protocol.JSONRPCVersion,
		Method:    method,
		Params:    json.RawMessage(stored.Payload),
		EventID:   stored.EventID,
		Timestamp: stored.CreatedAt,
	})
	return stored, nil
}

func (b *testEventBus) PublishEphemeral(method string, payload any) {
	b.fanout(protocol.Notification{
		JSONRPC:   protocol.JSONRPCVersion,
		Method:    method,
		Params:    payload,
		Timestamp: nowUTC(),
	})
}

func (b *testEventBus) fanout(n protocol.Notification) {
	b.mu.RLock()
	defer b.mu.RUnlock()
	for _, ch := range b.subs {
		select {
		case ch <- n:
		default:
		}
	}
}

// ============================================================================
// Subprocess ACP helper (standard Go TestHelperProcess pattern)
// ============================================================================

func TestHelperProcess(t *testing.T) {
	if os.Getenv("GO_WANT_ACP_HELPER") != "1" {
		return
	}
	defer os.Exit(0)

	mode := os.Getenv("GO_ACP_MODE")
	if mode == "" {
		mode = "full"
	}

	br := bufio.NewReader(os.Stdin)
	var writeMu sync.Mutex
	writeJSON := func(v any) {
		raw, err := json.Marshal(v)
		if err != nil {
			os.Exit(2)
		}
		writeMu.Lock()
		_, _ = os.Stdout.Write(append(raw, '\n'))
		writeMu.Unlock()
	}

	readMsg := func() (*rpcMessage, error) {
		line, err := br.ReadBytes('\n')
		if err != nil && len(bytes.TrimSpace(line)) == 0 {
			return nil, err
		}
		var m rpcMessage
		if uerr := json.Unmarshal(bytes.TrimSpace(line), &m); uerr != nil {
			return nil, uerr
		}
		return &m, nil
	}

	mcpCount := 0
	sessionID := "acp_sess_helper_1"

	for {
		msg, err := readMsg()
		if err != nil {
			return
		}
		switch msg.Method {
		case "initialize":
			writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      msg.ID,
				"result": map[string]any{
					"protocolVersion": ACPProtocolVersion,
					"agentInfo":       map[string]any{"name": "test-acp-agent", "version": "1.0.0"},
				},
			})

		case "session/new":
			var p struct {
				Cwd        string           `json:"cwd"`
				MCPServers []map[string]any `json:"mcpServers"`
			}
			_ = json.Unmarshal(msg.Params, &p)
			mcpCount = len(p.MCPServers)
			writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      msg.ID,
				"result":  map[string]any{"sessionId": sessionID},
			})

		case "session/set_model":
			writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      msg.ID,
				"result":  map[string]any{},
			})

		case "session/prompt":
			var p struct {
				SessionID string            `json:"sessionId"`
				Prompt    []acpContentBlock `json:"prompt"`
			}
			_ = json.Unmarshal(msg.Params, &p)
			promptText := ""
			if len(p.Prompt) > 0 {
				promptText = p.Prompt[0].Text
			}

			switch mode {
			case "echo":
				reply := fmt.Sprintf("ECHO[mcp=%d]: %s", mcpCount, promptText)
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": sessionID,
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": reply},
						},
					},
				})
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"id":      msg.ID,
					"result": map[string]any{
						"stopReason": "end_turn",
						"usage":      map[string]any{"inputTokens": 20, "outputTokens": 12},
					},
				})

			case "block_cancel":
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"id":      "perm_cancel_1",
					"method":  "session/request_permission",
					"params": map[string]any{
						"sessionId": sessionID,
						"toolCall": map[string]any{
							"toolCallId": "tc_cancel",
							"title":      "Deploy production",
							"kind":       "execute",
							"rawInput":   map[string]any{"command": "git push origin main"},
						},
						"options": []map[string]any{
							{"optionId": "opt_once", "name": "Allow", "kind": "allow_once"},
							{"optionId": "opt_deny", "name": "Deny", "kind": "reject_once"},
						},
					},
				})
				// Drain until either permission response or cancel notification arrives.
				for {
					in, rerr := readMsg()
					if rerr != nil {
						return
					}
					if in.Method == "session/cancel" || len(in.ID) > 0 {
						break
					}
				}
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"id":      msg.ID,
					"result":  map[string]any{"stopReason": "cancelled"},
				})

			default: // "full"
				// 1. Reasoning chunk
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": sessionID,
						"update": map[string]any{
							"sessionUpdate": "agent_thought_chunk",
							"content":       map[string]any{"type": "text", "text": "Analyzing the worktree and preparing to run go test."},
						},
					},
				})
				// 2. Plan
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": sessionID,
						"update": map[string]any{
							"sessionUpdate": "plan",
							"entries": []map[string]any{
								{"content": "Run unit tests", "priority": "high", "status": "in_progress"},
								{"content": "Summarize results", "priority": "medium", "status": "pending"},
							},
						},
					},
				})
				// 3. Tool call
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": sessionID,
						"update": map[string]any{
							"sessionUpdate": "tool_call",
							"toolCallId":    "tc_1",
							"title":         "Run go test",
							"kind":          "execute",
							"status":        "in_progress",
							"rawInput":      map[string]any{"command": "go test ./..."},
						},
					},
				})
				// 4. Bidirectional permission request
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"id":      "perm_req_1",
					"method":  "session/request_permission",
					"params": map[string]any{
						"sessionId": sessionID,
						"toolCall": map[string]any{
							"toolCallId": "tc_1",
							"title":      "Run go test",
							"kind":       "execute",
							"rawInput":   map[string]any{"command": "go test ./..."},
						},
						"options": []map[string]any{
							{"optionId": "opt_allow_once", "name": "Allow once", "kind": "allow_once"},
							{"optionId": "opt_allow_always", "name": "Allow always", "kind": "allow_always"},
							{"optionId": "opt_reject_once", "name": "Deny", "kind": "reject_once"},
						},
					},
				})
				// 5. Block until client responds to perm_req_1
				var optionID string
				for {
					resp, rerr := readMsg()
					if rerr != nil {
						return
					}
					if strings.Trim(string(resp.ID), `"`) == "perm_req_1" {
						var res struct {
							Outcome struct {
								Outcome  string `json:"outcome"`
								OptionID string `json:"optionId"`
							} `json:"outcome"`
						}
						_ = json.Unmarshal(resp.Result, &res)
						optionID = res.Outcome.OptionID
						break
					}
				}
				// 6. Tool call completed update
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": sessionID,
						"update": map[string]any{
							"sessionUpdate": "tool_call_update",
							"toolCallId":    "tc_1",
							"status":        "completed",
							"content": []map[string]any{
								{
									"type":    "content",
									"content": map[string]any{"type": "text", "text": "PASS ok (" + optionID + ")"},
								},
							},
						},
					},
				})
				// 7. Streaming assistant chunks
				for _, chunk := range []string{"Tests passed ", fmt.Sprintf("(mcp=%d, decision=%s).", mcpCount, optionID)} {
					writeJSON(map[string]any{
						"jsonrpc": "2.0",
						"method":  "session/update",
						"params": map[string]any{
							"sessionId": sessionID,
							"update": map[string]any{
								"sessionUpdate": "agent_message_chunk",
								"content":       map[string]any{"type": "text", "text": chunk},
							},
						},
					})
				}
				// 8. Final session/prompt response
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"id":      msg.ID,
					"result": map[string]any{
						"stopReason": "end_turn",
						"usage":      map[string]any{"inputTokens": 120, "outputTokens": 45},
					},
				})
			}
		}
	}
}

// ============================================================================
// Test fixtures
// ============================================================================

type fakeWorktreeResolver struct {
	mu   sync.Mutex
	info map[string]WorktreeInfo
}

func (f *fakeWorktreeResolver) ResolveWorktree(_ context.Context, id string) (WorktreeInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	info, ok := f.info[id]
	if !ok {
		return WorktreeInfo{}, invalidf("worktree %q not found", id)
	}
	return info, nil
}

type fakeCheckpointCreator struct {
	mu    sync.Mutex
	calls []protocol.Checkpoint
	ch    chan protocol.Checkpoint
}

func newFakeCheckpoints() *fakeCheckpointCreator {
	return &fakeCheckpointCreator{ch: make(chan protocol.Checkpoint, 16)}
}

func (f *fakeCheckpointCreator) CreateCheckpoint(_ context.Context, threadID, worktreeID string, turn int, summary string) (protocol.Checkpoint, error) {
	cp := protocol.Checkpoint{
		ID:           fmt.Sprintf("cp_%s_%d", threadID, turn),
		ThreadID:     threadID,
		WorktreeID:   worktreeID,
		Turn:         turn,
		Ref:          fmt.Sprintf("refs/prover/checkpoints/%s/%d", threadID, turn),
		CommitSHA:    fmt.Sprintf("deadbeef%04d", turn),
		Summary:      summary,
		FilesChanged: 1,
		Additions:    10,
		Deletions:    2,
		CreatedAt:    nowUTC(),
	}
	f.mu.Lock()
	f.calls = append(f.calls, cp)
	f.mu.Unlock()
	f.ch <- cp
	return cp, nil
}

func acpHelperProvider(t *testing.T, name, mode string) ProviderConfig {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	return ProviderConfig{
		Name:        name,
		DisplayName: "Test ACP (" + name + ")",
		Protocol:    ProtocolACP,
		Command:     exe,
		Args:        []string{"-test.run=^TestHelperProcess$"},
		Env: map[string]string{
			"GO_WANT_ACP_HELPER": "1",
			"GO_ACP_MODE":        mode,
		},
	}
}

func newTestHarness(t *testing.T, providers map[string]ProviderConfig, cp CheckpointCreator) (*Manager, *store.Store, *testEventBus, *pty.Manager, string) {
	t.Helper()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	bus := newTestEventBus(st)
	ptyMgr := pty.NewManager(256*1024, "/bin/sh", pty.Callbacks{})
	wtDir := t.TempDir()

	wt := protocol.Worktree{
		ID:         "wt_1",
		RepoID:     "repo_1",
		Name:       "fix-tests",
		Branch:     "wt/fix-tests",
		BaseBranch: "main",
		Path:       wtDir,
		TargetID:   "local",
		Status:     "ready",
	}
	resolver := &fakeWorktreeResolver{
		info: map[string]WorktreeInfo{
			wt.ID: {
				Worktree:    wt,
				RepoPath:    wtDir,
				DiffSummary: "2 files modified (+24 -5): internal/agent/acp.go, internal/agent/policy.go",
				Additions:   24,
				Deletions:   5,
				ProjectConfig: &protocol.ProverProjectConfig{
					MCPServers: map[string]protocol.MCPServerConfig{
						"github": {Command: "npx", Args: []string{"-y", "@modelcontextprotocol/server-github"}, Env: map[string]string{"GITHUB_TOKEN": "tok"}},
					},
				},
			},
		},
	}

	mgr, err := NewManager(Options{
		NodeID:      "node_test",
		Store:       st,
		Bus:         bus,
		PTY:         ptyMgr,
		Worktrees:   resolver,
		Checkpoints: cp,
		Providers:   providers,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	t.Cleanup(func() {
		_ = mgr.Close()
		ptyMgr.CloseAll()
		_ = st.Close()
	})
	return mgr, st, bus, ptyMgr, wtDir
}

// ============================================================================
// 1. Real Subprocess ACP JSON-RPC Stdio + Permission Interception Test
// ============================================================================

func TestACPRuntimeSubprocess(t *testing.T) {
	cp := newFakeCheckpoints()
	mgr, _, bus, ptyMgr, _ := newTestHarness(t, map[string]ProviderConfig{
		"acp": acpHelperProvider(t, "acp", "full"),
	}, cp)

	notifs, unsub := bus.Subscribe("test-acp", 256)
	defer unsub()

	ctx := context.Background()
	th, err := mgr.CreateThread(ctx, protocol.ThreadCreateParams{
		WorktreeID: "wt_1",
		Title:      "ACP Subprocess Test",
		Provider:   "acp",
		Policy:     PolicySupervised,
	})
	if err != nil {
		t.Fatalf("CreateThread: %v", err)
	}

	res, err := mgr.SendPrompt(ctx, protocol.ThreadPromptParams{
		ThreadID: th.ID,
		Text:     "Run the test suite",
		Mode:     "execute",
	})
	if err != nil {
		t.Fatalf("SendPrompt: %v", err)
	}
	if !res.Accepted || res.Turn != 1 {
		t.Fatalf("unexpected SendPrompt result: %+v", res)
	}

	// Wait for permission.requested and node.alert notifications on EventBus.
	var permReq protocol.PermissionRequest
	var sawAlert bool
	deadline := time.After(10 * time.Second)
	for permReq.ID == "" || !sawAlert {
		select {
		case n := <-notifs:
			switch n.Method {
			case protocol.EventPermissionRequested:
				var p protocol.PermissionNotification
				raw, _ := json.Marshal(n.Params)
				_ = json.Unmarshal(raw, &p)
				permReq = p.Permission
			case protocol.EventNodeAlert:
				sawAlert = true
			}
		case <-deadline:
			t.Fatalf("timed out waiting for permission.requested (%q) and node.alert (%v)", permReq.ID, sawAlert)
		}
	}

	if permReq.ActionKind != ActionShell || permReq.Command != "go test ./..." {
		t.Fatalf("unexpected permission request: %+v", permReq)
	}

	// Verify thread is blocked and pending permission is visible via GetThread.
	detail, err := mgr.GetThread(ctx, th.ID)
	if err != nil {
		t.Fatalf("GetThread while blocked: %v", err)
	}
	if detail.Thread.Status != "blocked" {
		t.Fatalf("expected status blocked, got %q", detail.Thread.Status)
	}
	if len(detail.PendingPermissions) != 1 || detail.PendingPermissions[0].ID != permReq.ID {
		t.Fatalf("expected 1 pending permission, got %+v", detail.PendingPermissions)
	}

	// Switch to raw_cli while blocked — must keep the live ACP session intact and expose mirror PTY.
	vmRes, err := mgr.SetViewMode(ctx, th.ID, "raw_cli")
	if err != nil {
		t.Fatalf("SetViewMode(raw_cli): %v", err)
	}
	if vmRes.PTYSessionID == "" {
		t.Fatalf("expected live mirror ptySessionId for ACP thread")
	}
	if _, err := ptyMgr.Get(vmRes.PTYSessionID); err != nil {
		t.Fatalf("mirror PTY session not found in pty.Manager: %v", err)
	}

	// Resolve permission with allow_once -> unblocks the ACP subprocess!
	resolved, err := mgr.ResolvePermission(ctx, permReq.ID, DecisionAllowOnce, "looks good")
	if err != nil {
		t.Fatalf("ResolvePermission: %v", err)
	}
	if resolved.Status != "resolved" || resolved.Decision != DecisionAllowOnce {
		t.Fatalf("unexpected resolved permission: %+v", resolved)
	}

	// Wait for the turn to finish and the post-turn checkpoint to be created.
	waitCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := mgr.WaitForTurn(waitCtx, th.ID); err != nil {
		t.Fatalf("WaitForTurn: %v", err)
	}

	select {
	case gotCP := <-cp.ch:
		if gotCP.Turn != 1 || gotCP.ThreadID != th.ID {
			t.Fatalf("unexpected checkpoint: %+v", gotCP)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for post-turn checkpoint")
	}

	// Verify we received permission.resolved and assistant_delta on EventBus.
	sawResolved := false
	sawDelta := false
	drainDeadline := time.After(500 * time.Millisecond)
drain:
	for {
		select {
		case n := <-notifs:
			switch n.Method {
			case protocol.EventPermissionResolved:
				sawResolved = true
			case protocol.EventThreadEvent:
				var te protocol.ThreadEventNotification
				raw, _ := json.Marshal(n.Params)
				_ = json.Unmarshal(raw, &te)
				if te.Event.Kind == "assistant_delta" {
					sawDelta = true
				}
			}
		case <-drainDeadline:
			break drain
		}
	}
	if !sawResolved {
		t.Fatalf("expected permission.resolved notification on EventBus")
	}
	if !sawDelta {
		t.Fatalf("expected assistant_delta streaming notification on EventBus")
	}

	// Verify final GetThread timeline contains every structured event kind!
	// Wait briefly for the async checkpoint event to persist.
	var finalDetail protocol.ThreadGetResult
	for range 30 {
		finalDetail, err = mgr.GetThread(ctx, th.ID)
		if err != nil {
			t.Fatalf("GetThread final: %v", err)
		}
		if len(finalDetail.Checkpoints) == 1 {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if finalDetail.Thread.Status != "idle" {
		t.Fatalf("expected final status idle, got %q", finalDetail.Thread.Status)
	}
	if finalDetail.Thread.InputTokens != 120 || finalDetail.Thread.OutputTokens != 45 {
		t.Fatalf("expected tokens 120/45, got %d/%d", finalDetail.Thread.InputTokens, finalDetail.Thread.OutputTokens)
	}
	if len(finalDetail.PendingPermissions) != 0 {
		t.Fatalf("expected 0 pending permissions, got %d", len(finalDetail.PendingPermissions))
	}

	kinds := map[string]bool{}
	var assistantText string
	for _, ev := range finalDetail.Events {
		kinds[ev.Kind] = true
		if ev.Kind == "assistant_message" {
			var body struct {
				Text string `json:"text"`
			}
			_ = json.Unmarshal(ev.Payload, &body)
			assistantText = body.Text
		}
	}
	for _, want := range []string{
		"user_message", "reasoning", "plan", "tool_call",
		"permission_requested", "permission_resolved",
		"tool_result", "assistant_message", "checkpoint",
	} {
		if !kinds[want] {
			t.Fatalf("missing expected ThreadEvent kind %q; saw %v", want, kinds)
		}
	}
	if !strings.Contains(assistantText, "mcp=1") || !strings.Contains(assistantText, "opt_allow_once") {
		t.Fatalf("unexpected assistant_message text: %q", assistantText)
	}

	// Verify synthetic terminal mirror contains real protocol/tool output.
	mirror := StripANSI(string(mgr.MirrorSnapshot(th.ID)))
	if !strings.Contains(mirror, "Run go test") || !strings.Contains(mirror, "Tests passed") {
		t.Fatalf("expected synthetic terminal mirror to show tool & output, got:\n%s", mirror)
	}
}

// ============================================================================
// 2. 3-Tier Policy Matrix, allow_always Caching, Deny Reason & HookHandler Test
// ============================================================================

func TestPolicyMatrixAndAllowAlways(t *testing.T) {
	mgr, _, _, _, _ := newTestHarness(t, nil, nil)
	ctx := context.Background()

	// Helper: start Authorize in background and return pending permission ID + verdict chan.
	startBlocked := func(t *testing.T, threadID string, ask PermissionAsk) (string, <-chan Verdict) {
		t.Helper()
		vch := make(chan Verdict, 1)
		go func() {
			v, err := mgr.Authorize(ctx, threadID, ask)
			if err != nil {
				t.Errorf("Authorize unexpected error: %v", err)
			}
			vch <- v
		}()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			perms, err := mgr.ListPermissions(ctx, threadID, "pending")
			if err == nil && len(perms) > 0 {
				return perms[len(perms)-1].ID, vch
			}
			time.Sleep(15 * time.Millisecond)
		}
		t.Fatalf("expected Authorize(%s) to block with pending permission", ask.ActionKind)
		return "", nil
	}

	// --- Policy 1: supervised blocks file_write AND shell ---
	thSup, err := mgr.CreateThread(ctx, protocol.ThreadCreateParams{
		WorktreeID: "wt_1", Provider: "claude_code", Policy: PolicySupervised,
	})
	if err != nil {
		t.Fatalf("CreateThread supervised: %v", err)
	}
	fwID, fwCh := startBlocked(t, thSup.ID, PermissionAsk{ActionKind: ActionFileWrite, FilePath: "main.go"})
	if _, err := mgr.ResolvePermission(ctx, fwID, DecisionDeny, "no edits yet"); err != nil {
		t.Fatalf("ResolvePermission deny: %v", err)
	}
	vDeny := <-fwCh
	if vDeny.Allowed() || vDeny.Decision != DecisionDeny || vDeny.Reason != "no edits yet" {
		t.Fatalf("expected deny with reason, got %+v", vDeny)
	}

	// shell with allow_always caches rule by actionKind + command prefix ("go test").
	shID, shCh := startBlocked(t, thSup.ID, PermissionAsk{ActionKind: ActionShell, Command: "go test ./..."})
	if _, err := mgr.ResolvePermission(ctx, shID, DecisionAllowAlways, "trust go test"); err != nil {
		t.Fatalf("ResolvePermission allow_always: %v", err)
	}
	vAlways := <-shCh
	if !vAlways.Allowed() || vAlways.Decision != DecisionAllowAlways {
		t.Fatalf("expected allow_always, got %+v", vAlways)
	}

	// Same command prefix ("go test ./internal/agent/...") must now auto-allow without blocking!
	vCached, err := mgr.Authorize(ctx, thSup.ID, PermissionAsk{ActionKind: ActionShell, Command: "go test ./internal/agent/..."})
	if err != nil {
		t.Fatalf("Authorize cached: %v", err)
	}
	if !vCached.Allowed() || !vCached.Automatic || vCached.Decision != DecisionAllowAlways {
		t.Fatalf("expected cached allow_always auto-approval, got %+v", vCached)
	}

	// A DIFFERENT shell command must still block under supervised!
	rmID, rmCh := startBlocked(t, thSup.ID, PermissionAsk{ActionKind: ActionShell, Command: "rm -rf dist"})
	if _, err := mgr.ResolvePermission(ctx, rmID, DecisionAllowOnce, ""); err != nil {
		t.Fatalf("ResolvePermission rm: %v", err)
	}
	if v := <-rmCh; !v.Allowed() {
		t.Fatalf("expected allow_once, got %+v", v)
	}

	// --- Policy 2: auto_edit auto-allows file_write, blocks shell/file_delete/mcp_tool/git_push ---
	thAuto, err := mgr.CreateThread(ctx, protocol.ThreadCreateParams{
		WorktreeID: "wt_1", Provider: "claude_code", Policy: PolicyAutoEdit,
	})
	if err != nil {
		t.Fatalf("CreateThread auto_edit: %v", err)
	}
	vFW, err := mgr.Authorize(ctx, thAuto.ID, PermissionAsk{ActionKind: ActionFileWrite, FilePath: "app.go"})
	if err != nil || !vFW.Allowed() || !vFW.Automatic {
		t.Fatalf("auto_edit must auto-allow file_write, got %+v err=%v", vFW, err)
	}
	for _, gated := range []PermissionAsk{
		{ActionKind: ActionShell, Command: "make build"},
		{ActionKind: ActionFileDelete, FilePath: "old.go"},
		{ActionKind: ActionMCPTool, ToolName: "mcp__gh__pr", Source: SourceMCP},
		{ActionKind: ActionGitPush, Command: "git push origin main"},
	} {
		pid, pch := startBlocked(t, thAuto.ID, gated)
		if _, err := mgr.ResolvePermission(ctx, pid, DecisionAllowOnce, ""); err != nil {
			t.Fatalf("ResolvePermission %s: %v", gated.ActionKind, err)
		}
		if v := <-pch; !v.Allowed() {
			t.Fatalf("expected allow_once for %s, got %+v", gated.ActionKind, v)
		}
	}

	// Upgrading supervised -> auto_edit auto-resolves a pending file_write!
	pendingFW, pendingCh := startBlocked(t, thSup.ID, PermissionAsk{ActionKind: ActionFileWrite, FilePath: "upgrade.go"})
	_ = pendingFW
	if _, err := mgr.SetPolicy(ctx, thSup.ID, PolicyAutoEdit); err != nil {
		t.Fatalf("SetPolicy: %v", err)
	}
	select {
	case v := <-pendingCh:
		if !v.Allowed() {
			t.Fatalf("expected pending file_write auto-allowed after SetPolicy(auto_edit), got %+v", v)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for SetPolicy to auto-resolve pending file_write")
	}

	// --- Policy 3: full_access auto-allows everything ---
	thFull, err := mgr.CreateThread(ctx, protocol.ThreadCreateParams{
		WorktreeID: "wt_1", Provider: "claude_code", Policy: PolicyFullAccess,
	})
	if err != nil {
		t.Fatalf("CreateThread full_access: %v", err)
	}
	for _, kind := range []string{ActionShell, ActionFileWrite, ActionFileDelete, ActionMCPTool, ActionGitPush} {
		v, err := mgr.Authorize(ctx, thFull.ID, PermissionAsk{ActionKind: kind, Command: "echo hi", FilePath: "x.go", ToolName: "t"})
		if err != nil || !v.Allowed() || !v.Automatic {
			t.Fatalf("full_access must auto-allow %s, got %+v err=%v", kind, v, err)
		}
	}
}

func TestHookHandlerClaudePreToolUse(t *testing.T) {
	mgr, _, _, _, _ := newTestHarness(t, nil, nil)
	srv := httptest.NewServer(mgr.HookHandler())
	defer srv.Close()

	ctx := context.Background()
	th, err := mgr.CreateThread(ctx, protocol.ThreadCreateParams{
		WorktreeID: "wt_1", Provider: "claude_code", Policy: PolicySupervised,
	})
	if err != nil {
		t.Fatalf("CreateThread: %v", err)
	}
	tok, err := mgr.HookToken(th.ID)
	if err != nil {
		t.Fatalf("HookToken: %v", err)
	}

	// 1. Invalid token must be rejected with 401.
	badResp, err := http.Post(srv.URL+"?threadId="+th.ID+"&token=wrong", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("bad hook POST: %v", err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for bad token, got %d", badResp.StatusCode)
	}

	// 2. Valid Claude Code PreToolUse Bash hook blocks until ResolvePermission!
	payload := `{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git push origin main","description":"push branch"}}`
	type hookResult struct {
		status int
		body   map[string]any
		err    error
	}
	resCh := make(chan hookResult, 1)
	go func() {
		resp, err := http.Post(srv.URL+"?threadId="+th.ID+"&token="+tok, "application/json", strings.NewReader(payload))
		if err != nil {
			resCh <- hookResult{err: err}
			return
		}
		defer resp.Body.Close()
		var body map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&body)
		resCh <- hookResult{status: resp.StatusCode, body: body}
	}()

	// Wait for the pending permission created by the hook.
	var perm protocol.PermissionRequest
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		perms, _ := mgr.ListPermissions(ctx, th.ID, "pending")
		if len(perms) == 1 {
			perm = perms[0]
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if perm.ID == "" {
		t.Fatalf("hook request did not create a pending permission")
	}
	if perm.ActionKind != ActionGitPush || perm.Command != "git push origin main" {
		t.Fatalf("unexpected hook permission classification: %+v", perm)
	}

	// Deny with reason and verify Claude hook JSON response.
	if _, err := mgr.ResolvePermission(ctx, perm.ID, DecisionDeny, "do not push yet"); err != nil {
		t.Fatalf("ResolvePermission: %v", err)
	}
	hr := <-resCh
	if hr.err != nil || hr.status != http.StatusOK {
		t.Fatalf("hook POST failed: status=%d err=%v", hr.status, hr.err)
	}
	hso, _ := hr.body["hookSpecificOutput"].(map[string]any)
	if hso["permissionDecision"] != "deny" || hso["permissionDecisionReason"] != "do not push yet" {
		t.Fatalf("unexpected Claude hook response: %+v", hr.body)
	}
}

// ============================================================================
// 3. CLI PTY Adapter (/bin/sh), Prompt Approval & ViewMode Switch Test
// ============================================================================

func TestCLIPTYAdapterAndViewModeSwitch(t *testing.T) {
	shProvider := ProviderConfig{
		Name:           "claude_code",
		DisplayName:    "Shell Test CLI",
		Protocol:       ProtocolCLI,
		Command:        "/bin/sh",
		Args:           []string{},
		Env:            map[string]string{"PS1": "$ "},
		MCPInjection:   MCPInjectNone,
		PermissionHook: HookNone,
		PolicyArgs:     map[string][]string{},
		BracketedPaste: false,
		SubmitInput:    "\r",
		InterruptInput: "\x03",
		ApproveInput:   "y\r",
		DenyInput:      "n\r",
		IdleQuiet:      200 * time.Millisecond,
		IdlePatterns:   []string{`\$\s*$`},
		BusyPatterns:   []string{},
	}

	mgr, _, _, ptyMgr, _ := newTestHarness(t, map[string]ProviderConfig{"claude_code": shProvider}, nil)
	ctx := context.Background()

	th, err := mgr.CreateThread(ctx, protocol.ThreadCreateParams{
		WorktreeID: "wt_1",
		Title:      "CLI PTY Test",
		Provider:   "claude_code",
		Policy:     PolicySupervised,
	})
	if err != nil {
		t.Fatalf("CreateThread: %v", err)
	}

	// Turn 1: run echo inside real /bin/sh PTY.
	res, err := mgr.SendPrompt(ctx, protocol.ThreadPromptParams{
		ThreadID: th.ID,
		Text:     "echo PRISM_ROVER_HELLO",
	})
	if err != nil || !res.Accepted {
		t.Fatalf("SendPrompt 1: res=%+v err=%v", res, err)
	}
	waitCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	if err := mgr.WaitForTurn(waitCtx, th.ID); err != nil {
		t.Fatalf("WaitForTurn 1: %v", err)
	}

	detail1, err := mgr.GetThread(ctx, th.ID)
	if err != nil {
		t.Fatalf("GetThread 1: %v", err)
	}
	initialPTY := detail1.Thread.PTYSessionID
	if initialPTY == "" {
		t.Fatalf("expected non-empty ptySessionId for CLI thread")
	}
	sessBefore, err := ptyMgr.Get(initialPTY)
	if err != nil {
		t.Fatalf("ptyMgr.Get: %v", err)
	}
	pidBefore := sessBefore.Metadata().PID

	foundEcho := false
	for _, ev := range detail1.Events {
		if ev.Kind == "assistant_message" && strings.Contains(string(ev.Payload), "PRISM_ROVER_HELLO") {
			foundEcho = true
		}
	}
	if !foundEcho {
		t.Fatalf("expected assistant_message containing PRISM_ROVER_HELLO; events=%+v", detail1.Events)
	}

	// Switch Chat UI -> Raw CLI -> Chat UI -> Raw CLI: MUST keep exact same ptySessionId & PID alive!
	for _, vm := range []string{"raw_cli", "chat", "raw_cli"} {
		vmRes, err := mgr.SetViewMode(ctx, th.ID, vm)
		if err != nil {
			t.Fatalf("SetViewMode(%s): %v", vm, err)
		}
		if vmRes.PTYSessionID != initialPTY {
			t.Fatalf("viewMode %s changed ptySessionId: want %q got %q", vm, initialPTY, vmRes.PTYSessionID)
		}
	}
	sessAfter, err := ptyMgr.Get(initialPTY)
	if err != nil {
		t.Fatalf("ptyMgr.Get after switch: %v", err)
	}
	if sessAfter.Metadata().Status != "running" || sessAfter.Metadata().PID != pidBefore {
		t.Fatalf("underlying PTY restarted or exited: before pid=%d after=%+v", pidBefore, sessAfter.Metadata())
	}

	// Turn 2: interactive approval prompt detection ("[y/N]") -> remote ResolvePermission -> sends "y\r"!
	_, err = mgr.SendPrompt(ctx, protocol.ThreadPromptParams{
		ThreadID: th.ID,
		Text:     `printf 'Proceed with migration? [y/N] '; read ans; echo "MIGRATED=$ans"`,
	})
	if err != nil {
		t.Fatalf("SendPrompt 2: %v", err)
	}

	// Wait for the state machine to detect the [y/N] prompt and raise a pending permission.
	var perm protocol.PermissionRequest
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		perms, _ := mgr.ListPermissions(ctx, th.ID, "pending")
		if len(perms) > 0 {
			perm = perms[0]
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if perm.ID == "" {
		t.Fatalf("PTY output state machine did not detect interactive [y/N] approval prompt")
	}

	// Approve remotely -> CLI adapter writes "y\r" to PTY!
	if _, err := mgr.ResolvePermission(ctx, perm.ID, DecisionAllowOnce, "approve migration"); err != nil {
		t.Fatalf("ResolvePermission PTY prompt: %v", err)
	}

	waitCtx2, cancel2 := context.WithTimeout(ctx, 8*time.Second)
	defer cancel2()
	if err := mgr.WaitForTurn(waitCtx2, th.ID); err != nil {
		t.Fatalf("WaitForTurn 2: %v", err)
	}

	detail2, err := mgr.GetThread(ctx, th.ID)
	if err != nil {
		t.Fatalf("GetThread 2: %v", err)
	}
	foundApproved := false
	for _, ev := range detail2.Events {
		if ev.Kind == "assistant_message" && strings.Contains(string(ev.Payload), "MIGRATED=y") {
			foundApproved = true
		}
	}
	if !foundApproved {
		t.Fatalf("expected assistant_message with MIGRATED=y after remote approval; events=%+v", detail2.Events)
	}
}

func TestMCPInjectionAllProviders(t *testing.T) {
	servers := map[string]protocol.MCPServerConfig{
		"github": {Command: "npx", Args: []string{"-y", "@mcp/github"}, Env: map[string]string{"TOKEN": "secret"}},
		"docs":   {URL: "https://mcp.example.com/sse"},
	}

	for _, mode := range []string{MCPInjectClaude, MCPInjectCodex, MCPInjectOpenCode, MCPInjectGemini, MCPInjectCursor} {
		rtDir := t.TempDir()
		cwd := t.TempDir()
		launch, err := injectMCP(mode, servers, rtDir, cwd)
		if err != nil {
			t.Fatalf("injectMCP(%s): %v", mode, err)
		}
		switch mode {
		case MCPInjectClaude:
			if len(launch.Args) != 2 || launch.Args[0] != "--mcp-config" {
				t.Fatalf("claude MCP args: %v", launch.Args)
			}
			raw, err := os.ReadFile(launch.Args[1])
			if err != nil || !strings.Contains(string(raw), `"github"`) {
				t.Fatalf("claude MCP file invalid: err=%v body=%s", err, raw)
			}
		case MCPInjectCodex:
			joined := strings.Join(launch.Args, " ")
			if !strings.Contains(joined, "mcp_servers.github.command=") || !strings.Contains(joined, "mcp_servers.docs.url=") {
				t.Fatalf("codex MCP args missing overrides: %s", joined)
			}
		case MCPInjectOpenCode:
			if launch.Env["OPENCODE_CONFIG"] == "" {
				t.Fatalf("opencode missing OPENCODE_CONFIG")
			}
		case MCPInjectGemini:
			if launch.Env["GEMINI_CLI_SYSTEM_SETTINGS_PATH"] == "" {
				t.Fatalf("gemini missing GEMINI_CLI_SYSTEM_SETTINGS_PATH")
			}
		case MCPInjectCursor:
			p := filepath.Join(cwd, ".cursor", "mcp.json")
			if _, err := os.Stat(p); err != nil {
				t.Fatalf("cursor missing %s: %v", p, err)
			}
		}
	}
}

// ============================================================================
// 4. Handoff, SendInlineComment, Post-Turn Checkpoint & Cancel Test
// ============================================================================

func TestHandoffInlineCommentAndCheckpoints(t *testing.T) {
	cp := newFakeCheckpoints()
	mgr, _, _, _, _ := newTestHarness(t, map[string]ProviderConfig{
		"acp":   acpHelperProvider(t, "acp", "echo"),
		"codex": acpHelperProvider(t, "codex", "echo"),
	}, cp)
	ctx := context.Background()

	th, err := mgr.CreateThread(ctx, protocol.ThreadCreateParams{
		WorktreeID: "wt_1",
		Title:      "Handoff & Inline Review",
		Provider:   "acp",
		Model:      "claude-sonnet-4",
		Policy:     PolicySupervised,
	})
	if err != nil {
		t.Fatalf("CreateThread: %v", err)
	}

	// Turn 1: regular prompt -> creates checkpoint 1.
	if _, err := mgr.SendPrompt(ctx, protocol.ThreadPromptParams{
		ThreadID: th.ID,
		Text:     "Implement retry backoff",
	}); err != nil {
		t.Fatalf("SendPrompt 1: %v", err)
	}
	if err := mgr.WaitForTurn(ctx, th.ID); err != nil {
		t.Fatalf("WaitForTurn 1: %v", err)
	}
	select {
	case got := <-cp.ch:
		if got.Turn != 1 {
			t.Fatalf("expected checkpoint turn 1, got %d", got.Turn)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for checkpoint 1")
	}

	// Turn 2: SendInlineComments (batch) -> creates diff_comment attachments + prompt turn + checkpoint 2!
	icRes, err := mgr.SendInlineComments(ctx, protocol.ReviewSendInlineCommentsParams{
		ThreadID:   th.ID,
		WorktreeID: "wt_1",
		Comments: []protocol.InlineDiffCommentInput{
			{
				FilePath:    "internal/agent/policy.go",
				Side:        "new",
				LineStart:   42,
				LineEnd:     45,
				CodeSnippet: "if !IsGated(policy, ask.ActionKind) {\n    return Verdict{Decision: DecisionAllowOnce}\n}",
				Comment:     "Add unit test coverage for git_push under auto_edit",
			},
		},
	})
	if err != nil {
		t.Fatalf("SendInlineComments: %v", err)
	}
	if icRes.Turn != 2 || len(icRes.InlineComments) != 1 || icRes.InlineComments[0].FilePath != "internal/agent/policy.go" {
		t.Fatalf("unexpected SendInlineComments result: %+v", icRes)
	}
	if err := mgr.WaitForTurn(ctx, th.ID); err != nil {
		t.Fatalf("WaitForTurn 2: %v", err)
	}
	select {
	case got := <-cp.ch:
		if got.Turn != 2 {
			t.Fatalf("expected checkpoint turn 2, got %d", got.Turn)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for checkpoint 2")
	}

	// Verify user_message for turn 2 carried the diff_comment attachment.
	d2, err := mgr.GetThread(ctx, th.ID)
	if err != nil {
		t.Fatalf("GetThread after inline comment: %v", err)
	}
	foundDiffAtt := false
	for _, ev := range d2.Events {
		if ev.Kind == "user_message" && ev.Turn == 2 {
			var body struct {
				Attachments []protocol.ContextAttachment `json:"attachments"`
			}
			_ = json.Unmarshal(ev.Payload, &body)
			if len(body.Attachments) == 1 && body.Attachments[0].Type == "diff_comment" &&
				body.Attachments[0].Path == "internal/agent/policy.go" && body.Attachments[0].LineStart == 42 {
				foundDiffAtt = true
			}
		}
	}
	if !foundDiffAtt {
		t.Fatalf("expected diff_comment attachment on turn 2 user_message")
	}

	// Handoff from acp -> codex on the exact same Worktree!
	hoRes, err := mgr.Handoff(ctx, protocol.ThreadHandoffParams{
		ThreadID:     th.ID,
		ToProvider:   "codex",
		ToModel:      "gpt-5-codex",
		Instructions: "Focus on race safety and edge cases.",
	})
	if err != nil {
		t.Fatalf("Handoff: %v", err)
	}
	if hoRes.Thread.Provider != "codex" || hoRes.Thread.Model != "gpt-5-codex" || hoRes.Thread.WorktreeID != "wt_1" {
		t.Fatalf("unexpected handoff thread: %+v", hoRes.Thread)
	}
	if !strings.Contains(hoRes.HandoffSummary, "wt/fix-tests") ||
		!strings.Contains(hoRes.HandoffSummary, "2 files modified") ||
		!strings.Contains(hoRes.HandoffSummary, "Focus on race safety") {
		t.Fatalf("handoffSummary missing expected context:\n%s", hoRes.HandoffSummary)
	}

	// Turn 3 on the new provider must receive the [Handoff Context] automatically!
	if _, err := mgr.SendPrompt(ctx, protocol.ThreadPromptParams{
		ThreadID: th.ID,
		Text:     "Continue from handoff",
	}); err != nil {
		t.Fatalf("SendPrompt 3 after handoff: %v", err)
	}
	if err := mgr.WaitForTurn(ctx, th.ID); err != nil {
		t.Fatalf("WaitForTurn 3: %v", err)
	}
	select {
	case got := <-cp.ch:
		if got.Turn != 3 {
			t.Fatalf("expected checkpoint turn 3, got %d", got.Turn)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for checkpoint 3")
	}

	d3, err := mgr.GetThread(ctx, th.ID)
	if err != nil {
		t.Fatalf("GetThread final: %v", err)
	}
	sawHandoffEv := false
	sawHandoffInjected := false
	for _, ev := range d3.Events {
		if ev.Kind == "handoff" {
			sawHandoffEv = true
		}
		if ev.Kind == "assistant_message" && ev.Turn == 3 && strings.Contains(string(ev.Payload), "[Handoff Context]") {
			sawHandoffInjected = true
		}
	}
	if !sawHandoffEv {
		t.Fatalf("expected handoff ThreadEvent recorded")
	}
	if !sawHandoffInjected {
		t.Fatalf("expected new provider to receive [Handoff Context] in turn 3")
	}
	if len(d3.Checkpoints) != 3 {
		t.Fatalf("expected 3 checkpoints persisted, got %d", len(d3.Checkpoints))
	}
}

func TestCancelBlockedThread(t *testing.T) {
	mgr, _, _, _, _ := newTestHarness(t, map[string]ProviderConfig{
		"acp": acpHelperProvider(t, "acp", "block_cancel"),
	}, nil)
	ctx := context.Background()

	th, err := mgr.CreateThread(ctx, protocol.ThreadCreateParams{
		WorktreeID: "wt_1", Provider: "acp", Policy: PolicySupervised,
	})
	if err != nil {
		t.Fatalf("CreateThread: %v", err)
	}
	if _, err := mgr.SendPrompt(ctx, protocol.ThreadPromptParams{
		ThreadID: th.ID, Text: "push to main",
	}); err != nil {
		t.Fatalf("SendPrompt: %v", err)
	}

	// Wait until permission request blocks the thread.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		perms, _ := mgr.ListPermissions(ctx, th.ID, "pending")
		if len(perms) > 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}

	cancelled, err := mgr.CancelThread(ctx, th.ID)
	if err != nil || !cancelled {
		t.Fatalf("CancelThread: cancelled=%v err=%v", cancelled, err)
	}

	waitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := mgr.WaitForTurn(waitCtx, th.ID); err != nil {
		t.Fatalf("WaitForTurn after cancel: %v", err)
	}

	detail, err := mgr.GetThread(ctx, th.ID)
	if err != nil {
		t.Fatalf("GetThread: %v", err)
	}
	if detail.Thread.Status != "idle" {
		t.Fatalf("expected idle after cancel, got %q", detail.Thread.Status)
	}
	if len(detail.PendingPermissions) != 0 {
		t.Fatalf("expected 0 pending permissions after cancel, got %d", len(detail.PendingPermissions))
	}

	// Verify ToRPCError maps sentinel errors cleanly.
	if rpcErr := ToRPCError(ErrThreadNotFound); rpcErr.Code != protocol.ErrCodeNotFound {
		t.Fatalf("unexpected RPC error code for ErrThreadNotFound: %+v", rpcErr)
	}
	if rpcErr := ToRPCError(ErrTurnInProgress); rpcErr.Code != protocol.ErrCodeConflict {
		t.Fatalf("unexpected RPC error code for ErrTurnInProgress: %+v", rpcErr)
	}
	if rpcErr := ToRPCError(errors.New("boom")); rpcErr.Code != protocol.ErrCodeAgentError {
		t.Fatalf("unexpected RPC error code for generic error: %+v", rpcErr)
	}
}
