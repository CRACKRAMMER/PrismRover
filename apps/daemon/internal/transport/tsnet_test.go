package transport

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/prism-rover/prover/apps/daemon/internal/config"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/pty"
	"github.com/prism-rover/prover/apps/daemon/internal/store"
)

func TestWrapWithTailscaleWhoIsInjectsHeadersAndStripsSpoofing(t *testing.T) {
	t.Run("injects verified peer identity", func(t *testing.T) {
		var gotHeaderUser, gotHeaderNode string
		var gotCtxPeer TailscalePeerIdentity
		var gotCtxOK bool
		var loggedPeer TailscalePeerIdentity

		downstream := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotHeaderUser = r.Header.Get(HeaderTailscaleUser)
			gotHeaderNode = r.Header.Get(HeaderTailscaleNode)
			gotCtxPeer, gotCtxOK = TailscalePeerFromContext(r.Context())
			w.WriteHeader(http.StatusOK)
		})

		handler := WrapWithTailscaleWhoIs(
			downstream,
			func(_ context.Context, remoteAddr string) (TailscalePeerIdentity, error) {
				if remoteAddr != "100.64.0.10:54321" {
					t.Errorf("unexpected remoteAddr %q", remoteAddr)
				}
				return TailscalePeerIdentity{
					LoginName:   "alice@example.com",
					DisplayName: "Alice",
					NodeName:    "alice-laptop.tailnet.ts.net",
				}, nil
			},
			func(_ *http.Request, peer TailscalePeerIdentity) {
				loggedPeer = peer
			},
		)

		req := httptest.NewRequest(http.MethodGet, "/api/info", nil)
		req.RemoteAddr = "100.64.0.10:54321"
		req.Header.Set(HeaderTailscaleUser, "spoofed@evil.test")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if gotHeaderUser != "alice@example.com" {
			t.Fatalf("got %s=%q, want alice@example.com", HeaderTailscaleUser, gotHeaderUser)
		}
		if gotHeaderNode != "alice-laptop.tailnet.ts.net" {
			t.Fatalf("got %s=%q, want alice-laptop.tailnet.ts.net", HeaderTailscaleNode, gotHeaderNode)
		}
		if !gotCtxOK || gotCtxPeer.LoginName != "alice@example.com" {
			t.Fatalf("expected context peer, got ok=%v peer=%+v", gotCtxOK, gotCtxPeer)
		}
		if loggedPeer.LoginName != "alice@example.com" {
			t.Fatalf("expected onPeer callback with alice@example.com, got %+v", loggedPeer)
		}
	})

	t.Run("strips spoofed headers when lookup fails", func(t *testing.T) {
		var gotHeaderUser, gotHeaderNode string
		var gotCtxOK bool

		downstream := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotHeaderUser = r.Header.Get(HeaderTailscaleUser)
			gotHeaderNode = r.Header.Get(HeaderTailscaleNode)
			_, gotCtxOK = TailscalePeerFromContext(r.Context())
			w.WriteHeader(http.StatusOK)
		})

		handler := WrapWithTailscaleWhoIs(
			downstream,
			func(context.Context, string) (TailscalePeerIdentity, error) {
				return TailscalePeerIdentity{}, errors.New("peer not found")
			},
			nil,
		)

		req := httptest.NewRequest(http.MethodGet, "/api/info", nil)
		req.RemoteAddr = "100.64.0.99:4444"
		req.Header.Set(HeaderTailscaleUser, "spoofed@evil.test")
		req.Header.Set(HeaderTailscaleNode, "spoofed-node")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if gotHeaderUser != "" || gotHeaderNode != "" || gotCtxOK {
			t.Fatalf("spoofed headers leaked: user=%q node=%q ctxOK=%v", gotHeaderUser, gotHeaderNode, gotCtxOK)
		}
	})
}

func TestTailscaleWhoIsPreservesTokenAuth(t *testing.T) {
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	bus := NewEventBus(st)
	ptyMgr := pty.NewManager(64*1024, "", pty.Callbacks{})
	defer ptyMgr.CloseAll()

	srv := NewServer(ServerConfig{
		Config: &config.Config{
			NodeID:         "node_ts_test",
			NodeName:       "ts-host",
			ListenAddr:     "127.0.0.1:7420",
			AuthToken:      "top-secret-token",
			PTYBufferBytes: 64 * 1024,
		},
		Store: st,
		PTY:   ptyMgr,
		Bus:   bus,
		Mode:  "tailscale",
	})

	wrapped := WrapWithTailscaleWhoIs(
		srv,
		func(context.Context, string) (TailscalePeerIdentity, error) {
			return TailscalePeerIdentity{
				LoginName: "bob@example.com",
				NodeName:  "bob-phone.tailnet.ts.net",
			}, nil
		},
		nil,
	)

	ts := httptest.NewServer(wrapped)
	defer ts.Close()

	// Even with a verified Tailscale WhoIs peer, token auth MUST remain enforced.
	unauthResp, err := http.Get(ts.URL + "/api/info")
	if err != nil {
		t.Fatalf("GET /api/info without token: %v", err)
	}
	_ = unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d", unauthResp.StatusCode)
	}

	req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/info", nil)
	if err != nil {
		t.Fatalf("build request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer top-secret-token")
	authResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET /api/info with token: %v", err)
	}
	_ = authResp.Body.Close()
	if authResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 with valid token, got %d", authResp.StatusCode)
	}
	if got := authResp.Header.Get(HeaderTailscaleUser); got != "bob@example.com" {
		t.Fatalf("expected %s=bob@example.com, got %q", HeaderTailscaleUser, got)
	}

	// WebSocket endpoint must also enforce token auth and succeed when token is valid.
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws"
	if _, err := Dial(context.Background(), wsURL, DialOptions{}); err == nil {
		t.Fatalf("expected unauthorized tsnet ws dial to fail")
	}

	cli, err := Dial(context.Background(), wsURL, DialOptions{Token: "top-secret-token"})
	if err != nil {
		t.Fatalf("authorized tsnet ws dial failed: %v", err)
	}
	defer cli.Close()

	var info protocol.NodeInfo
	if err := cli.Call(context.Background(), protocol.MethodNodeInfo, nil, &info); err != nil {
		t.Fatalf("node.info call failed: %v", err)
	}
	if info.ID != "node_ts_test" {
		t.Fatalf("unexpected node id %q", info.ID)
	}
}
