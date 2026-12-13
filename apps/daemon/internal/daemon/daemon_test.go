package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/config"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/transport"
)

func TestDaemonLifecycleAndLiveWS(t *testing.T) {
	cfgDir := t.TempDir()
	dataDir := t.TempDir()

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	app, err := Start(ctx, Options{
		ConfigDir:  cfgDir,
		DataDir:    dataDir,
		ListenAddr: "127.0.0.1:0",
	})
	if err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() {
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer shutCancel()
		_ = app.Shutdown(shutCtx)
	}()

	info := app.Info()
	if info.NodeID == "" || info.NodeName == "" {
		t.Fatalf("expected populated NodeID and NodeName, got %+v", info)
	}
	if info.PID != os.Getpid() {
		t.Fatalf("expected PID=%d, got %d", os.Getpid(), info.PID)
	}
	if strings.HasSuffix(info.ListenAddr, ":0") || info.ListenAddr == "" {
		t.Fatalf("expected real bound port in ListenAddr, got %q", info.ListenAddr)
	}
	if !strings.HasPrefix(info.LocalHTTPURL, "http://127.0.0.1:") {
		t.Fatalf("unexpected LocalHTTPURL: %q", info.LocalHTTPURL)
	}
	if !strings.HasPrefix(info.LocalWSURL, "ws://127.0.0.1:") || !strings.HasSuffix(info.LocalWSURL, "/ws") {
		t.Fatalf("unexpected LocalWSURL: %q", info.LocalWSURL)
	}
	if info.AuthToken == "" || info.AuthDisabled {
		t.Fatalf("expected auth enabled with non-empty token, got %+v", info)
	}
	if info.StartedAt == "" {
		t.Fatalf("expected StartedAt timestamp")
	}

	// Verify daemon.json file permissions and ReadRuntimeInfo round-trip.
	runtimePath := filepath.Join(dataDir, config.RuntimeInfoFile)
	stat, err := os.Stat(runtimePath)
	if err != nil {
		t.Fatalf("stat daemon.json: %v", err)
	}
	if runtime.GOOS != "windows" && stat.Mode().Perm() != 0o600 {
		t.Fatalf("expected daemon.json mode 0600, got %o", stat.Mode().Perm())
	}

	diskInfo, err := ReadRuntimeInfo(dataDir)
	if err != nil {
		t.Fatalf("ReadRuntimeInfo failed: %v", err)
	}
	if *diskInfo != info {
		t.Fatalf("ReadRuntimeInfo mismatch:\ngot:  %+v\nwant: %+v", *diskInfo, info)
	}

	// Verify PairingURL points to local URL with ?token=...
	pairURL := app.PairingURL()
	parsedPair, err := url.Parse(pairURL)
	if err != nil {
		t.Fatalf("parse PairingURL %q: %v", pairURL, err)
	}
	if parsedPair.Scheme+"://"+parsedPair.Host != info.LocalHTTPURL {
		t.Fatalf("unexpected PairingURL base %q, want %q", pairURL, info.LocalHTTPURL)
	}
	if got := parsedPair.Query().Get("token"); got != info.AuthToken {
		t.Fatalf("PairingURL token=%q, want %q", got, info.AuthToken)
	}

	// Verify /healthz responds 200 OK.
	healthResp, err := http.Get(info.LocalHTTPURL + "/healthz")
	if err != nil {
		t.Fatalf("GET /healthz: %v", err)
	}
	_ = healthResp.Body.Close()
	if healthResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from /healthz, got %d", healthResp.StatusCode)
	}

	// Verify unauthorized WS dial is rejected.
	if _, err := transport.Dial(ctx, info.LocalWSURL, transport.DialOptions{Token: "invalid"}); err == nil {
		t.Fatalf("expected unauthorized WS dial to fail")
	}

	// Verify authorized WS dial and live node.info RPC.
	cli, err := transport.Dial(ctx, info.LocalWSURL, transport.DialOptions{Token: info.AuthToken})
	if err != nil {
		t.Fatalf("authorized WS dial failed: %v", err)
	}

	var nodeInfo protocol.NodeInfo
	if err := cli.Call(ctx, protocol.MethodNodeInfo, nil, &nodeInfo); err != nil {
		t.Fatalf("node.info RPC failed: %v", err)
	}
	if nodeInfo.ID != info.NodeID || nodeInfo.ListenAddr != info.ListenAddr {
		t.Fatalf("unexpected node.info result: %+v (runtime=%+v)", nodeInfo, info)
	}

	// Exercise PTY lifecycle through daemon callbacks (SQLite persistence + pty.exit durable event).
	shell := "/bin/sh"
	if runtime.GOOS == "windows" {
		shell = "cmd.exe"
	}
	var created protocol.PTYCreateResult
	if err := cli.Call(ctx, protocol.MethodPTYCreate, protocol.PTYCreateParams{
		Title: "daemon-smoke",
		Shell: shell,
		Cols:  80,
		Rows:  24,
	}, &created); err != nil {
		t.Fatalf("pty.create RPC failed: %v", err)
	}
	if err := cli.Call(ctx, protocol.MethodPTYKill, protocol.PTYKillParams{
		SessionID: created.Session.ID,
		Signal:    "SIGKILL",
	}, nil); err != nil {
		t.Fatalf("pty.kill RPC failed: %v", err)
	}

	exitDeadline := time.After(5 * time.Second)
	gotExit := false
	for !gotExit {
		select {
		case notif, ok := <-cli.Notifications():
			if !ok {
				t.Fatalf("notifications channel closed before pty.exit")
			}
			if notif.Method == protocol.EventPTYExit {
				raw, _ := notif.Params.(json.RawMessage)
				var ev protocol.PTYExitNotification
				if json.Unmarshal(raw, &ev) == nil && ev.SessionID == created.Session.ID {
					if notif.EventID <= 0 {
						t.Fatalf("expected durable pty.exit eventId > 0, got %d", notif.EventID)
					}
					gotExit = true
				}
			}
		case <-exitDeadline:
			t.Fatalf("timed out waiting for durable pty.exit notification")
		}
	}

	_ = cli.Close()

	// Clean Shutdown must remove daemon.json and unblock Wait with nil.
	shutCtx, shutCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer shutCancel()
	if err := app.Shutdown(shutCtx); err != nil {
		t.Fatalf("Shutdown failed: %v", err)
	}
	if err := app.Wait(); err != nil {
		t.Fatalf("Wait returned unexpected error: %v", err)
	}
	if _, err := ReadRuntimeInfo(dataDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected daemon.json to be removed on shutdown, got err=%v", err)
	}

	// Repeated Shutdown must be idempotent.
	if err := app.Shutdown(shutCtx); err != nil {
		t.Fatalf("second Shutdown failed: %v", err)
	}
}

func TestPairingURLPreferenceAndAuthDisabled(t *testing.T) {
	a := &App{
		info: RuntimeInfo{
			LocalHTTPURL: "http://127.0.0.1:7420",
			TsnetURL:     "https://workstation.tail123.ts.net",
			AuthToken:    "tok123",
		},
	}
	if got := a.PairingURL(); got != "https://workstation.tail123.ts.net?token=tok123" {
		t.Fatalf("expected tsnet pairing URL, got %q", got)
	}

	a.info.AuthDisabled = true
	if got := a.PairingURL(); got != "https://workstation.tail123.ts.net" {
		t.Fatalf("expected tokenless pairing URL when AuthDisabled, got %q", got)
	}

	a.info.TsnetURL = ""
	a.info.AuthDisabled = false
	if got := a.PairingURL(); got != "http://127.0.0.1:7420?token=tok123" {
		t.Fatalf("expected local pairing URL fallback, got %q", got)
	}
}

func TestDaemonAuthDisabledMode(t *testing.T) {
	cfgDir := t.TempDir()
	dataDir := t.TempDir()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	app, err := Start(ctx, Options{
		ConfigDir:    cfgDir,
		DataDir:      dataDir,
		ListenAddr:   "127.0.0.1:0",
		AuthDisabled: true,
	})
	if err != nil {
		t.Fatalf("Start with AuthDisabled failed: %v", err)
	}
	defer func() {
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer shutCancel()
		_ = app.Shutdown(shutCtx)
	}()

	info := app.Info()
	if !info.AuthDisabled || info.AuthToken != "" {
		t.Fatalf("expected AuthDisabled=true and empty AuthToken, got %+v", info)
	}
	if strings.Contains(app.PairingURL(), "token=") {
		t.Fatalf("expected PairingURL without token when AuthDisabled, got %q", app.PairingURL())
	}

	cli, err := transport.Dial(ctx, info.LocalWSURL, transport.DialOptions{})
	if err != nil {
		t.Fatalf("expected tokenless WS dial to succeed when AuthDisabled: %v", err)
	}
	defer cli.Close()

	var nodeInfo protocol.NodeInfo
	if err := cli.Call(ctx, protocol.MethodNodeInfo, nil, &nodeInfo); err != nil {
		t.Fatalf("node.info failed: %v", err)
	}
	if nodeInfo.ID != info.NodeID {
		t.Fatalf("unexpected NodeInfo ID %q, want %q", nodeInfo.ID, info.NodeID)
	}
}
