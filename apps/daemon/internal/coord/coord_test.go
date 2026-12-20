package coord

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/pion/stun/v3"

	"github.com/prism-rover/prover/apps/daemon/internal/auth"
)

type fakeAuthProvider struct {
	tokens map[string]*auth.Identity
}

func (f *fakeAuthProvider) Name() string { return "fake-citadel" }
func (f *fakeAuthProvider) AuthenticateRequest(ctx context.Context, r *http.Request) (*auth.Identity, error) {
	return f.AuthenticateToken(ctx, auth.ExtractBearer(r))
}
func (f *fakeAuthProvider) AuthenticateToken(_ context.Context, token string) (*auth.Identity, error) {
	if id, ok := f.tokens[token]; ok {
		return id, nil
	}
	return nil, auth.ErrUnauthenticated
}
func (f *fakeAuthProvider) AuthorizeURL(state, challenge, redirectURI string) string {
	return "https://auth.example.com/oauth/authorize?state=" + state + "&code_challenge=" + challenge
}
func (f *fakeAuthProvider) ExchangeCode(_ context.Context, code, verifier, _ string) (*auth.TokenExchangeResult, error) {
	if code == "good-code" && verifier != "" {
		return &auth.TokenExchangeResult{
			AccessToken: "tok_admin",
			TokenType:   "Bearer",
			ExpiresIn:   3600,
			Identity:    f.tokens["tok_admin"],
		}, nil
	}
	return nil, auth.ErrUnauthenticated
}
func (f *fakeAuthProvider) Start(context.Context) {}

func newTestDeviceKey(t *testing.T) (ed25519.PublicKey, ed25519.PrivateKey) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ed25519: %v", err)
	}
	return pub, priv
}

func TestStoreMinimalSchemaAndSingleUsePairingToken(t *testing.T) {
	store, err := OpenStore(":memory:")
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	defer store.Close()

	// Verify ONLY `devices` and `pairing_tokens` exist (zero business/project/log tables).
	rows, err := store.db.Query(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`)
	if err != nil {
		t.Fatalf("query sqlite_master: %v", err)
	}
	defer rows.Close()
	var tables []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			t.Fatal(err)
		}
		tables = append(tables, name)
	}
	if len(tables) != 2 || tables[0] != "devices" || tables[1] != "pairing_tokens" {
		t.Fatalf("expected strictly [devices pairing_tokens], got %v", tables)
	}

	ctx := context.Background()
	tok, err := store.CreatePairingToken(ctx, "usr_1", "host", 5*time.Minute)
	if err != nil {
		t.Fatalf("CreatePairingToken: %v", err)
	}
	if !strings.HasPrefix(tok.Token, "ptk_") {
		t.Fatalf("unexpected pairing token format: %q", tok.Token)
	}

	owner, role, err := store.ConsumePairingToken(ctx, tok.Token)
	if err != nil {
		t.Fatalf("ConsumePairingToken: %v", err)
	}
	if owner != "usr_1" || role != "host" {
		t.Fatalf("got owner=%q role=%q", owner, role)
	}

	// Second consumption must fail (single-use).
	if _, _, err := store.ConsumePairingToken(ctx, tok.Token); err == nil {
		t.Fatal("expected replay of single-use pairing token to fail")
	}
}

func TestSTUNBindingAndNoTURNDrop(t *testing.T) {
	stunSrv, err := StartSTUN("127.0.0.1:0")
	if err != nil {
		t.Fatalf("StartSTUN: %v", err)
	}
	defer stunSrv.Close()

	// 1. Valid STUN Binding request succeeds and returns loopback reflexive IP.
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	ip, port, _, err := ProbeSTUN(ctx, stunSrv.Addr())
	if err != nil {
		t.Fatalf("ProbeSTUN failed: %v", err)
	}
	if ip != "127.0.0.1" || port <= 0 {
		t.Fatalf("unexpected reflexive addr %s:%d", ip, port)
	}

	// 2. TURN Allocate request (Method 0x0003) MUST be dropped (Fail-Closed No-TURN).
	conn, err := net.Dial("udp", stunSrv.Addr())
	if err != nil {
		t.Fatalf("dial udp: %v", err)
	}
	defer conn.Close()
	turnAllocate := stun.NewType(stun.MethodAllocate, stun.ClassRequest)
	msg, err := stun.Build(stun.TransactionID, turnAllocate)
	if err != nil {
		t.Fatalf("build turn allocate: %v", err)
	}
	if _, err := conn.Write(msg.Raw); err != nil {
		t.Fatalf("write turn packet: %v", err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
	buf := make([]byte, 512)
	if n, err := conn.Read(buf); err == nil && n > 0 {
		t.Fatalf("expected TURN Allocate to be dropped, got %d bytes", n)
	}

	served, dropped := stunSrv.Stats()
	if served < 1 || dropped < 1 {
		t.Fatalf("expected served>=1 and dropped>=1, got served=%d dropped=%d", served, dropped)
	}
}

func TestCoordEndToEndSignalingBlindPushDualAdminAndUnixSocket(t *testing.T) {
	var webhookCalls atomic.Int32
	var lastWebhookBody string
	webhookSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		webhookCalls.Add(1)
		var buf bytes.Buffer
		_, _ = buf.ReadFrom(r.Body)
		lastWebhookBody = buf.String()
		w.WriteHeader(http.StatusOK)
	}))
	defer webhookSrv.Close()

	store, err := OpenStore(":memory:")
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	defer store.Close()

	authProv := &fakeAuthProvider{
		tokens: map[string]*auth.Identity{
			"tok_admin": {
				UserID:     "usr_alice",
				Email:      "alice@example.com",
				Name:       "Alice",
				GlobalRole: "super_admin",
				AppRole:    "admin",
				AllowLogin: true,
				AllowAdmin: true,
				TokenKind:  "pat",
			},
			"tok_bob": {
				UserID:     "usr_bob",
				Email:      "bob@example.com",
				Name:       "Bob",
				GlobalRole: "user",
				AppRole:    "member",
				AllowLogin: true,
				AllowAdmin: false,
				TokenKind:  "oauth",
			},
		},
	}

	// t.TempDir includes the entire test name, exceeding the Unix socket
	// path limit with the default macOS temp directory or a custom GOTMPDIR.
	sockDir, err := os.MkdirTemp("", "coord-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "coord.sock")
	var reloaded atomic.Bool
	srv := NewServer(Config{
		ListenAddr:     "127.0.0.1:0",
		STUNListenAddr: "127.0.0.1:0",
		UnixSocketPath: sockPath,
		SignalingURL:   "wss://coord.example.com/ws/signal",
		BlindPush: BlindPushConfig{
			WebhookURL: webhookSrv.URL,
		},
		OnReload: func() error {
			reloaded.Store(true)
			return nil
		},
	}, store, authProv)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := srv.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer srv.Close(context.Background())

	baseURL := "http://" + srv.HTTPAddr()
	wsBase := "ws://" + srv.HTTPAddr()

	// Verify root returns JSON (no public Admin HTML UI).
	resp, err := http.Get(baseURL + "/")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(resp.Header.Get("Content-Type"), "application/json") {
		t.Fatalf("expected application/json at /, got %s", resp.Header.Get("Content-Type"))
	}
	_ = resp.Body.Close()

	// 1. Create a pairing token as Alice and register Alice's host device.
	aliceHostPub, aliceHostPriv := newTestDeviceKey(t)
	aliceClientPub, aliceClientPriv := newTestDeviceKey(t)
	bobClientPub, bobClientPriv := newTestDeviceKey(t)

	tokReq, _ := http.NewRequest(http.MethodPost, baseURL+"/api/v1/tokens", strings.NewReader(`{"role":"host"}`))
	tokReq.Header.Set("Authorization", "Bearer tok_admin")
	tokResp, err := http.DefaultClient.Do(tokReq)
	if err != nil || tokResp.StatusCode != 200 {
		t.Fatalf("create token failed: %v status=%v", err, tokResp)
	}
	var ptok PairingToken
	_ = json.NewDecoder(tokResp.Body).Decode(&ptok)
	_ = tokResp.Body.Close()

	register := func(bearer string, body map[string]any) Device {
		raw, _ := json.Marshal(body)
		req, _ := http.NewRequest(http.MethodPost, baseURL+"/api/v1/devices/register", bytes.NewReader(raw))
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil || res.StatusCode != 200 {
			t.Fatalf("register device failed: err=%v status=%d", err, res.StatusCode)
		}
		defer res.Body.Close()
		var out struct {
			Device Device `json:"device"`
		}
		if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out.Device
	}

	aliceHost := register("", map[string]any{
		"pairingToken":        ptok.Token,
		"alias":               "alice-mac",
		"ed25519Pubkey":       EncodeEd25519Pubkey(aliceHostPub),
		"dtlsFingerprint":     "sha-256 AA:BB:CC:DD",
		"advertisedEndpoints": []string{"wss://100.64.0.1:7420"},
	})
	aliceClient := register("tok_admin", map[string]any{
		"alias":           "alice-android",
		"role":            "admin",
		"ed25519Pubkey":   EncodeEd25519Pubkey(aliceClientPub),
		"dtlsFingerprint": "sha-256 11:22:33:44",
	})
	bobClient := register("tok_bob", map[string]any{
		"alias":           "bob-phone",
		"role":            "client",
		"ed25519Pubkey":   EncodeEd25519Pubkey(bobClientPub),
		"dtlsFingerprint": "sha-256 99:88:77:66",
	})

	// 2. Rotate DTLS fingerprint via Ed25519 signature.
	rotBody := []byte(`{"dtlsFingerprint":"sha-256 EE:FF:00:11","dtlsExpiresAt":"2028-01-01T00:00:00Z"}`)
	rotReq, _ := http.NewRequest(http.MethodPost, baseURL+"/api/v1/devices/"+aliceHost.DeviceID+"/rotate-dtls", bytes.NewReader(rotBody))
	SignDeviceRequest(rotReq, aliceHost.DeviceID, aliceHostPriv, rotBody, time.Now())
	rotRes, err := http.DefaultClient.Do(rotReq)
	if err != nil || rotRes.StatusCode != 200 {
		t.Fatalf("rotate-dtls failed: err=%v status=%d", err, rotRes.StatusCode)
	}
	_ = rotRes.Body.Close()

	// 3. Blind push rejects extra business fields, accepts strict {device_id, event_type}.
	badBlind := []byte(`{"device_id":"` + aliceHost.DeviceID + `","event_type":"approval_waiting","command":"rm -rf"}`)
	badReq, _ := http.NewRequest(http.MethodPost, baseURL+"/api/v1/notify/blind", bytes.NewReader(badBlind))
	SignDeviceRequest(badReq, aliceHost.DeviceID, aliceHostPriv, badBlind, time.Now())
	badRes, err := http.DefaultClient.Do(badReq)
	if err != nil || badRes.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for blind push with business field, got %v", badRes.StatusCode)
	}
	_ = badRes.Body.Close()

	goodBlind := []byte(`{"device_id":"` + aliceHost.DeviceID + `","event_type":"approval_waiting"}`)
	goodReq, _ := http.NewRequest(http.MethodPost, baseURL+"/api/v1/notify/blind", bytes.NewReader(goodBlind))
	SignDeviceRequest(goodReq, aliceHost.DeviceID, aliceHostPriv, goodBlind, time.Now())
	goodRes, err := http.DefaultClient.Do(goodReq)
	if err != nil || goodRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for valid blind push, got %v", goodRes.StatusCode)
	}
	_ = goodRes.Body.Close()
	if webhookCalls.Load() != 1 || !strings.Contains(lastWebhookBody, "approval_waiting") || strings.Contains(lastWebhookBody, "rm -rf") {
		t.Fatalf("unexpected blind webhook delivery: calls=%d body=%s", webhookCalls.Load(), lastWebhookBody)
	}

	// 4. Dual-authenticated /api/v1/admin/status:
	// 4a. Without Ed25519 signature -> rejected.
	admNoSig, _ := http.NewRequest(http.MethodGet, baseURL+"/api/v1/admin/status", nil)
	admNoSig.Header.Set("Authorization", "Bearer tok_admin")
	if r, err := http.DefaultClient.Do(admNoSig); err != nil || r.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without device sig, got %v", r.StatusCode)
	}
	// 4b. Non-admin Bob even with valid Ed25519 signature -> 403 Forbidden.
	admBob, _ := http.NewRequest(http.MethodGet, baseURL+"/api/v1/admin/status", nil)
	admBob.Header.Set("Authorization", "Bearer tok_bob")
	SignDeviceRequest(admBob, bobClient.DeviceID, bobClientPriv, nil, time.Now())
	if r, err := http.DefaultClient.Do(admBob); err != nil || r.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for non-admin, got %v", r.StatusCode)
	}
	// 4c. Alice admin + valid Alice Ed25519 device signature -> 200 OK.
	admOK, _ := http.NewRequest(http.MethodGet, baseURL+"/api/v1/admin/status", nil)
	admOK.Header.Set("Authorization", "Bearer tok_admin")
	SignDeviceRequest(admOK, aliceClient.DeviceID, aliceClientPriv, nil, time.Now())
	rAdm, err := http.DefaultClient.Do(admOK)
	if err != nil || rAdm.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for dual-auth admin, got %v", rAdm.StatusCode)
	}
	var snap StatusSnapshot
	_ = json.NewDecoder(rAdm.Body).Decode(&snap)
	_ = rAdm.Body.Close()
	if snap.TurnEnabled || snap.TotalDevices != 3 {
		t.Fatalf("unexpected admin status: %+v", snap)
	}

	// 5. WebSocket /ws/signal relay + owner_sub isolation + instant revoke disconnect.
	dialWS := func(dev Device, priv ed25519.PrivateKey) *websocket.Conn {
		ts, sig := SignDeviceQuery(http.MethodGet, "/ws/signal", priv, time.Now())
		u := wsBase + "/ws/signal?device_id=" + url.QueryEscape(dev.DeviceID) + "&ts=" + url.QueryEscape(ts) + "&sig=" + url.QueryEscape(sig)
		c, _, err := websocket.Dial(ctx, u, nil)
		if err != nil {
			t.Fatalf("dial ws %s: %v", dev.Alias, err)
		}
		return c
	}

	hostWS := dialWS(aliceHost, aliceHostPriv)
	defer hostWS.Close(websocket.StatusNormalClosure, "")
	clientWS := dialWS(aliceClient, aliceClientPriv)
	defer clientWS.Close(websocket.StatusNormalClosure, "")
	bobWS := dialWS(bobClient, bobClientPriv)
	defer bobWS.Close(websocket.StatusNormalClosure, "")

	readEnv := func(c *websocket.Conn) SignalEnvelope {
		rctx, rcancel := context.WithTimeout(ctx, 2*time.Second)
		defer rcancel()
		_, raw, err := c.Read(rctx)
		if err != nil {
			t.Fatalf("ws read: %v", err)
		}
		var env SignalEnvelope
		if err := json.Unmarshal(raw, &env); err != nil {
			t.Fatalf("unmarshal env: %v", err)
		}
		return env
	}

	// Drain initial peers/peer_online frames on clientWS & hostWS.
	_ = readEnv(hostWS)   // peers (empty)
	_ = readEnv(hostWS)   // peer_online (aliceClient)
	_ = readEnv(clientWS) // peers ([aliceHost])
	_ = readEnv(bobWS)    // peers (empty)

	// Same-owner relay: aliceClient -> aliceHost offer carries authoritative rotated DTLS fingerprint.
	offerRaw, _ := json.Marshal(SignalEnvelope{
		Type:    "offer",
		To:      aliceHost.DeviceID,
		Payload: json.RawMessage(`{"sdp":"v=0"}`),
	})
	if err := clientWS.Write(ctx, websocket.MessageText, offerRaw); err != nil {
		t.Fatal(err)
	}
	gotOffer := readEnv(hostWS)
	if gotOffer.Type != "offer" || gotOffer.From != aliceClient.DeviceID || gotOffer.DTLSFingerprint != "sha-256 11:22:33:44" {
		t.Fatalf("unexpected relayed offer: %+v", gotOffer)
	}

	// Cross-owner isolation: bobClient trying to signal aliceHost gets forbidden_peer.
	bobOffer, _ := json.Marshal(SignalEnvelope{
		Type:    "offer",
		To:      aliceHost.DeviceID,
		Payload: json.RawMessage(`{"sdp":"malicious"}`),
	})
	if err := bobWS.Write(ctx, websocket.MessageText, bobOffer); err != nil {
		t.Fatal(err)
	}
	gotErr := readEnv(bobWS)
	if gotErr.Type != "error" || gotErr.Code != "forbidden_peer" {
		t.Fatalf("expected forbidden_peer for cross-owner relay, got %+v", gotErr)
	}

	// 6. Local Unix Domain Socket CLI admin: status, device.list, token.create, reload, device.revoke.
	stResp, err := SendUnixAdminCommand(sockPath, AdminCommand{Action: "status"})
	if err != nil || !stResp.OK {
		t.Fatalf("unix status failed: %v %+v", err, stResp)
	}
	rlResp, err := SendUnixAdminCommand(sockPath, AdminCommand{Action: "reload"})
	if err != nil || !rlResp.OK || !reloaded.Load() {
		t.Fatalf("unix reload failed: %v %+v", err, rlResp)
	}
	rvResp, err := SendUnixAdminCommand(sockPath, AdminCommand{Action: "device.revoke", DeviceID: bobClient.DeviceID})
	if err != nil || !rvResp.OK {
		t.Fatalf("unix revoke failed: %v %+v", err, rvResp)
	}
	// Verify Bob's live WS was dropped immediately.
	rctx, rcancel := context.WithTimeout(ctx, 2*time.Second)
	defer rcancel()
	if _, _, err := bobWS.Read(rctx); err == nil {
		t.Fatal("expected revoked bobWS to close immediately")
	}
}
