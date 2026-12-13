package coord

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"github.com/prism-rover/prover/apps/daemon/internal/auth"
)

// BlindPushConfig configures the optional zero-content wakeup webhook (UnifiedPush / ntfy / FCM).
// Strictly zero business content (only device_id, event_type, ts) is ever transmitted.
type BlindPushConfig struct {
	WebhookURL string            `yaml:"webhookUrl" json:"webhookUrl"`
	AuthHeader string            `yaml:"authHeader" json:"authHeader"`
	Headers    map[string]string `yaml:"headers" json:"headers"`
	Timeout    time.Duration     `yaml:"-" json:"-"`
}

// Config configures the zero-log prover-coord control-plane server.
type Config struct {
	ListenAddr     string          // HTTP/WSS listener behind Nginx/Caddy (default 127.0.0.1:8092)
	STUNListenAddr string          // Direct public UDP STUN bind (default :3478, NEVER behind Nginx/Tunnel)
	DisableSTUN    bool            // Optional disable for specialized tests
	UnixSocketPath string          // Local VPS admin CLI socket (default /run/prover-coord.sock)
	SignalingURL   string          // Public WSS URL advertised to clients (e.g. wss://coord.example.com/ws/signal)
	PublicSTUNAddr string          // Public UDP host:port advertised to clients (e.g. stun.example.com:3478)
	AllowedOrigins []string        // Additional CORS origins beyond Tauri defaults
	BlindPush      BlindPushConfig // Optional zero-content blind push webhook
	Version        string
	OnReload       func() error // Optional hook invoked on unix `reload` command
}

// SignalEnvelope is relayed strictly in-memory between non-revoked devices of the same owner_sub.
type SignalEnvelope struct {
	Type            string          `json:"type"` // offer | answer | ice_candidate | ping | pong | peers | peer_online | peer_offline | error
	From            string          `json:"from,omitempty"`
	To              string          `json:"to,omitempty"`
	DTLSFingerprint string          `json:"dtlsFingerprint,omitempty"`
	Payload         json.RawMessage `json:"payload,omitempty"`
	Peers           []PeerSummary   `json:"peers,omitempty"`
	Code            string          `json:"code,omitempty"`
	Error           string          `json:"error,omitempty"`
}

// PeerSummary describes an online sibling device belonging to the same owner_sub.
type PeerSummary struct {
	DeviceID            string   `json:"deviceId"`
	Alias               string   `json:"alias"`
	Role                string   `json:"role"`
	DTLSFingerprint     string   `json:"dtlsFingerprint"`
	DTLSExpiresAt       string   `json:"dtlsExpiresAt,omitempty"`
	AdvertisedEndpoints []string `json:"advertisedEndpoints,omitempty"`
	Online              bool     `json:"online"`
}

// StatusSnapshot holds non-PII operational telemetry for admin status queries.
type StatusSnapshot struct {
	Service        string   `json:"service"`
	Version        string   `json:"version"`
	UptimeSeconds  int64    `json:"uptimeSeconds"`
	TurnEnabled    bool     `json:"turnEnabled"` // Always false (Fail-Closed No-TURN)
	SignalingURL   string   `json:"signalingUrl"`
	STUNEndpoints  []string `json:"stunEndpoints"`
	STUNListening  string   `json:"stunListening"`
	STUNServed     uint64   `json:"stunServed"`
	STUNDropped    uint64   `json:"stunDropped"`
	OnlinePeers    int      `json:"onlinePeers"`
	TotalDevices   int      `json:"totalDevices"`
	RevokedDevices int      `json:"revokedDevices"`
	AuthProvider   string   `json:"authProvider"`
}

type signalPeer struct {
	device Device
	conn   *websocket.Conn
	sendCh chan []byte
	cancel context.CancelFunc
}

// Server is the zero-log prover-coord control-plane engine.
// Security Red Lines (SPEC.md §2 & §4):
//   - Zero business data / zero project info / zero access logs.
//   - No standalone public Admin HTML page.
//   - Strict Fail-Closed No-TURN (STUN Binding-only).
type Server struct {
	cfg      Config
	store    *Store
	auth     auth.Provider
	stun     *STUNServer
	unixAdm  *UnixAdminServer
	httpSrv  *http.Server
	httpLn   net.Listener
	limiter  *ipRateLimiter
	pushHTTP *http.Client
	started  time.Time

	peersMu sync.RWMutex
	// ownerSub -> deviceID -> *signalPeer
	peersByOwner map[string]map[string]*signalPeer
	// deviceID -> *signalPeer
	peersByID map[string]*signalPeer

	nowFn  func() time.Time
	closed atomic.Bool
}

// NewServer constructs a zero-log prover-coord server ready to Start or mount in tests.
func NewServer(cfg Config, store *Store, authProvider auth.Provider) *Server {
	if cfg.ListenAddr == "" {
		cfg.ListenAddr = "127.0.0.1:8092"
	}
	if cfg.STUNListenAddr == "" && !cfg.DisableSTUN {
		cfg.STUNListenAddr = ":3478"
	}
	if cfg.Version == "" {
		cfg.Version = "0.2.0"
	}
	pushTimeout := cfg.BlindPush.Timeout
	if pushTimeout <= 0 {
		pushTimeout = 5 * time.Second
	}
	s := &Server{
		cfg:          cfg,
		store:        store,
		auth:         authProvider,
		limiter:      newIPRateLimiter(20, 40),
		pushHTTP:     &http.Client{Timeout: pushTimeout},
		started:      time.Now().UTC(),
		peersByOwner: make(map[string]map[string]*signalPeer),
		peersByID:    make(map[string]*signalPeer),
		nowFn:        time.Now,
	}
	return s
}

// Start starts the HTTP/WSS control plane, direct UDP STUN server, and optional local Unix Socket CLI.
func (s *Server) Start(ctx context.Context) error {
	if s.auth != nil {
		s.auth.Start(ctx)
	}
	if !s.cfg.DisableSTUN {
		stunSrv, err := StartSTUN(s.cfg.STUNListenAddr)
		if err != nil {
			return fmt.Errorf("start stun server: %w", err)
		}
		s.stun = stunSrv
	}
	if s.cfg.UnixSocketPath != "" {
		unixAdm, err := StartUnixAdmin(s.cfg.UnixSocketPath, s)
		if err != nil {
			if s.stun != nil {
				_ = s.stun.Close()
			}
			return fmt.Errorf("start unix admin socket: %w", err)
		}
		s.unixAdm = unixAdm
	}

	ln, err := net.Listen("tcp", s.cfg.ListenAddr)
	if err != nil {
		if s.unixAdm != nil {
			_ = s.unixAdm.Close()
		}
		if s.stun != nil {
			_ = s.stun.Close()
		}
		return fmt.Errorf("listen coord http %s: %w", s.cfg.ListenAddr, err)
	}
	s.httpLn = ln
	s.httpSrv = &http.Server{
		Handler:           s.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
		// Zero-log guarantee: never emit HTTP access or request error logs.
		ErrorLog: log.New(io.Discard, "", 0),
	}

	go func() {
		_ = s.httpSrv.Serve(ln)
	}()
	return nil
}

// HTTPAddr returns the bound HTTP/WSS address.
func (s *Server) HTTPAddr() string {
	if s.httpLn != nil {
		return s.httpLn.Addr().String()
	}
	return s.cfg.ListenAddr
}

// STUNAddr returns the bound direct UDP STUN address.
func (s *Server) STUNAddr() string {
	if s.stun != nil {
		return s.stun.Addr()
	}
	return ""
}

// Close gracefully stops HTTP, STUN, Unix Admin Socket, and disconnects all active WS peers.
func (s *Server) Close(ctx context.Context) error {
	if !s.closed.CompareAndSwap(false, true) {
		return nil
	}
	s.peersMu.Lock()
	for _, p := range s.peersByID {
		if p.cancel != nil {
			p.cancel()
		}
		_ = p.conn.Close(websocket.StatusGoingAway, "server shutting down")
	}
	s.peersByID = make(map[string]*signalPeer)
	s.peersByOwner = make(map[string]map[string]*signalPeer)
	s.peersMu.Unlock()

	var firstErr error
	if s.httpSrv != nil {
		if err := s.httpSrv.Shutdown(ctx); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	if s.unixAdm != nil {
		if err := s.unixAdm.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	if s.stun != nil {
		if err := s.stun.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// Status returns a non-PII status snapshot for admin diagnostics.
func (s *Server) Status(ctx context.Context) StatusSnapshot {
	var served, dropped uint64
	stunListen := ""
	if s.stun != nil {
		served, dropped = s.stun.Stats()
		stunListen = s.stun.Addr()
	}
	s.peersMu.RLock()
	online := len(s.peersByID)
	s.peersMu.RUnlock()

	total, revoked := 0, 0
	if devices, err := s.store.ListDevices(ctx, ""); err == nil {
		total = len(devices)
		for _, d := range devices {
			if d.Revoked {
				revoked++
			}
		}
	}
	authName := "none"
	if s.auth != nil {
		authName = s.auth.Name()
	}
	return StatusSnapshot{
		Service:        "prover-coord",
		Version:        s.cfg.Version,
		UptimeSeconds:  int64(time.Since(s.started).Seconds()),
		TurnEnabled:    false,
		SignalingURL:   s.cfg.SignalingURL,
		STUNEndpoints:  s.advertisedSTUN(),
		STUNListening:  stunListen,
		STUNServed:     served,
		STUNDropped:    dropped,
		OnlinePeers:    online,
		TotalDevices:   total,
		RevokedDevices: revoked,
		AuthProvider:   authName,
	}
}

func (s *Server) advertisedSTUN() []string {
	if s.cfg.PublicSTUNAddr != "" {
		addr := s.cfg.PublicSTUNAddr
		if !strings.HasPrefix(addr, "stun:") {
			addr = "stun:" + addr
		}
		return []string{addr}
	}
	if s.stun != nil && s.stun.Addr() != "" {
		return []string{"stun:" + s.stun.Addr()}
	}
	return nil
}

// Handler returns the HTTP/WSS handler mux (without any public Admin HTML pages).
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/", s.handleRoot)
	mux.HandleFunc("/healthz", s.handleHealthz)
	mux.HandleFunc("/api/v1/auth/config", s.handleAuthConfig)
	mux.HandleFunc("/api/v1/auth/exchange", s.handleAuthExchange)
	mux.HandleFunc("/api/v1/tokens", s.handleCreateToken)
	mux.HandleFunc("/api/v1/devices/register", s.handleRegisterDevice)
	mux.HandleFunc("/api/v1/devices", s.handleListDevices)
	mux.HandleFunc("/api/v1/devices/", s.handleDeviceSubroutes)
	mux.HandleFunc("/api/v1/notify/blind", s.handleBlindNotify)
	mux.HandleFunc("/ws/signal", s.handleSignalWS)
	mux.HandleFunc("/api/v1/admin/status", s.handleAdminStatus)
	mux.HandleFunc("/api/v1/admin/devices", s.handleAdminDevices)
	mux.HandleFunc("/api/v1/admin/devices/", s.handleAdminDeviceSubroutes)
	mux.HandleFunc("/api/v1/admin/tokens", s.handleAdminCreateToken)

	return s.corsAndRateLimitMiddleware(mux)
}

func (s *Server) corsAndRateLimitMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin != "" && s.isAllowedOrigin(origin) {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Prover-Device-ID, X-Prover-Timestamp, X-Prover-Signature")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		ip := extractClientIP(r)
		if !s.limiter.allow(ip) {
			writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": "rate limit exceeded"})
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) isAllowedOrigin(origin string) bool {
	if origin == "tauri://localhost" || origin == "http://tauri.localhost" || origin == "https://tauri.localhost" {
		return true
	}
	if strings.HasPrefix(origin, "http://localhost:") || strings.HasPrefix(origin, "http://127.0.0.1:") {
		return true
	}
	for _, allowed := range s.cfg.AllowedOrigins {
		if strings.EqualFold(strings.TrimSpace(allowed), origin) {
			return true
		}
	}
	return false
}

func (s *Server) handleRoot(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "not found"})
		return
	}
	// Strictly JSON-only: NO standalone public Admin HTML UI.
	writeJSON(w, http.StatusOK, map[string]any{
		"service":     "prover-coord",
		"mode":        "zero-log-control-plane",
		"turnEnabled": false,
	})
}

func (s *Server) handleHealthz(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":            true,
		"turnEnabled":   false,
		"uptimeSeconds": int64(time.Since(s.started).Seconds()),
	})
}

func (s *Server) handleAuthConfig(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	providerName := "none"
	authorizeSample := ""
	if s.auth != nil {
		providerName = s.auth.Name()
		authorizeSample = s.auth.AuthorizeURL("{state}", "{code_challenge}", "{redirect_uri}")
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"provider":        providerName,
		"authorizeSample": authorizeSample,
		"signalingUrl":    s.cfg.SignalingURL,
		"stunEndpoints":   s.advertisedSTUN(),
		"turnEnabled":     false,
		"version":         s.cfg.Version,
	})
}

func (s *Server) handleAuthExchange(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	if s.auth == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "auth provider not configured"})
		return
	}
	var req struct {
		Code         string `json:"code"`
		CodeVerifier string `json:"codeVerifier"`
		RedirectURI  string `json:"redirectUri"`
	}
	if err := readJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid request"})
		return
	}
	res, err := s.auth.ExchangeCode(r.Context(), req.Code, req.CodeVerifier, req.RedirectURI)
	if err != nil {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "code exchange failed"})
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleCreateToken(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	id, err := s.authenticateHuman(r)
	if err != nil {
		writeAuthError(w, err)
		return
	}
	var req struct {
		Role       string `json:"role"`
		TTLSeconds int    `json:"ttlSeconds"`
	}
	_ = readJSON(r, &req)
	ttl := time.Duration(req.TTLSeconds) * time.Second
	tok, err := s.store.CreatePairingToken(r.Context(), id.UserID, req.Role, ttl)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "failed to create pairing token"})
		return
	}
	writeJSON(w, http.StatusOK, tok)
}

func (s *Server) handleRegisterDevice(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	var req struct {
		PairingToken        string   `json:"pairingToken"`
		Alias               string   `json:"alias"`
		Role                string   `json:"role"`
		Ed25519Pubkey       string   `json:"ed25519Pubkey"`
		DTLSFingerprint     string   `json:"dtlsFingerprint"`
		DTLSExpiresAt       string   `json:"dtlsExpiresAt"`
		AdvertisedEndpoints []string `json:"advertisedEndpoints"`
	}
	if err := readJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
		return
	}
	if _, err := DecodeEd25519Pubkey(req.Ed25519Pubkey); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid ed25519Pubkey"})
		return
	}
	if strings.TrimSpace(req.DTLSFingerprint) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "dtlsFingerprint is required"})
		return
	}

	var ownerSub, role string
	if strings.TrimSpace(req.PairingToken) != "" {
		var err error
		ownerSub, role, err = s.store.ConsumePairingToken(r.Context(), req.PairingToken)
		if err != nil {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "pairing token invalid or expired"})
			return
		}
	} else {
		id, err := s.authenticateHuman(r)
		if err != nil {
			writeAuthError(w, err)
			return
		}
		ownerSub = id.UserID
		role = req.Role
		if role != "host" && role != "client" && role != "admin" {
			role = "client"
		}
		if role == "admin" && !id.IsAdmin() {
			role = "client"
		}
	}

	alias := strings.TrimSpace(req.Alias)
	if alias == "" {
		alias = role + "-device"
	}
	if len(alias) > 64 {
		alias = alias[:64]
	}

	dev, err := s.store.RegisterDevice(r.Context(), Device{
		OwnerSub:            ownerSub,
		Alias:               alias,
		Role:                role,
		Ed25519Pubkey:       strings.TrimSpace(req.Ed25519Pubkey),
		DTLSFingerprint:     strings.TrimSpace(req.DTLSFingerprint),
		DTLSExpiresAt:       strings.TrimSpace(req.DTLSExpiresAt),
		AdvertisedEndpoints: sanitizeEndpoints(req.AdvertisedEndpoints),
	})
	if err != nil {
		writeJSON(w, http.StatusConflict, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"device":        dev,
		"signalingUrl":  s.cfg.SignalingURL,
		"stunEndpoints": s.advertisedSTUN(),
		"turnEnabled":   false,
	})
}

func (s *Server) handleListDevices(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	var ownerSub string
	if r.Header.Get(HeaderDeviceID) != "" {
		dev, _, err := s.authenticateDevice(r)
		if err != nil {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": err.Error()})
			return
		}
		ownerSub = dev.OwnerSub
	} else {
		id, err := s.authenticateHuman(r)
		if err != nil {
			writeAuthError(w, err)
			return
		}
		ownerSub = id.UserID
	}

	devices, err := s.store.ListDevices(r.Context(), ownerSub)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "failed to list devices"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"devices": s.decorateOnline(devices),
	})
}

func (s *Server) handleDeviceSubroutes(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/v1/devices/")
	parts := strings.Split(strings.Trim(rest, "/"), "/")
	if len(parts) != 2 {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "not found"})
		return
	}
	targetID, action := parts[0], parts[1]
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}

	switch action {
	case "endpoints":
		dev, body, err := s.authenticateDevice(r)
		if err != nil {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": err.Error()})
			return
		}
		if dev.DeviceID != targetID {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "device id mismatch"})
			return
		}
		var req struct {
			AdvertisedEndpoints []string `json:"advertisedEndpoints"`
		}
		if err := json.Unmarshal(body, &req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
			return
		}
		eps := sanitizeEndpoints(req.AdvertisedEndpoints)
		if err := s.store.UpdateDeviceEndpoints(r.Context(), dev.DeviceID, eps); err != nil {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "device not found"})
			return
		}
		// Refresh in-memory signaling peer snapshot if connected.
		s.peersMu.Lock()
		if p := s.peersByID[dev.DeviceID]; p != nil {
			p.device.AdvertisedEndpoints = eps
		}
		s.peersMu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})

	case "rotate-dtls":
		dev, body, err := s.authenticateDevice(r)
		if err != nil {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": err.Error()})
			return
		}
		if dev.DeviceID != targetID {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "device id mismatch"})
			return
		}
		var req struct {
			DTLSFingerprint string `json:"dtlsFingerprint"`
			DTLSExpiresAt   string `json:"dtlsExpiresAt"`
		}
		if err := json.Unmarshal(body, &req); err != nil || strings.TrimSpace(req.DTLSFingerprint) == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "dtlsFingerprint is required"})
			return
		}
		updated, err := s.store.RotateDeviceDTLS(r.Context(), dev.DeviceID, strings.TrimSpace(req.DTLSFingerprint), strings.TrimSpace(req.DTLSExpiresAt))
		if err != nil {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "device not found"})
			return
		}
		s.peersMu.Lock()
		if p := s.peersByID[dev.DeviceID]; p != nil {
			p.device.DTLSFingerprint = updated.DTLSFingerprint
			p.device.DTLSExpiresAt = updated.DTLSExpiresAt
		}
		s.peersMu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"device": updated})

	case "revoke":
		id, err := s.authenticateHuman(r)
		if err != nil {
			writeAuthError(w, err)
			return
		}
		ownerFilter := id.UserID
		if id.IsAdmin() {
			ownerFilter = ""
		}
		ok, err := s.RevokeAndDisconnect(r.Context(), targetID, ownerFilter)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "revoke failed"})
			return
		}
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "device not found"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"revoked": true, "deviceId": targetID})

	default:
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "not found"})
	}
}

// handleBlindNotify implements zero-content blind wakeup push (SPEC.md §4.1).
// Strictly allows ONLY device_id + enum event_type — zero project names, paths, commands, or diffs.
func (s *Server) handleBlindNotify(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	dev, body, err := s.authenticateDevice(r)
	if err != nil {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": err.Error()})
		return
	}
	var req struct {
		DeviceID  string `json:"device_id"`
		EventType string `json:"event_type"`
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "blind payload must contain ONLY device_id and event_type"})
		return
	}
	switch req.EventType {
	case "approval_waiting", "agent_blocked", "agent_done":
	default:
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "unsupported blind event_type"})
		return
	}
	// Always bind to authenticated device_id so a device cannot spoof another.
	payload := map[string]any{
		"device_id":  dev.DeviceID,
		"event_type": req.EventType,
		"ts":         s.nowFn().UTC().Format(time.RFC3339),
	}

	delivered := false
	if strings.TrimSpace(s.cfg.BlindPush.WebhookURL) != "" {
		raw, _ := json.Marshal(payload)
		hreq, err := http.NewRequestWithContext(r.Context(), http.MethodPost, s.cfg.BlindPush.WebhookURL, bytes.NewReader(raw))
		if err == nil {
			hreq.Header.Set("Content-Type", "application/json")
			if s.cfg.BlindPush.AuthHeader != "" {
				hreq.Header.Set("Authorization", s.cfg.BlindPush.AuthHeader)
			}
			for k, v := range s.cfg.BlindPush.Headers {
				hreq.Header.Set(k, v)
			}
			resp, derr := s.pushHTTP.Do(hreq)
			if derr == nil {
				_, _ = io.Copy(io.Discard, resp.Body)
				_ = resp.Body.Close()
				delivered = resp.StatusCode >= 200 && resp.StatusCode < 300
			}
		}
	}

	// Also broadcast a blind wakeup signal to online client devices of the same owner.
	s.broadcastOwnerEvent(dev.OwnerSub, dev.DeviceID, SignalEnvelope{
		Type:    "blind_wakeup",
		From:    dev.DeviceID,
		Payload: mustMarshal(payload),
	})

	writeJSON(w, http.StatusOK, map[string]any{
		"accepted":         true,
		"webhookDelivered": delivered,
	})
}

func (s *Server) handleSignalWS(w http.ResponseWriter, r *http.Request) {
	dev, err := s.authenticateDeviceWS(r)
	if err != nil {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": err.Error()})
		return
	}

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true, // Authenticated via Ed25519 signature; Tauri origins vary by platform.
	})
	if err != nil {
		return
	}
	conn.SetReadLimit(256 * 1024) // Signaling SDP/ICE envelopes are small; prevents memory abuse.

	peerCtx, cancel := context.WithCancel(r.Context())
	peer := &signalPeer{
		device: dev,
		conn:   conn,
		sendCh: make(chan []byte, 64),
		cancel: cancel,
	}

	s.registerOnlinePeer(peer)
	_ = s.store.TouchDevice(peerCtx, dev.DeviceID)
	defer func() {
		cancel()
		s.unregisterOnlinePeer(peer)
		_ = conn.Close(websocket.StatusNormalClosure, "bye")
	}()

	// Writer goroutine
	go func() {
		for {
			select {
			case <-peerCtx.Done():
				return
			case msg, ok := <-peer.sendCh:
				if !ok {
					return
				}
				wctx, wcancel := context.WithTimeout(peerCtx, 10*time.Second)
				err := conn.Write(wctx, websocket.MessageText, msg)
				wcancel()
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()

	// Immediately send list of online sibling peers under the same owner_sub.
	s.sendToPeer(peer, SignalEnvelope{
		Type:  "peers",
		Peers: s.onlinePeersForOwner(dev.OwnerSub, dev.DeviceID),
	})

	for {
		_, data, err := conn.Read(peerCtx)
		if err != nil {
			return
		}
		var env SignalEnvelope
		if err := json.Unmarshal(data, &env); err != nil {
			s.sendToPeer(peer, SignalEnvelope{Type: "error", Code: "bad_json", Error: "invalid signaling envelope"})
			continue
		}
		switch env.Type {
		case "ping":
			_ = s.store.TouchDevice(peerCtx, dev.DeviceID)
			s.sendToPeer(peer, SignalEnvelope{Type: "pong"})
		case "peer_list":
			s.sendToPeer(peer, SignalEnvelope{
				Type:  "peers",
				Peers: s.onlinePeersForOwner(dev.OwnerSub, dev.DeviceID),
			})
		case "offer", "answer", "ice_candidate":
			if strings.TrimSpace(env.To) == "" {
				s.sendToPeer(peer, SignalEnvelope{Type: "error", Code: "missing_to", Error: "target device required"})
				continue
			}
			s.relaySignal(peer, env)
		default:
			s.sendToPeer(peer, SignalEnvelope{Type: "error", Code: "unsupported_type", Error: "unsupported signaling message type"})
		}
	}
}

func (s *Server) relaySignal(sender *signalPeer, env SignalEnvelope) {
	s.peersMu.RLock()
	target := s.peersByID[env.To]
	s.peersMu.RUnlock()

	if target == nil {
		s.sendToPeer(sender, SignalEnvelope{
			Type:  "error",
			To:    env.To,
			Code:  "peer_offline",
			Error: "target device is offline",
		})
		return
	}
	// Strict tenant isolation: only devices belonging to the exact same Citadel/OIDC owner_sub may signal.
	if target.device.OwnerSub != sender.device.OwnerSub {
		s.sendToPeer(sender, SignalEnvelope{
			Type:  "error",
			To:    env.To,
			Code:  "forbidden_peer",
			Error: "cross-owner signaling is forbidden",
		})
		return
	}

	// Overwrite From and attach authoritative pinned DTLS fingerprint from sender's registered record.
	out := SignalEnvelope{
		Type:            env.Type,
		From:            sender.device.DeviceID,
		To:              target.device.DeviceID,
		DTLSFingerprint: sender.device.DTLSFingerprint,
		Payload:         env.Payload,
	}
	s.sendToPeer(target, out)
}

func (s *Server) registerOnlinePeer(p *signalPeer) {
	s.peersMu.Lock()
	if prev := s.peersByID[p.device.DeviceID]; prev != nil {
		if prev.cancel != nil {
			prev.cancel()
		}
		_ = prev.conn.Close(websocket.StatusPolicyViolation, "replaced by new session")
	}
	if s.peersByOwner[p.device.OwnerSub] == nil {
		s.peersByOwner[p.device.OwnerSub] = make(map[string]*signalPeer)
	}
	s.peersByOwner[p.device.OwnerSub][p.device.DeviceID] = p
	s.peersByID[p.device.DeviceID] = p
	s.peersMu.Unlock()

	s.broadcastOwnerEvent(p.device.OwnerSub, p.device.DeviceID, SignalEnvelope{
		Type: "peer_online",
		From: p.device.DeviceID,
		Peers: []PeerSummary{{
			DeviceID:            p.device.DeviceID,
			Alias:               p.device.Alias,
			Role:                p.device.Role,
			DTLSFingerprint:     p.device.DTLSFingerprint,
			DTLSExpiresAt:       p.device.DTLSExpiresAt,
			AdvertisedEndpoints: p.device.AdvertisedEndpoints,
			Online:              true,
		}},
	})
}

func (s *Server) unregisterOnlinePeer(p *signalPeer) {
	removed := false
	s.peersMu.Lock()
	if cur := s.peersByID[p.device.DeviceID]; cur == p {
		delete(s.peersByID, p.device.DeviceID)
		if m := s.peersByOwner[p.device.OwnerSub]; m != nil {
			delete(m, p.device.DeviceID)
			if len(m) == 0 {
				delete(s.peersByOwner, p.device.OwnerSub)
			}
		}
		removed = true
	}
	s.peersMu.Unlock()

	if removed {
		s.broadcastOwnerEvent(p.device.OwnerSub, p.device.DeviceID, SignalEnvelope{
			Type: "peer_offline",
			From: p.device.DeviceID,
		})
	}
}

func (s *Server) onlinePeersForOwner(ownerSub, excludeID string) []PeerSummary {
	s.peersMu.RLock()
	defer s.peersMu.RUnlock()
	m := s.peersByOwner[ownerSub]
	out := make([]PeerSummary, 0, len(m))
	for id, p := range m {
		if id == excludeID {
			continue
		}
		out = append(out, PeerSummary{
			DeviceID:            p.device.DeviceID,
			Alias:               p.device.Alias,
			Role:                p.device.Role,
			DTLSFingerprint:     p.device.DTLSFingerprint,
			DTLSExpiresAt:       p.device.DTLSExpiresAt,
			AdvertisedEndpoints: p.device.AdvertisedEndpoints,
			Online:              true,
		})
	}
	return out
}

func (s *Server) broadcastOwnerEvent(ownerSub, excludeID string, env SignalEnvelope) {
	s.peersMu.RLock()
	targets := make([]*signalPeer, 0)
	for id, p := range s.peersByOwner[ownerSub] {
		if id != excludeID {
			targets = append(targets, p)
		}
	}
	s.peersMu.RUnlock()
	for _, p := range targets {
		s.sendToPeer(p, env)
	}
}

func (s *Server) sendToPeer(p *signalPeer, env SignalEnvelope) {
	raw, err := json.Marshal(env)
	if err != nil {
		return
	}
	select {
	case p.sendCh <- raw:
	default:
	}
}

// RevokeAndDisconnect marks a device revoked in SQLite and immediately terminates any live WS session.
func (s *Server) RevokeAndDisconnect(ctx context.Context, deviceID, ownerFilter string) (bool, error) {
	ok, err := s.store.RevokeDevice(ctx, deviceID, ownerFilter)
	if err != nil || !ok {
		return ok, err
	}
	s.peersMu.RLock()
	p := s.peersByID[deviceID]
	s.peersMu.RUnlock()
	if p != nil {
		if p.cancel != nil {
			p.cancel()
		}
		_ = p.conn.Close(websocket.StatusPolicyViolation, "device revoked")
	}
	return true, nil
}

// --- Dual-Authenticated Admin API (Citadel Admin + Ed25519 Device Key) ---

func (s *Server) authenticateDualAdmin(r *http.Request) (*auth.Identity, Device, []byte, error) {
	id, err := s.authenticateHuman(r)
	if err != nil {
		return nil, Device{}, nil, err
	}
	if !id.IsAdmin() {
		return nil, Device{}, nil, auth.ErrForbidden
	}
	dev, body, err := s.authenticateDevice(r)
	if err != nil {
		return nil, Device{}, nil, fmt.Errorf("admin dual-auth requires valid ed25519 device signature: %w", err)
	}
	if dev.OwnerSub != id.UserID {
		return nil, Device{}, nil, auth.ErrForbidden
	}
	return id, dev, body, nil
}

func (s *Server) handleAdminStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	if _, _, _, err := s.authenticateDualAdmin(r); err != nil {
		writeAuthError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, s.Status(r.Context()))
}

func (s *Server) handleAdminDevices(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	if _, _, _, err := s.authenticateDualAdmin(r); err != nil {
		writeAuthError(w, err)
		return
	}
	ownerFilter := strings.TrimSpace(r.URL.Query().Get("owner_sub"))
	devices, err := s.store.ListDevices(r.Context(), ownerFilter)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "failed to list devices"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"devices": s.decorateOnline(devices),
	})
}

func (s *Server) handleAdminDeviceSubroutes(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	if _, _, _, err := s.authenticateDualAdmin(r); err != nil {
		writeAuthError(w, err)
		return
	}
	rest := strings.TrimPrefix(r.URL.Path, "/api/v1/admin/devices/")
	parts := strings.Split(strings.Trim(rest, "/"), "/")
	if len(parts) != 2 || parts[1] != "revoke" {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "not found"})
		return
	}
	ok, err := s.RevokeAndDisconnect(r.Context(), parts[0], "")
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "revoke failed"})
		return
	}
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "device not found"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"revoked": true, "deviceId": parts[0]})
}

func (s *Server) handleAdminCreateToken(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	id, _, body, err := s.authenticateDualAdmin(r)
	if err != nil {
		writeAuthError(w, err)
		return
	}
	var req struct {
		OwnerSub   string `json:"ownerSub"`
		Role       string `json:"role"`
		TTLSeconds int    `json:"ttlSeconds"`
	}
	if len(body) > 0 {
		_ = json.Unmarshal(body, &req)
	}
	ownerSub := strings.TrimSpace(req.OwnerSub)
	if ownerSub == "" {
		ownerSub = id.UserID
	}
	tok, err := s.store.CreatePairingToken(r.Context(), ownerSub, req.Role, time.Duration(req.TTLSeconds)*time.Second)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "failed to create token"})
		return
	}
	writeJSON(w, http.StatusOK, tok)
}

// --- Auth & Helper Functions ---

func (s *Server) authenticateHuman(r *http.Request) (*auth.Identity, error) {
	if s.auth == nil {
		return nil, auth.ErrUnauthenticated
	}
	return s.auth.AuthenticateRequest(r.Context(), r)
}

func (s *Server) authenticateDevice(r *http.Request) (Device, []byte, error) {
	deviceID := strings.TrimSpace(r.Header.Get(HeaderDeviceID))
	tsStr := strings.TrimSpace(r.Header.Get(HeaderTimestamp))
	sigStr := strings.TrimSpace(r.Header.Get(HeaderSignature))
	if deviceID == "" || tsStr == "" || sigStr == "" {
		return Device{}, nil, ErrDeviceAuthInvalid
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		return Device{}, nil, err
	}
	dev, err := s.store.GetDevice(r.Context(), deviceID)
	if err != nil {
		return Device{}, nil, ErrDeviceAuthInvalid
	}
	if dev.Revoked {
		return Device{}, nil, ErrDeviceRevoked
	}
	if err := VerifyDeviceSignature(r.Method, r.URL.Path, tsStr, sigStr, body, dev.Ed25519Pubkey, s.nowFn()); err != nil {
		return Device{}, nil, err
	}
	return dev, body, nil
}

func (s *Server) authenticateDeviceWS(r *http.Request) (Device, error) {
	deviceID := strings.TrimSpace(r.Header.Get(HeaderDeviceID))
	tsStr := strings.TrimSpace(r.Header.Get(HeaderTimestamp))
	sigStr := strings.TrimSpace(r.Header.Get(HeaderSignature))
	if deviceID == "" {
		deviceID = strings.TrimSpace(r.URL.Query().Get("device_id"))
		tsStr = strings.TrimSpace(r.URL.Query().Get("ts"))
		sigStr = strings.TrimSpace(r.URL.Query().Get("sig"))
	}
	if deviceID == "" || tsStr == "" || sigStr == "" {
		return Device{}, ErrDeviceAuthInvalid
	}
	dev, err := s.store.GetDevice(r.Context(), deviceID)
	if err != nil {
		return Device{}, ErrDeviceAuthInvalid
	}
	if dev.Revoked {
		return Device{}, ErrDeviceRevoked
	}
	if err := VerifyDeviceSignature(http.MethodGet, r.URL.Path, tsStr, sigStr, nil, dev.Ed25519Pubkey, s.nowFn()); err != nil {
		return Device{}, err
	}
	return dev, nil
}

type decoratedDevice struct {
	Device
	Online bool `json:"online"`
}

func (s *Server) decorateOnline(devices []Device) []decoratedDevice {
	s.peersMu.RLock()
	defer s.peersMu.RUnlock()
	out := make([]decoratedDevice, 0, len(devices))
	for _, d := range devices {
		_, online := s.peersByID[d.DeviceID]
		out = append(out, decoratedDevice{Device: d, Online: online})
	}
	return out
}

func sanitizeEndpoints(eps []string) []string {
	out := make([]string, 0, len(eps))
	seen := make(map[string]struct{}, len(eps))
	for _, e := range eps {
		e = strings.TrimSpace(e)
		if e == "" || len(e) > 256 {
			continue
		}
		if _, ok := seen[e]; ok {
			continue
		}
		seen[e] = struct{}{}
		out = append(out, e)
		if len(out) >= 16 {
			break
		}
	}
	return out
}

func extractClientIP(r *http.Request) string {
	if xff := r.Header.Get("X-Real-IP"); xff != "" {
		return strings.TrimSpace(xff)
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil && host != "" {
		return host
	}
	return r.RemoteAddr
}

func readJSON(r *http.Request, dst any) error {
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		return err
	}
	if len(bytes.TrimSpace(body)) == 0 {
		return nil
	}
	return json.Unmarshal(body, dst)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeAuthError(w http.ResponseWriter, err error) {
	if errors.Is(err, auth.ErrForbidden) {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusUnauthorized, map[string]any{"error": err.Error()})
}

func mustMarshal(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}
