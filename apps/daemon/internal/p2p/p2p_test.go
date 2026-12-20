package p2p

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net/http"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"

	"github.com/prism-rover/prover/apps/daemon/internal/auth"
	"github.com/prism-rover/prover/apps/daemon/internal/config"
	"github.com/prism-rover/prover/apps/daemon/internal/coord"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/pty"
	"github.com/prism-rover/prover/apps/daemon/internal/store"
	"github.com/prism-rover/prover/apps/daemon/internal/transport"
)

func TestDeviceIdentityPersistenceAndRotation(t *testing.T) {
	dir := t.TempDir()
	id1, err := LoadOrCreateIdentity(dir, "test-node")
	if err != nil {
		t.Fatalf("LoadOrCreateIdentity: %v", err)
	}
	fp1 := id1.Fingerprint()
	ed1 := id1.Ed25519PubkeyBase64()
	if !strings.HasPrefix(fp1, "sha-256 ") || len(fp1) < 60 {
		t.Fatalf("unexpected fingerprint: %q", fp1)
	}

	// Reload from disk: both Ed25519 and ECDSA P-256 fingerprint must stay identical.
	id2, err := LoadOrCreateIdentity(dir, "test-node")
	if err != nil {
		t.Fatalf("reload identity: %v", err)
	}
	if id2.Ed25519PubkeyBase64() != ed1 {
		t.Fatalf("Ed25519 pubkey changed across reload")
	}
	if !VerifyFingerprint(fp1, id2.Fingerprint()) {
		t.Fatalf("ECDSA P-256 fingerprint changed across reload: %q vs %q", fp1, id2.Fingerprint())
	}

	// Rotate cert: Ed25519 stays identical, ECDSA DTLS fingerprint updates and persists.
	if err := id2.RotateCert(); err != nil {
		t.Fatalf("RotateCert: %v", err)
	}
	fp2 := id2.Fingerprint()
	if VerifyFingerprint(fp1, fp2) {
		t.Fatalf("expected rotated certificate to have a new fingerprint")
	}
	id3, err := LoadOrCreateIdentity(dir, "test-node")
	if err != nil {
		t.Fatalf("reload after rotate: %v", err)
	}
	if !VerifyFingerprint(fp2, id3.Fingerprint()) || id3.Ed25519PubkeyBase64() != ed1 {
		t.Fatalf("rotated identity did not persist properly")
	}
}

func TestValidateICEServersFailClosedNoTURN(t *testing.T) {
	if err := ValidateICEServers([]webrtc.ICEServer{{URLs: []string{"stun:stun.example.com:3478"}}}); err != nil {
		t.Fatalf("expected STUN server to pass, got %v", err)
	}
	for _, bad := range []string{"turn:relay.example.com:3478", "turns:relay.example.com:5349"} {
		err := ValidateICEServers([]webrtc.ICEServer{{URLs: []string{bad}}})
		if !errors.Is(err, ErrTurnForbidden) {
			t.Fatalf("expected ErrTurnForbidden for %q, got %v", bad, err)
		}
	}
}

func TestEndToEndPureP2PControlAndPTYAndCoordSurvival(t *testing.T) {
	hostID, err := LoadOrCreateIdentity(t.TempDir(), "host-node")
	if err != nil {
		t.Fatal(err)
	}
	clientID, err := LoadOrCreateIdentity(t.TempDir(), "client-node")
	if err != nil {
		t.Fatal(err)
	}

	// Spin up real transport.Server + SQLite store + PTY manager for host.
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	bus := transport.NewEventBus(st)
	ptyMgr := pty.NewManager(64*1024, "", pty.Callbacks{})
	defer ptyMgr.CloseAll()

	cfg, err := config.Default()
	if err != nil {
		t.Fatal(err)
	}
	cfg.NodeID = "node_p2p_test"
	cfg.NodeName = "P2P-Test-Host"
	srv := transport.NewServer(transport.ServerConfig{
		Config: cfg,
		Store:  st,
		PTY:    ptyMgr,
		Bus:    bus,
	})
	srv.SetP2PInfo(true, hostID.Fingerprint(), []string{"wss://127.0.0.1:7420/ws"})

	// Create a live PTY session on host to test dc_pty_<sessionId> binary channel.
	// Use a deterministic shell independent of interactive login scripts.
	shell := "/bin/sh"
	if runtime.GOOS == "windows" {
		shell = "cmd.exe"
	}
	sess, err := ptyMgr.Create(pty.CreateOptions{
		Shell: shell,
		ID:    "pty_p2p_1",
		Title: "p2p-shell",
		Cols:  80,
		Rows:  24,
	})
	if err != nil {
		t.Fatalf("create pty: %v", err)
	}
	defer func() { _ = ptyMgr.Kill(sess.Metadata().ID, "SIGTERM") }()

	engine, err := NewHostEngine(hostID, srv, ptyMgr, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	engine.SetIncludeLoopback(true)
	defer engine.CloseAll()

	// 1. Mismatched DTLS fingerprint MUST be rejected immediately before handshake.
	badClient, err := NewPeerClient(clientID, nil, hostID.Fingerprint())
	if err != nil {
		t.Fatal(err)
	}
	defer badClient.Close()
	badOffer, err := badClient.CreateOffer()
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := engine.HandleOffer(context.Background(), "dev_bad", "sha-256 00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00", badOffer, nil); !errors.Is(err, ErrFingerprintMismatch) {
		t.Fatalf("expected ErrFingerprintMismatch on bad pin, got %v", err)
	}

	// 2. Full end-to-end signaling via live prover-coord + WebRTC P2P DataChannel + survival after coord stops!
	coordStore, err := coord.OpenStore(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer coordStore.Close()
	coordSrv := coord.NewServer(coord.Config{
		ListenAddr:     "127.0.0.1:0",
		STUNListenAddr: "127.0.0.1:0",
	}, coordStore, &testStaticAuth{userID: "usr_p2p"})
	if err := coordSrv.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	coordURL := "http://" + coordSrv.HTTPAddr()

	// Register host via CoordClient using a single-use pairing token.
	ptok, err := coordStore.CreatePairingToken(context.Background(), "usr_p2p", "host", 5*time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	cc, err := NewCoordClient(CoordClientConfig{
		CoordURL:     coordURL,
		DataDir:      t.TempDir(),
		Alias:        "host-box",
		PairingToken: ptok.Token,
		Identity:     hostID,
		HostEngine:   engine,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := cc.Start(context.Background()); err != nil {
		t.Fatalf("CoordClient.Start: %v", err)
	}
	// Verify blind push succeeds cleanly.
	if err := cc.SendBlindNotify(context.Background(), "approval_waiting"); err != nil {
		t.Fatalf("SendBlindNotify: %v", err)
	}

	// Build direct loopback WebRTC P2P pair with pinned DTLS fingerprints on both sides.
	peerClient, err := newPeerClient(clientID, nil, hostID.Fingerprint(), true)
	if err != nil {
		t.Fatal(err)
	}
	defer peerClient.Close()

	// Also open dc_pty_<id> binary DataChannel.
	ptyDC, err := peerClient.PC.CreateDataChannel(ChannelPTYPrefix+sess.Metadata().ID, nil)
	if err != nil {
		t.Fatal(err)
	}

	dcOpen := make(chan struct{})
	rpcRespCh := make(chan string, 4)
	peerClient.ControlDC.OnOpen(func() {
		close(dcOpen)
	})
	peerClient.ControlDC.OnMessage(func(msg webrtc.DataChannelMessage) {
		rpcRespCh <- string(msg.Data)
	})

	ptyOutCh := make(chan string, 16)
	ptyOpen := make(chan struct{})
	ptyDC.OnOpen(func() {
		close(ptyOpen)
	})
	ptyDC.OnMessage(func(msg webrtc.DataChannelMessage) {
		if len(msg.Data) > 8 {
			_ = binary.BigEndian.Uint64(msg.Data[:8])
			ptyOutCh <- string(msg.Data[8:])
		}
	})

	// Register ICE trickle handler BEFORE CreateOffer/SetLocalDescription so no candidate is missed.
	clientCands := make(chan webrtc.ICECandidateInit, 32)
	peerClient.PC.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c != nil {
			clientCands <- c.ToJSON()
		}
	})

	offer, err := peerClient.CreateOffer()
	if err != nil {
		t.Fatal(err)
	}

	hostCands := make(chan webrtc.ICECandidateInit, 32)
	answer, _, err := engine.HandleOffer(context.Background(), "dev_client", clientID.Fingerprint(), offer, func(cand webrtc.ICECandidateInit) {
		hostCands <- cand
	})
	if err != nil {
		t.Fatalf("HandleOffer: %v", err)
	}
	if err := peerClient.AcceptAnswer(answer); err != nil {
		t.Fatalf("AcceptAnswer: %v", err)
	}

	// Forward trickled ICE candidates in both directions now that remote descriptions are set.
	go func() {
		for cand := range clientCands {
			_ = engine.AddRemoteICECandidate("dev_client", cand)
		}
	}()
	go func() {
		for cand := range hostCands {
			_ = peerClient.PC.AddICECandidate(cand)
		}
	}()

	select {
	case <-dcOpen:
	case <-time.After(8 * time.Second):
		t.Fatal("timed out waiting for dc_control to open")
	}

	// Send JSON-RPC 2.0 `node.info` over pure-P2P dc_control!
	callNodeInfo := func(id int) protocol.NodeInfo {
		reqRaw, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      id,
			"method":  protocol.MethodNodeInfo,
		})
		if err := peerClient.ControlDC.SendText(string(reqRaw)); err != nil {
			t.Fatalf("SendText: %v", err)
		}
		select {
		case raw := <-rpcRespCh:
			var resp struct {
				ID     int               `json:"id"`
				Result protocol.NodeInfo `json:"result"`
			}
			if err := json.Unmarshal([]byte(raw), &resp); err != nil {
				t.Fatalf("unmarshal rpc resp %q: %v", raw, err)
			}
			return resp.Result
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for node.info response %d", id)
			return protocol.NodeInfo{}
		}
	}

	info1 := callNodeInfo(1)
	if info1.ID != "node_p2p_test" || !info1.Capabilities.P2P || !VerifyFingerprint(hostID.Fingerprint(), info1.DTLSFingerprint) {
		t.Fatalf("unexpected P2P node.info: %+v", info1)
	}

	// Test binary PTY roundtrip over dc_pty_<sessionId>!
	select {
	case <-ptyOpen:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for dc_pty to open")
	}
	if err := ptyDC.Send([]byte("echo P2P_PTY_OK\n")); err != nil {
		t.Fatalf("send to dc_pty: %v", err)
	}
	deadline := time.After(5 * time.Second)
	var acc strings.Builder
	for !strings.Contains(acc.String(), "P2P_PTY_OK") {
		select {
		case chunk := <-ptyOutCh:
			acc.WriteString(chunk)
		case <-deadline:
			t.Fatalf("timed out waiting for P2P_PTY_OK, got: %q", acc.String())
		}
	}

	// 3. Shut down prover-coord completely and verify P2P session survives independently!
	cc.Close()
	_ = coordSrv.Close(context.Background())

	info2 := callNodeInfo(2)
	if info2.ID != "node_p2p_test" {
		t.Fatalf("expected P2P channel to survive after prover-coord shutdown, got %+v", info2)
	}
}

type testStaticAuth struct {
	userID string
}

func (a *testStaticAuth) Name() string { return "test-static" }
func (a *testStaticAuth) AuthenticateRequest(_ context.Context, _ *http.Request) (*auth.Identity, error) {
	return &auth.Identity{UserID: a.userID, AllowLogin: true, AllowAdmin: true}, nil
}
func (a *testStaticAuth) AuthenticateToken(_ context.Context, _ string) (*auth.Identity, error) {
	return &auth.Identity{UserID: a.userID, AllowLogin: true, AllowAdmin: true}, nil
}
func (a *testStaticAuth) AuthorizeURL(s, c, r string) string { return "" }
func (a *testStaticAuth) ExchangeCode(_ context.Context, _, _, _ string) (*auth.TokenExchangeResult, error) {
	return nil, auth.ErrUnauthenticated
}
func (a *testStaticAuth) Start(context.Context) {}
