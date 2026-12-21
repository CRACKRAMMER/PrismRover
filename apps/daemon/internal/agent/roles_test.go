package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/prism-rover/prover/apps/daemon/internal/platform"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

func roleFixture(t *testing.T) (*Manager, protocol.Thread, string) {
	t.Helper()
	old := platform.Current
	t.Cleanup(func() { platform.Current = old })
	platform.Current.DefaultRole = "test.analyst"
	platform.Current.DefaultAgent = "api"
	platform.Current.Agents = []platform.Profile{
		{ID: "test.analyst", Name: "Analyst", LocalActions: true},
		{ID: "test.audit", Name: "Auditor", ReadOnly: true},
	}
	m, _, _, _, cwd := newTestHarness(t, nil, nil)
	th, err := m.CreateThread(context.Background(), protocol.ThreadCreateParams{WorktreeID: "wt_1", Provider: "test.analyst", Policy: PolicyTurbo})
	if err != nil || th.RoleID != "test.analyst" || th.Provider != "api" {
		t.Fatalf("legacy role was not migrated: %+v %v", th, err)
	}
	return m, th, cwd
}

func TestRoleSwitchAndPersistence(t *testing.T) {
	m, th, cwd := roleFixture(t)
	ctx := context.Background()
	ts, _ := m.state(th.ID)
	st, _ := newSandboxTools(cwd, &threadHost{mgr: m, ts: ts})
	if !st.available(localActionName) || st.available(toolRunShell) {
		t.Fatal("incorrect tool list")
	}
	change := protocol.ThreadHandoffParams{ThreadID: th.ID, ToProvider: "api", ToRoleID: "test.audit"}
	if err := m.EditDesk(ctx, DeskEdit{Action: "queue", ThreadID: th.ID, ID: "m1", Prompt: protocol.ThreadPromptParams{Text: "test"}}, true); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Handoff(ctx, change); err == nil {
		t.Fatal("changed role while messages queued")
	}
	if err := m.EditDesk(ctx, DeskEdit{Action: "withdraw", ThreadID: th.ID, ID: "m1"}, true); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Handoff(ctx, change); err != nil {
		t.Fatal(err)
	}
	data, err := m.opts.Store.ListThreads(ctx, "", "")
	if err != nil || len(data) != 1 || data[0].RoleID != "test.audit" || data[0].Policy != PolicyAuto || st.available(localActionName) {
		t.Fatalf("role switch failed: %+v %v", data, err)
	}
	if _, err := m.SetPolicy(ctx, th.ID, PolicyTurbo); err == nil {
		t.Fatal("auditor gained full access")
	}
	if _, err := m.SetViewMode(ctx, th.ID, "raw_cli"); err == nil {
		t.Fatal("auditor gained terminal")
	}
	for _, provider := range []string{"agy", "opencode"} {
		if _, err := m.CreateThread(ctx, protocol.ThreadCreateParams{Provider: provider, WorktreeID: th.WorktreeID, RoleID: "test.audit"}); err == nil {
			t.Fatal("unrestricted agent for auditor", provider)
		}
	}
}

func TestRoleBridgeTransportAndLifetime(t *testing.T) {
	m, th, dir := roleFixture(t)
	ts, _ := m.state(th.ID)
	host := &threadHost{mgr: m, ts: ts}
	spec := runtimeSpec{RoleID: th.RoleID, ThreadID: th.ID, Cwd: dir, RuntimeDir: t.TempDir(), ExtraEnv: map[string]string{}}
	cfg := BuiltinProviders()["claude_code"]
	ts.mu.Lock()
	ts.thread.Provider = cfg.Name
	ts.mu.Unlock()
	if err := attachRoleBridge(host, &spec, &cfg); err != nil {
		t.Fatal(err)
	}
	defer spec.bridge.close()
	env := spec.MCPServers["workbench"].Env
	for k, v := range env {
		t.Setenv(k, v)
	}
	post, err := http.Post(env[bridgeURL], "application/json", strings.NewReader("{}"))
	if err != nil {
		t.Fatal(err)
	}
	post.Body.Close()
	if post.StatusCode != 404 {
		t.Fatal("missing capability accepted")
	}
	send := func(method, params string) string {
		t.Helper()
		var buf bytes.Buffer
		req := "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"" + method + "\",\"params\":" + params + "}\n"
		if err := ServeRoleMCP(strings.NewReader(req), &buf); err != nil || !json.Valid(buf.Bytes()) {
			t.Fatalf("stdio %v", err)
		}
		if strings.Contains(buf.String(), env[bridgeKey]) {
			t.Fatal("leaked capability")
		}
		return buf.String()
	}
	if !strings.Contains(send("initialize", "{}"), "tools") || !strings.Contains(send("tools/list", "{}"), localActionName) {
		t.Fatal("incomplete handshake")
	}
	args := `{"name":"local_action","arguments":{"action":"read","path":"sample.txt"}}`
	if !strings.Contains(send("tools/call", args), "error") {
		t.Fatal("idle tool call permitted")
	}
	if err := os.WriteFile(filepath.Join(dir, "sample.txt"), []byte("synthetic-value"), 0600); err != nil {
		t.Fatal(err)
	}
	turn, cancel := context.WithCancel(context.Background())
	defer cancel()
	ts.mu.Lock()
	ts.turnCtx, ts.turnActive = turn, true
	ts.runtime = &roleClaude{spec: spec}
	ts.mu.Unlock()
	if !strings.Contains(send("tools/call", args), "synthetic-value") {
		t.Fatal("MCP did not execute the registered tool")
	}
	cancel()
	if !strings.Contains(send("tools/call", args), "error") {
		t.Fatal("expired turn permitted")
	}
	ts.mu.Lock()
	ts.turnActive = false
	ts.mu.Unlock()
}
