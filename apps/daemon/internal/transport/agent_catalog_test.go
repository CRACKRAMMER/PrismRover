package transport

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/prism-rover/prover/apps/daemon/internal/agent"
	"github.com/prism-rover/prover/apps/daemon/internal/config"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/store"
)

func TestCatalogAccess(t *testing.T) {
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	bus := NewEventBus(st)
	mgr, err := agent.NewManager(agent.Options{Store: st, Bus: bus})
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()
	server := NewServer(ServerConfig{Config: &config.Config{NodeID: "test"}, Store: st, Bus: bus, Agent: mgr})
	call := func(c *ClientConn, method string) *protocol.Response {
		req := []byte(`{"jsonrpc":"2.0","id":1,"method":"` + method + `","params":{"id":"test-agent","label":"Local agent","protocol":"cli","command":"missing-app","args":["owner-only"]}}`)
		return server.router.Dispatch(context.Background(), c, req)
	}
	host := &ClientConn{local: true}
	if resp := call(host, protocol.MethodAgentSaveProvider); resp.Error != nil {
		t.Fatal(resp.Error)
	}
	for _, role := range []string{"view", "control", "otherHost"} {
		c := &ClientConn{}
		if role != "otherHost" {
			c.role = func() string { return role }
		}
		for _, method := range []string{protocol.MethodAgentSaveProvider, protocol.MethodAgentDeleteProvider} {
			resp := call(c, method)
			if resp.Error == nil || resp.Error.Code != protocol.ErrCodePermissionDenied {
				t.Fatalf("%s %s: %+v", role, method, resp)
			}
		}
		resp := call(c, protocol.MethodAgentListProviders)
		out, _ := json.Marshal(resp.Result)
		if resp.Error != nil || strings.Contains(string(out), "owner-only") || strings.Contains(string(out), `"path":`) || !strings.Contains(string(out), `"canManage":false`) || !strings.Contains(string(out), "test-agent") {
			t.Fatalf("bad catalog for %s: %+v", role, resp.Error)
		}
	}
	if resp := call(host, protocol.MethodAgentDeleteProvider); resp.Error != nil {
		t.Fatal(resp.Error)
	}
}
