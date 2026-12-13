package p2p

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/pion/webrtc/v4"

	"github.com/prism-rover/prover/apps/daemon/internal/coord"
)

// CoordState persists the bound device registration with prover-coord (0600 on host).
type CoordState struct {
	CoordURL      string   `json:"coordUrl"`
	DeviceID      string   `json:"deviceId"`
	Alias         string   `json:"alias"`
	SignalingURL  string   `json:"signalingUrl"`
	STUNEndpoints []string `json:"stunEndpoints"`
}

// CoordClientConfig configures proverd's optional connection to prover-coord.
type CoordClientConfig struct {
	CoordURL            string // e.g. https://coord.example.com
	DataDir             string
	Alias               string
	Role                string // default "host"
	PairingToken        string // optional single-use pairing token for initial bind
	BearerToken         string // optional Citadel/OIDC token for initial bind
	AdvertisedEndpoints []string
	Identity            *DeviceIdentity
	HostEngine          *HostEngine
	HTTPClient          *http.Client
	OnLog               func(format string, args ...any)
}

// CoordClient manages device registration, DTLS rotation sync, blind push wakeups,
// and WSS Trickle ICE signaling with prover-coord. Once WebRTC P2P is established,
// active PeerSessions operate independently even if prover-coord restarts or disconnects.
type CoordClient struct {
	cfg        CoordClientConfig
	httpClient *http.Client

	mu    sync.RWMutex
	state CoordState

	cancel context.CancelFunc
	done   chan struct{}
}

// NewCoordClient creates a prover-coord connector for proverd.
func NewCoordClient(cfg CoordClientConfig) (*CoordClient, error) {
	cfg.CoordURL = strings.TrimRight(strings.TrimSpace(cfg.CoordURL), "/")
	if cfg.CoordURL == "" {
		return nil, fmt.Errorf("p2p: coordUrl is required")
	}
	if cfg.Identity == nil {
		return nil, fmt.Errorf("p2p: device identity is required")
	}
	if cfg.Role == "" {
		cfg.Role = "host"
	}
	if cfg.Alias == "" {
		h, _ := os.Hostname()
		if h == "" {
			h = "prism-host"
		}
		cfg.Alias = h
	}
	hc := cfg.HTTPClient
	if hc == nil {
		hc = &http.Client{Timeout: 12 * time.Second}
	}
	c := &CoordClient{
		cfg:        cfg,
		httpClient: hc,
		done:       make(chan struct{}),
	}
	_ = c.loadState()
	return c, nil
}

func (c *CoordClient) statePath() string {
	return filepath.Join(c.cfg.DataDir, "coord_state.json")
}

func (c *CoordClient) loadState() error {
	if c.cfg.DataDir == "" {
		return nil
	}
	raw, err := os.ReadFile(c.statePath())
	if err != nil {
		return err
	}
	var st CoordState
	if err := json.Unmarshal(raw, &st); err != nil {
		return err
	}
	if strings.TrimRight(st.CoordURL, "/") == c.cfg.CoordURL && st.DeviceID != "" {
		c.mu.Lock()
		c.state = st
		c.mu.Unlock()
	}
	return nil
}

func (c *CoordClient) saveState(st CoordState) error {
	c.mu.Lock()
	c.state = st
	c.mu.Unlock()
	if c.cfg.DataDir == "" {
		return nil
	}
	if err := os.MkdirAll(c.cfg.DataDir, 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(c.statePath(), raw, 0o600)
}

// State returns the current persisted coord registration state.
func (c *CoordClient) State() CoordState {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.state
}

// Register binds this host's Ed25519 public key and ECDSA P-256 DTLS SHA-256 fingerprint
// with prover-coord using either PairingToken or BearerToken.
func (c *CoordClient) Register(ctx context.Context) (CoordState, error) {
	payload := map[string]any{
		"pairingToken":        c.cfg.PairingToken,
		"alias":               c.cfg.Alias,
		"role":                c.cfg.Role,
		"ed25519Pubkey":       c.cfg.Identity.Ed25519PubkeyBase64(),
		"dtlsFingerprint":     c.cfg.Identity.Fingerprint(),
		"dtlsExpiresAt":       c.cfg.Identity.CertExpiresAt().UTC().Format(time.RFC3339),
		"advertisedEndpoints": c.cfg.AdvertisedEndpoints,
	}
	raw, _ := json.Marshal(payload)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.cfg.CoordURL+"/api/v1/devices/register", bytes.NewReader(raw))
	if err != nil {
		return CoordState{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	if c.cfg.BearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+c.cfg.BearerToken)
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return CoordState{}, fmt.Errorf("register with coord: %w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if resp.StatusCode != http.StatusOK {
		return CoordState{}, fmt.Errorf("coord register status %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	var parsed struct {
		Device        coord.Device `json:"device"`
		SignalingURL  string       `json:"signalingUrl"`
		STUNEndpoints []string     `json:"stunEndpoints"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return CoordState{}, fmt.Errorf("decode coord register: %w", err)
	}
	st := CoordState{
		CoordURL:      c.cfg.CoordURL,
		DeviceID:      parsed.Device.DeviceID,
		Alias:         parsed.Device.Alias,
		SignalingURL:  parsed.SignalingURL,
		STUNEndpoints: parsed.STUNEndpoints,
	}
	if err := c.saveState(st); err != nil {
		return st, err
	}
	c.syncICEServers(st.STUNEndpoints)
	return st, nil
}

// UpdateEndpoints pushes fresh LAN/Tailscale/ZeroTier/IPv6 advertised endpoints to prover-coord.
func (c *CoordClient) UpdateEndpoints(ctx context.Context, endpoints []string) error {
	st := c.State()
	if st.DeviceID == "" {
		return fmt.Errorf("p2p: device not yet registered with coord")
	}
	raw, _ := json.Marshal(map[string]any{"advertisedEndpoints": endpoints})
	path := "/api/v1/devices/" + st.DeviceID + "/endpoints"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.cfg.CoordURL+path, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	coord.SignDeviceRequest(req, st.DeviceID, c.cfg.Identity.Ed25519PrivateKey(), raw, time.Now())
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("update endpoints status %d", resp.StatusCode)
	}
	return nil
}

// MaybeRotateDTLS checks whether the persisted ECDSA P-256 cert is nearing expiry,
// rotates it locally (0600), and publishes the new fingerprint to prover-coord via Ed25519 signature.
func (c *CoordClient) MaybeRotateDTLS(ctx context.Context, window time.Duration) (bool, error) {
	if !c.cfg.Identity.NeedsRotation(window) {
		return false, nil
	}
	if err := c.cfg.Identity.RotateCert(); err != nil {
		return false, err
	}
	st := c.State()
	if st.DeviceID == "" {
		return true, nil
	}
	raw, _ := json.Marshal(map[string]any{
		"dtlsFingerprint": c.cfg.Identity.Fingerprint(),
		"dtlsExpiresAt":   c.cfg.Identity.CertExpiresAt().UTC().Format(time.RFC3339),
	})
	path := "/api/v1/devices/" + st.DeviceID + "/rotate-dtls"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.cfg.CoordURL+path, bytes.NewReader(raw))
	if err != nil {
		return true, err
	}
	req.Header.Set("Content-Type", "application/json")
	coord.SignDeviceRequest(req, st.DeviceID, c.cfg.Identity.Ed25519PrivateKey(), raw, time.Now())
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return true, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return true, fmt.Errorf("rotate-dtls status %d", resp.StatusCode)
	}
	return true, nil
}

// SendBlindNotify sends a strictly zero-content wakeup notification (`{device_id, event_type}`)
// to prover-coord (for waking Android devices on approval_waiting / agent_blocked / agent_done).
func (c *CoordClient) SendBlindNotify(ctx context.Context, eventType string) error {
	st := c.State()
	if st.DeviceID == "" {
		return nil
	}
	raw, _ := json.Marshal(map[string]string{
		"device_id":  st.DeviceID,
		"event_type": eventType,
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.cfg.CoordURL+"/api/v1/notify/blind", bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	coord.SignDeviceRequest(req, st.DeviceID, c.cfg.Identity.Ed25519PrivateKey(), raw, time.Now())
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("blind notify status %d", resp.StatusCode)
	}
	return nil
}

// Start ensures registration (if token provided) and begins the background signaling & heartbeat loop.
func (c *CoordClient) Start(parent context.Context) error {
	st := c.State()
	if st.DeviceID == "" || c.cfg.PairingToken != "" || c.cfg.BearerToken != "" {
		var err error
		st, err = c.Register(parent)
		if err != nil {
			return err
		}
	} else {
		c.syncICEServers(st.STUNEndpoints)
		_ = c.UpdateEndpoints(parent, c.cfg.AdvertisedEndpoints)
	}
	_, _ = c.MaybeRotateDTLS(parent, DefaultRotationWindow)

	ctx, cancel := context.WithCancel(parent)
	c.cancel = cancel
	go c.signalLoop(ctx)
	return nil
}

// Close stops the background signaling loop without destroying already-established P2P connections.
func (c *CoordClient) Close() {
	if c == nil || c.cancel == nil {
		return
	}
	c.cancel()
	<-c.done
}

func (c *CoordClient) syncICEServers(stunEndpoints []string) {
	if c.cfg.HostEngine == nil || len(stunEndpoints) == 0 {
		return
	}
	var urls []string
	for _, ep := range stunEndpoints {
		ep = strings.TrimSpace(ep)
		if ep == "" {
			continue
		}
		if !strings.HasPrefix(strings.ToLower(ep), "stun:") && !strings.HasPrefix(strings.ToLower(ep), "stuns:") {
			ep = "stun:" + ep
		}
		urls = append(urls, ep)
	}
	if len(urls) > 0 {
		_ = c.cfg.HostEngine.SetICEServers([]webrtc.ICEServer{{URLs: urls}})
	}
}

func (c *CoordClient) signalLoop(ctx context.Context) {
	defer close(c.done)
	backoff := 1 * time.Second
	for {
		if ctx.Err() != nil {
			return
		}
		err := c.runSingleSignalSession(ctx)
		if ctx.Err() != nil {
			return
		}
		if err != nil && c.cfg.OnLog != nil {
			c.cfg.OnLog("coord signaling disconnected (%v); reconnecting in %s", err, backoff)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		backoff *= 2
		if backoff > 30*time.Second {
			backoff = 30 * time.Second
		}
	}
}

func (c *CoordClient) runSingleSignalSession(ctx context.Context) error {
	st := c.State()
	if st.DeviceID == "" {
		return fmt.Errorf("missing coord deviceId")
	}
	wsURL, err := c.buildSignalWSURL(st)
	if err != nil {
		return err
	}
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		return err
	}
	defer conn.Close(websocket.StatusNormalClosure, "bye")

	var writeMu sync.Mutex
	sendEnv := func(env coord.SignalEnvelope) error {
		raw, err := json.Marshal(env)
		if err != nil {
			return err
		}
		writeMu.Lock()
		defer writeMu.Unlock()
		wctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		return conn.Write(wctx, websocket.MessageText, raw)
	}

	// Periodic ping & cert rotation check.
	pingDone := make(chan struct{})
	go func() {
		defer close(pingDone)
		ticker := time.NewTicker(45 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				_ = sendEnv(coord.SignalEnvelope{Type: "ping"})
				_, _ = c.MaybeRotateDTLS(ctx, DefaultRotationWindow)
			}
		}
	}()
	defer func() { <-pingDone }()

	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return err
		}
		var env coord.SignalEnvelope
		if err := json.Unmarshal(data, &env); err != nil {
			continue
		}
		switch env.Type {
		case "offer":
			if c.cfg.HostEngine == nil || env.From == "" {
				continue
			}
			var offer webrtc.SessionDescription
			if err := json.Unmarshal(env.Payload, &offer); err != nil {
				continue
			}
			// Run peer connection setup asynchronously; keep PeerSession parented to background
			// so established P2P DataChannels survive prover-coord disconnects!
			peerID := env.From
			peerFP := env.DTLSFingerprint
			go func() {
				answer, _, err := c.cfg.HostEngine.HandleOffer(
					context.Background(),
					peerID,
					peerFP,
					offer,
					func(cand webrtc.ICECandidateInit) {
						rawCand, _ := json.Marshal(cand)
						_ = sendEnv(coord.SignalEnvelope{
							Type:    "ice_candidate",
							To:      peerID,
							Payload: rawCand,
						})
					},
				)
				if err != nil {
					if c.cfg.OnLog != nil {
						c.cfg.OnLog("p2p reject offer from %s: %v", peerID, err)
					}
					return
				}
				rawAns, _ := json.Marshal(answer)
				_ = sendEnv(coord.SignalEnvelope{
					Type:    "answer",
					To:      peerID,
					Payload: rawAns,
				})
			}()

		case "ice_candidate":
			if c.cfg.HostEngine == nil || env.From == "" {
				continue
			}
			var cand webrtc.ICECandidateInit
			if err := json.Unmarshal(env.Payload, &cand); err != nil {
				continue
			}
			_ = c.cfg.HostEngine.AddRemoteICECandidate(env.From, cand)
		}
	}
}

func (c *CoordClient) buildSignalWSURL(st CoordState) (string, error) {
	base := c.cfg.CoordURL
	u, err := url.Parse(base)
	if err != nil {
		return "", err
	}
	if u.Scheme == "https" {
		u.Scheme = "wss"
	} else if u.Scheme == "http" {
		u.Scheme = "ws"
	}
	u.Path = "/ws/signal"
	ts, sig := coord.SignDeviceQuery(http.MethodGet, "/ws/signal", c.cfg.Identity.Ed25519PrivateKey(), time.Now())
	q := u.Query()
	q.Set("device_id", st.DeviceID)
	q.Set("ts", ts)
	q.Set("sig", sig)
	u.RawQuery = q.Encode()
	return u.String(), nil
}
