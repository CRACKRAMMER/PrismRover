package p2p

import (
	"context"
	"github.com/prism-rover/prover/apps/daemon/internal/config"
	"github.com/prism-rover/prover/apps/daemon/internal/coord"
	"github.com/prism-rover/prover/apps/daemon/internal/pty"
	"github.com/prism-rover/prover/apps/daemon/internal/store"
	"github.com/prism-rover/prover/apps/daemon/internal/transport"
	"os"
	"os/exec"
	"testing"
	"time"
)

func TestNativeInterop(t *testing.T) {
	if os.Getenv("PRISM_TEST_NATIVE") != "1" {
		t.Skip("set PRISM_TEST_NATIVE=1 to build the Rust peer")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	cs, err := coord.OpenStore(":memory:")
	check(err)
	defer cs.Close()
	hub := coord.NewServer(coord.Config{ListenAddr: "127.0.0.1:0", DisableSTUN: true}, cs, &testStaticAuth{userID: "test"})
	check(hub.Start(ctx))
	defer hub.Close(ctx)
	url := "http://" + hub.HTTPAddr()
	token, err := cs.CreatePairingToken(ctx, "test", "host", 5*time.Minute)
	check(err)
	client, err := cs.CreatePairingToken(ctx, "test", "client", 5*time.Minute)
	check(err)
	id, err := LoadOrCreateIdentity(t.TempDir(), "host")
	check(err)
	st, err := store.Open(":memory:")
	check(err)
	defer st.Close()
	cfg, err := config.Default()
	check(err)
	cfg.NodeID = "interop"
	pm := pty.NewManager(65536, "", pty.Callbacks{})
	defer pm.CloseAll()
	srv := transport.NewServer(transport.ServerConfig{Config: cfg, Store: st, Bus: transport.NewEventBus(st), PTY: pm})
	engine, err := NewHostEngine(id, srv, pm, nil, nil)
	check(err)
	defer engine.CloseAll()
	engine.Authorize = func(fp string) (string, func() string) { return "test", func() string { return "view" } }
	cc, err := NewCoordClient(CoordClientConfig{CoordURL: url, DataDir: t.TempDir(), PairingToken: token.Token, Identity: id, HostEngine: engine, OnLog: t.Logf})
	check(err)
	check(cc.Start(ctx))
	defer cc.Close()
	cmd := exec.CommandContext(ctx, "cargo", "test", "--locked", "--lib", "native_interop", "--", "--ignored", "--nocapture")
	cmd.Dir = "../../../native/src-tauri"
	cmd.Env = append(os.Environ(), "RTC_URL="+url, "RTC_HOST="+cc.State().DeviceID, "RTC_PIN="+id.Fingerprint(), "RTC_DIR="+t.TempDir(), "RTC_TOKEN="+client.Token)
	out, err := cmd.CombinedOutput()
	t.Log(string(out))
	check(err)
}
