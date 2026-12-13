package transport

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/config"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/pty"
	"github.com/prism-rover/prover/apps/daemon/internal/store"
)

func newTestServer(t *testing.T) (*httptest.Server, *Server, *EventBus, *store.Store, *pty.Manager) {
	t.Helper()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open memory store: %v", err)
	}
	bus := NewEventBus(st)
	ptyMgr := pty.NewManager(64*1024, "", pty.Callbacks{
		OnCreate: func(sess protocol.PTYSession) {
			_ = st.SavePTYSession(context.Background(), sess)
		},
		OnExit: func(sess protocol.PTYSession, ev pty.ExitEvent) {
			_ = st.SavePTYSession(context.Background(), sess)
			_, _ = bus.PublishDurable(context.Background(), "pty:"+ev.SessionID, protocol.EventPTYExit, protocol.PTYExitNotification{
				SessionID: ev.SessionID,
				ExitCode:  ev.ExitCode,
				Signal:    ev.Signal,
				ExitedAt:  ev.ExitedAt,
			})
		},
	})

	cfg := &config.Config{
		NodeID:         "node_test",
		NodeName:       "test-station",
		ListenAddr:     "127.0.0.1:7420",
		AuthToken:      "secret-test-token",
		PTYBufferBytes: 64 * 1024,
	}

	srv := NewServer(ServerConfig{
		Config:  cfg,
		Store:   st,
		PTY:     ptyMgr,
		Bus:     bus,
		Version: "0.1.0-test",
		Commit:  "abc1234",
		Mode:    "local",
	})

	ts := httptest.NewServer(srv)
	t.Cleanup(func() {
		ts.Close()
		ptyMgr.CloseAll()
		_ = st.Close()
	})
	return ts, srv, bus, st, ptyMgr
}

func wsURLFor(ts *httptest.Server) string {
	return "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws"
}

func TestRootStatusAndHealthz(t *testing.T) {
	ts, _, _, _, _ := newTestServer(t)

	// Root returns lightweight JSON service status (no embedded Web/PWA)
	resp, err := http.Get(ts.URL + "/")
	if err != nil {
		t.Fatalf("GET /: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"service":"proverd"`) {
		t.Fatalf("expected proverd service JSON, got status=%d body=%q", resp.StatusCode, string(body))
	}

	// Unknown HTTP routes return 404
	resp2, err := http.Get(ts.URL + "/nodes/local/threads/123")
	if err != nil {
		t.Fatalf("GET unknown route: %v", err)
	}
	defer resp2.Body.Close()
	if resp2.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown route, got %d", resp2.StatusCode)
	}

	// /healthz returns JSON
	resp3, err := http.Get(ts.URL + "/healthz")
	if err != nil {
		t.Fatalf("GET /healthz: %v", err)
	}
	defer resp3.Body.Close()
	if resp3.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from /healthz, got %d", resp3.StatusCode)
	}
}

func TestWebSocketAuthNodeInfoAndLastEventIdReplay(t *testing.T) {
	ts, _, bus, _, _ := newTestServer(t)
	ctx := context.Background()

	// Unauthorized dial fails
	if _, err := Dial(ctx, wsURLFor(ts), DialOptions{Token: "wrong"}); err == nil {
		t.Fatalf("expected unauthorized dial to fail")
	}

	// Authorized dial succeeds
	cli, err := Dial(ctx, wsURLFor(ts), DialOptions{Token: "secret-test-token"})
	if err != nil {
		t.Fatalf("Dial failed: %v", err)
	}

	var info protocol.NodeInfo
	if err := cli.Call(ctx, protocol.MethodNodeInfo, nil, &info); err != nil {
		t.Fatalf("node.info RPC failed: %v", err)
	}
	if info.ID != "node_test" || info.ProtocolVersion != protocol.ProtocolVersion {
		t.Fatalf("unexpected NodeInfo: %+v", info)
	}

	// Unknown method returns JSON-RPC MethodNotFound (-32601)
	err = cli.Call(ctx, "does.not.exist", nil, nil)
	var rpcErr *protocol.RPCError
	if !errors.As(err, &rpcErr) || rpcErr.Code != protocol.ErrCodeMethodNotFound {
		t.Fatalf("expected MethodNotFound error, got %v", err)
	}

	// Publish event 1 while connected
	ev1, err := bus.PublishDurable(ctx, "node", protocol.EventNodeAlert, protocol.NodeAlert{
		ID:       "alert_1",
		NodeID:   "node_test",
		Severity: "warning",
		Title:    "Approval required",
		Message:  "Claude wants to run go test",
	})
	if err != nil {
		t.Fatalf("PublishDurable 1: %v", err)
	}

	select {
	case notif := <-cli.Notifications():
		if notif.EventID != ev1.EventID || notif.Method != protocol.EventNodeAlert {
			t.Fatalf("unexpected live notif: %+v", notif)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for live notification")
	}

	// Disconnect client, publish event 2 while offline
	_ = cli.Close()
	ev2, err := bus.PublishDurable(ctx, "node", protocol.EventNodeAlert, protocol.NodeAlert{
		ID:       "alert_2",
		NodeID:   "node_test",
		Severity: "info",
		Title:    "While offline",
		Message:  "Catch me up!",
	})
	if err != nil {
		t.Fatalf("PublishDurable 2: %v", err)
	}

	// Reconnect and call sync.hello with lastEventId = ev1.EventID
	cli2, err := Dial(ctx, wsURLFor(ts), DialOptions{Token: "secret-test-token"})
	if err != nil {
		t.Fatalf("Reconnect failed: %v", err)
	}
	defer cli2.Close()

	var hello protocol.SyncHelloResult
	if err := cli2.Call(ctx, protocol.MethodSyncHello, protocol.SyncHelloParams{
		ClientName:    "test-client",
		ClientVersion: "1.0.0",
		LastEventID:   ev1.EventID,
	}, &hello); err != nil {
		t.Fatalf("sync.hello failed: %v", err)
	}
	if hello.LatestEventID != ev2.EventID || len(hello.MissedEvents) != 1 || hello.MissedEvents[0].EventID != ev2.EventID {
		t.Fatalf("expected missed event %d, got %+v", ev2.EventID, hello)
	}
}

func TestWebSocketPTYLifecycleAndReconnectReplay(t *testing.T) {
	ts, _, _, _, _ := newTestServer(t)
	ctx := context.Background()

	cli1, err := Dial(ctx, wsURLFor(ts), DialOptions{Token: "secret-test-token"})
	if err != nil {
		t.Fatalf("Dial cli1: %v", err)
	}

	shell := "/bin/sh"
	if runtime.GOOS == "windows" {
		shell = "cmd.exe"
	}

	var created protocol.PTYCreateResult
	if err := cli1.Call(ctx, protocol.MethodPTYCreate, protocol.PTYCreateParams{
		Title: "ws-pty-test",
		Shell: shell,
		Cols:  100,
		Rows:  30,
	}, &created); err != nil {
		t.Fatalf("pty.create: %v", err)
	}
	sid := created.Session.ID

	var att1 protocol.PTYAttachResult
	if err := cli1.Call(ctx, protocol.MethodPTYAttach, protocol.PTYAttachParams{
		SessionID: sid,
	}, &att1); err != nil {
		t.Fatalf("pty.attach cli1: %v", err)
	}

	if err := cli1.Call(ctx, protocol.MethodPTYInput, protocol.PTYInputParams{
		SessionID: sid,
		Data:      "echo WS_PTY_HELLO_1\n",
	}, nil); err != nil {
		t.Fatalf("pty.input 1: %v", err)
	}

	var output strings.Builder
	if snap, err := base64.StdEncoding.DecodeString(att1.SnapshotBase64); err == nil {
		output.Write(snap)
	}
	deadline := time.After(5 * time.Second)
	for !strings.Contains(output.String(), "WS_PTY_HELLO_1") {
		select {
		case n := <-cli1.Notifications():
			if n.Method == protocol.EventPTYOutput {
				raw, _ := n.Params.(json.RawMessage)
				var po protocol.PTYOutputNotification
				if json.Unmarshal(raw, &po) == nil && po.SessionID == sid {
					b, _ := base64.StdEncoding.DecodeString(po.DataBase64)
					output.Write(b)
				}
			}
		case <-deadline:
			t.Fatalf("timed out waiting for WS_PTY_HELLO_1, got %q", output.String())
		}
	}

	// Resize over WS
	var resized protocol.PTYResizeResult
	if err := cli1.Call(ctx, protocol.MethodPTYResize, protocol.PTYResizeParams{
		SessionID: sid,
		Cols:      120,
		Rows:      40,
	}, &resized); err != nil {
		t.Fatalf("pty.resize: %v", err)
	}
	if resized.Cols != 120 || resized.Rows != 40 {
		t.Fatalf("unexpected resize result: %+v", resized)
	}

	// Disconnect client 1 completely
	_ = cli1.Close()

	// Reconnect with client 2 and re-attach — ring buffer must replay WS_PTY_HELLO_1!
	cli2, err := Dial(ctx, wsURLFor(ts), DialOptions{Token: "secret-test-token"})
	if err != nil {
		t.Fatalf("Dial cli2: %v", err)
	}
	defer cli2.Close()

	var att2 protocol.PTYAttachResult
	if err := cli2.Call(ctx, protocol.MethodPTYAttach, protocol.PTYAttachParams{
		SessionID: sid,
	}, &att2); err != nil {
		t.Fatalf("pty.attach cli2: %v", err)
	}
	snapBytes, err := base64.StdEncoding.DecodeString(att2.SnapshotBase64)
	if err != nil {
		t.Fatalf("decode snapshot: %v", err)
	}
	if !strings.Contains(string(snapBytes), "WS_PTY_HELLO_1") {
		t.Fatalf("expected reconnected client snapshot to contain WS_PTY_HELLO_1, got %q", string(snapBytes))
	}

	// Kill session and expect pty.exit notification
	if err := cli2.Call(ctx, protocol.MethodPTYKill, protocol.PTYKillParams{
		SessionID: sid,
		Signal:    "SIGKILL",
	}, nil); err != nil {
		t.Fatalf("pty.kill: %v", err)
	}

	exitDeadline := time.After(5 * time.Second)
	gotExit := false
	for !gotExit {
		select {
		case n := <-cli2.Notifications():
			if n.Method == protocol.EventPTYExit {
				raw, _ := n.Params.(json.RawMessage)
				var pe protocol.PTYExitNotification
				if json.Unmarshal(raw, &pe) == nil && pe.SessionID == sid {
					gotExit = true
				}
			}
		case <-exitDeadline:
			t.Fatalf("timed out waiting for pty.exit notification")
		}
	}
}
