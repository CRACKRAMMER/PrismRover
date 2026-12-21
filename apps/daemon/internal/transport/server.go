package transport

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/prism-rover/prover/apps/daemon/internal/platform"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/prism-rover/prover/apps/daemon/internal/agent"
	"github.com/prism-rover/prover/apps/daemon/internal/config"
	"github.com/prism-rover/prover/apps/daemon/internal/git"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/pty"
	"github.com/prism-rover/prover/apps/daemon/internal/ssh"
	"github.com/prism-rover/prover/apps/daemon/internal/store"
)

// ServerConfig configures the PrismRover HTTP + WebSocket JSON-RPC 2.0 server.
type ServerConfig struct {
	Config    *config.Config
	Store     *store.Store
	PTY       *pty.Manager
	Bus       *EventBus
	SSH       *ssh.Manager
	Git       *git.Manager
	Agent     *agent.Manager
	Version   string
	Commit    string
	Mode      string // local | tailscale
	TsnetURL  string
	StartedAt time.Time
}

// Server serves the WebSocket JSON-RPC 2.0 control plane, health endpoints, and embedded Web UI.
type Server struct {
	controlMu sync.Mutex
	owners    map[string]*ClientConn
	cfg       *config.Config
	store     *store.Store
	ptyMgr    *pty.Manager
	bus       *EventBus
	sshMgr    *ssh.Manager
	gitMgr    *git.Manager
	agentMgr  *agent.Manager
	router    *Router
	mux       *http.ServeMux
	version   string
	commit    string
	mode      string
	startedAt time.Time

	mu                  sync.RWMutex
	tsnetURL            string
	p2pEnabled          bool
	dtlsFingerprint     string
	advertisedEndpoints []string
	conns               map[string]*ClientConn
}

// ClientConn represents a single authenticated WebSocket client connection.
type ClientConn struct {
	disconnect func()
	device     string
	role       func() string
	local      bool
	id         string
	ws         *websocket.Conn
	sendCh     chan []byte
	done       chan struct{}
	closeMu    sync.Once
	tsPeer     *TailscalePeerIdentity

	ptyMu    sync.Mutex
	ptyHooks map[string]func()
}

type postResponseKey struct{}

type postResponseCollector struct {
	mu    sync.Mutex
	funcs []func()
}

func (c *postResponseCollector) add(fn func()) {
	c.mu.Lock()
	c.funcs = append(c.funcs, fn)
	c.mu.Unlock()
}

func (c *postResponseCollector) runAll() {
	c.mu.Lock()
	fns := c.funcs
	c.funcs = nil
	c.mu.Unlock()
	for _, fn := range fns {
		fn()
	}
}

func deferAfterResponse(ctx context.Context, fn func()) {
	if col, ok := ctx.Value(postResponseKey{}).(*postResponseCollector); ok && col != nil {
		col.add(fn)
		return
	}
	fn()
}

// ID returns the unique connection identifier.
func (c *ClientConn) ID() string {
	return c.id
}

// TailscalePeer returns the verified Tailscale WhoIs identity if the connection arrived via tsnet.
func (c *ClientConn) TailscalePeer() (TailscalePeerIdentity, bool) {
	if c.tsPeer == nil || c.tsPeer.IsEmpty() {
		return TailscalePeerIdentity{}, false
	}
	return *c.tsPeer, true
}

// SendRaw enqueues a pre-encoded JSON frame for delivery on this WebSocket connection.
func (c *ClientConn) SendRaw(frame []byte) bool {
	select {
	case <-c.done:
		return false
	case c.sendCh <- frame:
		return true
	default:
		return false
	}
}

// SendJSON marshals v and enqueues it on this WebSocket connection.
func (c *ClientConn) SendJSON(v any) bool {
	raw, err := json.Marshal(v)
	if err != nil {
		return false
	}
	return c.SendRaw(raw)
}

// queueJSON applies backpressure to this connection's producers only. A full
// outbound queue must not silently drop a reply or stop a live terminal stream.
// Never call this with the server/ownership locks held.
func (c *ClientConn) queueJSON(ctx context.Context, v any) bool {
	frame, err := json.Marshal(v)
	if err != nil {
		return false
	}
	select {
	case <-ctx.Done():
		return false
	case <-c.done:
		return false
	case c.sendCh <- frame:
		return true
	}
}

func (c *ClientConn) trackPTY(sessionID string, detach func()) {
	c.ptyMu.Lock()
	defer c.ptyMu.Unlock()
	select {
	case <-c.done:
		detach()
		return
	default:
	}
	if prev, ok := c.ptyHooks[sessionID]; ok {
		prev()
	}
	c.ptyHooks[sessionID] = detach
}

func (c *ClientConn) detachPTY(sessionID string) bool {
	c.ptyMu.Lock()
	detach, ok := c.ptyHooks[sessionID]
	if ok {
		delete(c.ptyHooks, sessionID)
	}
	c.ptyMu.Unlock()
	if ok {
		detach()
	}
	return ok
}

func (c *ClientConn) detachAllPTYs() {
	c.ptyMu.Lock()
	hooks := c.ptyHooks
	c.ptyHooks = make(map[string]func())
	c.ptyMu.Unlock()
	for _, detach := range hooks {
		detach()
	}
}

// NewServer constructs the transport server and registers all Milestone 1 JSON-RPC methods.
func NewServer(sc ServerConfig) *Server {
	if sc.StartedAt.IsZero() {
		sc.StartedAt = time.Now().UTC()
	}
	if sc.Mode == "" {
		sc.Mode = "local"
	}
	if sc.Version == "" {
		sc.Version = "0.1.0-dev"
	}
	if sc.Commit == "" {
		sc.Commit = "dev"
	}

	s := &Server{
		cfg:       sc.Config,
		store:     sc.Store,
		ptyMgr:    sc.PTY,
		bus:       sc.Bus,
		sshMgr:    sc.SSH,
		gitMgr:    sc.Git,
		agentMgr:  sc.Agent,
		router:    NewRouter(),
		mux:       http.NewServeMux(),
		version:   sc.Version,
		commit:    sc.Commit,
		mode:      sc.Mode,
		tsnetURL:  sc.TsnetURL,
		startedAt: sc.StartedAt,
		conns:     make(map[string]*ClientConn),
	}

	s.registerCoreMethods()
	s.registerMilestone2Methods()
	s.mux.HandleFunc("/healthz", s.handleHealthz)
	s.mux.HandleFunc("/api/info", s.handleAPIInfo)
	s.mux.HandleFunc("/ws", s.handleWS)
	if s.sshMgr != nil && platform.Current.Features.RemoteAccess {
		s.mux.Handle(ssh.ProxyPathPrefix, s.sshMgr.ProxyHandler())
		s.mux.Handle(ssh.PreviewPathPrefix, s.sshMgr.PreviewHandler())
	}
	if s.agentMgr != nil && len(platform.Current.Tools) > 0 {
		s.RegisterMethod("extension.access", func(ctx context.Context, c *ClientConn, raw json.RawMessage) (any, error) {
			if !c.Local() || !c.canControl() || c.PairedID() != "" {
				return nil, protocol.NewRPCError(protocol.ErrCodePermissionDenied, "local owner required")
			}
			var p agent.AccessChange
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			return s.agentMgr.ExtensionAccess(ctx, p)
		})
		s.RegisterMethod("extension.call", func(ctx context.Context, c *ClientConn, raw json.RawMessage) (any, error) {
			if !c.Local() || !c.canControl() || c.PairedID() != "" {
				return nil, protocol.NewRPCError(protocol.ErrCodeInvalidParams, "local owner required")
			}
			var p agent.ExtensionCall
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			return s.agentMgr.ExtensionCall(ctx, p)
		})
	}
	if s.agentMgr != nil && platform.Current.Features.CodingAgents {
		s.mux.Handle("/internal/agent/hook", s.agentMgr.HookHandler())
	}
	s.mux.HandleFunc("/", s.handleRoot)
	return s
}

func (s *Server) handleRoot(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		http.NotFound(w, r)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"service":         "proverd",
		"protocolVersion": protocol.ProtocolVersion,
		"ws":              "/ws",
		"healthz":         "/healthz",
	})
}

// SetTsnetURL updates the advertised Tailscale HTTPS URL once tsnet comes online.
func (s *Server) SetTsnetURL(u string) {
	s.mu.Lock()
	s.tsnetURL = u
	if u != "" {
		s.mode = "tailscale"
	}
	s.mu.Unlock()
}

// SetP2PInfo configures P2P capability, pinned DTLS fingerprint, and advertised direct endpoints.
func (s *Server) SetP2PInfo(enabled bool, dtlsFingerprint string, advertisedEndpoints []string) {
	s.mu.Lock()
	s.p2pEnabled = enabled
	s.dtlsFingerprint = dtlsFingerprint
	s.advertisedEndpoints = append([]string(nil), advertisedEndpoints...)
	s.mu.Unlock()
}

// RegisterMethod allows higher-level subsystems (SSH, Git, Agent) to bind JSON-RPC methods.
func (s *Server) RegisterMethod(method string, fn HandlerFunc) {
	s.router.Register(method, fn)
}

// HandleHTTP mounts an additional HTTP handler pattern on the server's mux.
func (s *Server) HandleHTTP(pattern string, handler http.Handler) {
	s.mux.Handle(pattern, handler)
}

// AuthorizeToken validates Bearer header or ?token= query authentication against cfg.
func AuthorizeToken(cfg *config.Config, r *http.Request) bool {
	if cfg == nil || cfg.AuthDisabled || cfg.AuthToken == "" {
		return true
	}
	candidate := ""
	if auth := r.Header.Get("Authorization"); strings.HasPrefix(auth, "Bearer ") {
		candidate = strings.TrimSpace(strings.TrimPrefix(auth, "Bearer "))
	}
	if candidate == "" {
		candidate = r.URL.Query().Get("token")
	}
	if candidate == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(candidate), []byte(cfg.AuthToken)) == 1
}

// ServeHTTP implements http.Handler.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-PrismRover-Protocol", protocol.ProtocolVersion)
	s.mux.ServeHTTP(w, r)
}

// NodeInfo builds the current node metadata snapshot.
func (s *Server) NodeInfo() protocol.NodeInfo {
	hostname, _ := os.Hostname()
	if hostname == "" {
		hostname = s.cfg.NodeName
	}
	s.mu.RLock()
	mode := s.mode
	tsURL := s.tsnetURL
	p2pOn := s.p2pEnabled
	dtlsFP := s.dtlsFingerprint
	advEps := append([]string(nil), s.advertisedEndpoints...)
	s.mu.RUnlock()

	return protocol.NodeInfo{
		ID:                  s.cfg.NodeID,
		Name:                s.cfg.NodeName,
		Hostname:            hostname,
		OS:                  runtime.GOOS,
		Arch:                runtime.GOARCH,
		Version:             s.version,
		Commit:              s.commit,
		ProtocolVersion:     protocol.ProtocolVersion,
		Mode:                mode,
		ListenAddr:          s.cfg.ListenAddr,
		TsnetURL:            tsURL,
		DTLSFingerprint:     dtlsFP,
		AdvertisedEndpoints: advEps,
		StartedAt:           s.startedAt.Format(time.RFC3339),
		UptimeSec:           int64(time.Since(s.startedAt).Seconds()),
		Capabilities: protocol.NodeCapabilities{
			Tsnet:       true,
			SSH:         true,
			PTY:         true,
			GitWorktree: true,
			ACP:         true,
			P2P:         p2pOn,
			APIProfiles: true,
		},
	}
}

// NodeTelemetry collects current runtime and workload metrics.
func (s *Server) NodeTelemetry(ctx context.Context) protocol.NodeTelemetry {
	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)

	activeThreads, blockedThreads, _ := s.store.CountThreadsByStatus(ctx)
	pendingPerms, _ := s.store.CountPendingPermissions(ctx)
	worktrees, _ := s.store.CountWorktrees(ctx)

	return protocol.NodeTelemetry{
		NodeID:             s.cfg.NodeID,
		CPUPercent:         0,
		MemoryUsedBytes:    mem.Alloc,
		MemoryTotalBytes:   mem.Sys,
		Goroutines:         runtime.NumGoroutine(),
		ActivePTYs:         s.ptyMgr.ActiveCount(),
		ActiveThreads:      activeThreads,
		BlockedThreads:     blockedThreads,
		PendingPermissions: pendingPerms,
		WorktreeCount:      worktrees,
		CollectedAt:        time.Now().UTC().Format(time.RFC3339Nano),
	}
}

func (s *Server) handleHealthz(w http.ResponseWriter, r *http.Request) {
	info := s.NodeInfo()
	tel := s.NodeTelemetry(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"node":      info,
		"telemetry": tel,
		"mode":      info.Mode,
	})
}

func (s *Server) handleAPIInfo(w http.ResponseWriter, r *http.Request) {
	if !s.authorizeRequest(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "unauthorized"})
		return
	}
	if peer, ok := TailscalePeerFromContext(r.Context()); ok {
		if user := peer.EffectiveUser(); user != "" {
			w.Header().Set(HeaderTailscaleUser, user)
		}
		if peer.NodeName != "" {
			w.Header().Set(HeaderTailscaleNode, peer.NodeName)
		}
	}
	writeJSON(w, http.StatusOK, s.NodeInfo())
}

func (s *Server) authorizeRequest(r *http.Request) bool {
	return AuthorizeToken(s.cfg, r)
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	if !s.authorizeRequest(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	s.serveSocket(w, r, "", nil)
}

// ServeDevice is called only after authentication by the dedicated TLS listener.
func (s *Server) ServeDevice(w http.ResponseWriter, r *http.Request, id string, role func() string) {
	s.serveSocket(w, r, id, role)
}
func (s *Server) serveSocket(w http.ResponseWriter, r *http.Request, device string, role func() string) {
	acceptOpts := &websocket.AcceptOptions{
		CompressionMode: websocket.CompressionContextTakeover,
	}
	if len(s.cfg.AllowedOrigins) > 0 {
		acceptOpts.OriginPatterns = s.cfg.AllowedOrigins
	} else {
		// Multi-node PWA, Tauri desktop/Android, and Tailscale origins are authorized via token.
		acceptOpts.InsecureSkipVerify = true
	}

	ws, err := websocket.Accept(w, r, acceptOpts)
	if err != nil {
		return
	}
	// Allow large file reads / diff patches / 2 MiB PTY snapshots over WebSocket.
	ws.SetReadLimit(16 * 1024 * 1024)

	var tsPeer *TailscalePeerIdentity
	if peer, ok := TailscalePeerFromContext(r.Context()); ok {
		peerCopy := peer
		tsPeer = &peerCopy
	}

	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	conn := &ClientConn{
		device: device, role: role,
		local:    role == nil && net.ParseIP(host).IsLoopback() && tsPeer == nil,
		id:       newClientID(),
		ws:       ws,
		sendCh:   make(chan []byte, 256),
		done:     make(chan struct{}),
		tsPeer:   tsPeer,
		ptyHooks: make(map[string]func()),
	}

	s.mu.Lock()
	s.conns[conn.id] = conn
	s.mu.Unlock()

	defer s.releaseControls(conn)
	// Engine workers are RPC peers only. Keep private thread events and
	// high-volume output out of both current and standby workers.
	var busCh <-chan protocol.Notification
	busUnsub := func() {}
	if !conn.Local() || r.Header.Get("X-Rover-Engine") != "1" {
		busCh, busUnsub = s.bus.Subscribe(conn.id, 128)
	}

	ctx, cancel := context.WithCancel(r.Context())
	defer func() {
		cancel()
		busUnsub()
		conn.closeMu.Do(func() { close(conn.done) })
		conn.detachAllPTYs()
		s.mu.Lock()
		delete(s.conns, conn.id)
		s.mu.Unlock()
		_ = ws.Close(websocket.StatusNormalClosure, "closed")
	}()

	if role != nil && role() == "" {
		return
	}
	// Start the writer before replay. A single replay page is larger than the
	// outbound queue. Waiting for a writer afterwards would deadlock here.
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case frame := <-conn.sendCh:
				writeCtx, writeCancel := context.WithTimeout(ctx, 15*time.Second)
				err := ws.Write(writeCtx, websocket.MessageText, frame)
				writeCancel()
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()

	// Subscribe first, then replay to a fixed high-water mark and filter any
	// overlap with the live stream. New writes must not extend replay forever.
	var replayed int64
	if rawLast := r.URL.Query().Get("lastEventId"); rawLast != "" {
		if lastID, parseErr := strconv.ParseInt(rawLast, 10, 64); parseErr == nil && lastID >= 0 {
			latest, err := s.store.LatestEventID(ctx)
			if err != nil {
				return
			}
			replayed = min(lastID, latest)
			for replayed < latest {
				before := replayed
				missed, _, err := s.store.ListEventsAfter(ctx, replayed, 500)
				if err != nil || len(missed) == 0 {
					return
				}
				for _, ev := range missed {
					if ev.EventID > latest {
						break
					}
					if !conn.queueJSON(ctx, protocol.Notification{
						JSONRPC:   protocol.JSONRPCVersion,
						Method:    ev.Method,
						Params:    ev.Payload,
						EventID:   ev.EventID,
						Timestamp: ev.CreatedAt,
					}) {
						return
					}
					replayed = ev.EventID
				}
				if replayed == before {
					return
				}
			}
		}
	}

	// Forward durable & ephemeral EventBus notifications to this client's outbound queue.
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case notif, ok := <-busCh:
				if !ok {
					cancel()
					return
				}
				if notif.EventID > 0 && notif.EventID <= replayed {
					continue
				}
				if !conn.queueJSON(ctx, notif) {
					cancel()
					return
				}
			}
		}
	}()

	// Main read loop: dispatches incoming JSON-RPC 2.0 requests.
	for {
		_, data, err := ws.Read(ctx)
		if err != nil {
			return
		}
		dispatch := func(payload []byte) {
			col := &postResponseCollector{}
			reqCtx := context.WithValue(ctx, postResponseKey{}, col)
			resp := s.router.Dispatch(reqCtx, conn, payload)
			if resp != nil && !conn.queueJSON(ctx, resp) {
				cancel()
				return
			}
			col.runAll()
		}
		// Keep PTY attach/detach, writes and control changes in wire order.
		var header struct{ Method string }
		if json.Unmarshal(data, &header) == nil && strings.HasPrefix(header.Method, "pty.") {
			dispatch(data)
		} else {
			go dispatch(data)
		}
	}
}

func (s *Server) registerCoreMethods() {
	// --- Sync / Catch-Up ---
	s.router.Register(protocol.MethodSyncHello, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
		var p protocol.SyncHelloParams
		if err := DecodeParams(raw, &p); err != nil {
			return nil, err
		}
		latest, err := s.store.LatestEventID(ctx)
		if err != nil {
			return nil, err
		}
		var missed []protocol.StoredEvent
		truncated := false
		if p.LastEventID > 0 {
			missed, truncated, err = s.store.ListEventsAfter(ctx, p.LastEventID, 500)
			if err != nil {
				return nil, err
			}
		} else {
			missed = []protocol.StoredEvent{}
		}
		return protocol.SyncHelloResult{
			Node:          s.NodeInfo(),
			LatestEventID: latest,
			MissedEvents:  missed,
			Truncated:     truncated,
		}, nil
	})

	s.router.Register(protocol.MethodSyncReplay, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
		var p protocol.SyncReplayParams
		if err := DecodeParams(raw, &p); err != nil {
			return nil, err
		}
		events, hasMore, err := s.store.ListEventsAfter(ctx, p.LastEventID, p.Limit)
		if err != nil {
			return nil, err
		}
		latest, err := s.store.LatestEventID(ctx)
		if err != nil {
			return nil, err
		}
		return protocol.SyncReplayResult{
			Events:        events,
			LatestEventID: latest,
			HasMore:       hasMore,
		}, nil
	})

	// --- Node & Telemetry ---
	s.router.Register(protocol.MethodNodeInfo, func(_ context.Context, _ *ClientConn, _ json.RawMessage) (any, error) {
		return s.NodeInfo(), nil
	})

	s.router.Register(protocol.MethodNodeTelemetry, func(ctx context.Context, _ *ClientConn, _ json.RawMessage) (any, error) {
		return s.NodeTelemetry(ctx), nil
	})

	// --- Persistent PTY ---
	s.router.Register(protocol.MethodPTYCreate, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
		var p protocol.PTYCreateParams
		if err := DecodeParams(raw, &p); err != nil {
			return nil, err
		}
		// Route non-local targetId through lightweight raw SSH PTY bridge when SSH manager is active.
		if p.TargetID != "" && p.TargetID != "local" && p.TargetID != s.cfg.NodeID && s.sshMgr != nil {
			cols := p.Cols
			if cols <= 0 {
				cols = 120
			}
			rows := p.Rows
			if rows <= 0 {
				rows = 36
			}
			cmdStr := strings.TrimSpace(p.Shell)
			if cmdStr != "" && len(p.Args) > 0 {
				cmdStr = cmdStr + " " + strings.Join(p.Args, " ")
			}
			rpty, err := s.sshMgr.OpenSSHPTY(ctx, p.TargetID, cols, rows, cmdStr)
			if err != nil {
				var rpcErr *protocol.RPCError
				if errors.As(err, &rpcErr) {
					return nil, rpcErr
				}
				return nil, protocol.NewRPCError(protocol.ErrCodeSSHError, err.Error())
			}
			sess, err := s.ptyMgr.CreateCustom(pty.CreateOptions{
				WorktreeID: p.WorktreeID,
				TargetID:   p.TargetID,
				Title:      p.Title,
				Shell:      p.Shell,
				Cwd:        p.Cwd,
				Cols:       cols,
				Rows:       rows,
			}, rpty)
			if err != nil {
				_ = rpty.Close()
				return nil, protocol.NewRPCError(protocol.ErrCodePTYError, err.Error())
			}
			return protocol.PTYCreateResult{Session: sess.Metadata()}, nil
		}
		if p.Cwd == "" && p.WorktreeID != "" && s.gitMgr != nil {
			wt, err := s.gitMgr.GetWorktree(ctx, p.WorktreeID)
			if err != nil {
				return nil, err
			}
			p.Cwd = wt.Path
		}
		sess, err := s.ptyMgr.Create(pty.CreateOptions{
			WorktreeID: p.WorktreeID,
			TargetID:   p.TargetID,
			Title:      p.Title,
			Shell:      p.Shell,
			Args:       p.Args,
			Cwd:        p.Cwd,
			Env:        p.Env,
			Cols:       p.Cols,
			Rows:       p.Rows,
		})
		if err != nil {
			return nil, protocol.NewRPCError(protocol.ErrCodePTYError, err.Error())
		}
		return protocol.PTYCreateResult{Session: sess.Metadata()}, nil
	})

	s.router.Register(protocol.MethodPTYList, func(_ context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
		var p protocol.PTYListParams
		if err := DecodeParams(raw, &p); err != nil {
			return nil, err
		}
		return protocol.PTYListResult{Sessions: s.ptyMgr.List(p.WorktreeID)}, nil
	})

	s.registerControl()
	s.router.Register(protocol.MethodPTYAttach, func(ctx context.Context, conn *ClientConn, raw json.RawMessage) (any, error) {
		var p protocol.PTYAttachParams
		if err := DecodeParams(raw, &p); err != nil {
			return nil, err
		}
		if p.SessionID == "" {
			return nil, protocol.NewRPCError(protocol.ErrCodeInvalidParams, "sessionId is required")
		}
		att, err := s.ptyMgr.Attach(p.SessionID, conn.id, p.SinceSeq)
		if err != nil {
			if errors.Is(err, pty.ErrSessionNotFound) {
				return nil, protocol.NewRPCError(protocol.ErrCodeNotFound, err.Error())
			}
			return nil, protocol.NewRPCError(protocol.ErrCodePTYError, err.Error())
		}
		conn.trackPTY(p.SessionID, att.Detach)

		// Start live stream forwarding strictly AFTER the attach response is enqueued,
		// guaranteeing clients receive the replay snapshot before live incremental output.
		deferAfterResponse(ctx, func() {
			go func() {
				for chunk := range att.Stream {
					notif := protocol.Notification{
						JSONRPC: protocol.JSONRPCVersion,
						Method:  protocol.EventPTYOutput,
						Params: protocol.PTYOutputNotification{
							SessionID:  chunk.SessionID,
							DataBase64: base64.StdEncoding.EncodeToString(chunk.Data),
							Seq:        chunk.Seq,
						},
						Timestamp: time.Now().UTC().Format(time.RFC3339Nano),
					}
					if !conn.queueJSON(ctx, notif) {
						return
					}
				}
			}()
		})

		return protocol.PTYAttachResult{Controlling: s.acquire(conn, p.SessionID, false),
			Session:        att.Session,
			SnapshotBase64: base64.StdEncoding.EncodeToString(att.Snapshot),
			Seq:            att.Seq,
			DroppedBytes:   att.DroppedBytes,
		}, nil
	})

	s.router.Register(protocol.MethodPTYDetach, func(_ context.Context, conn *ClientConn, raw json.RawMessage) (any, error) {
		var p protocol.PTYDetachParams
		if err := DecodeParams(raw, &p); err != nil {
			return nil, err
		}
		s.releaseControl(conn, p.SessionID)
		return protocol.PTYDetachResult{Detached: conn.detachPTY(p.SessionID)}, nil
	})

	s.router.Register(protocol.MethodPTYInput, func(_ context.Context, conn *ClientConn, raw json.RawMessage) (any, error) {
		var p protocol.PTYInputParams
		if err := DecodeParams(raw, &p); err != nil {
			return nil, err
		}
		if p.SessionID == "" {
			return nil, protocol.NewRPCError(protocol.ErrCodeInvalidParams, "sessionId is required")
		}
		var payload []byte
		if p.DataBase64 != "" {
			var err error
			payload, err = base64.StdEncoding.DecodeString(p.DataBase64)
			if err != nil {
				return nil, protocol.NewRPCError(protocol.ErrCodeInvalidParams, "invalid dataBase64: "+err.Error())
			}
		} else {
			payload = []byte(p.Data)
		}
		s.controlMu.Lock()
		defer s.controlMu.Unlock()
		if s.owners[p.SessionID] != conn || !conn.canControl() {
			return nil, protocol.NewRPCError(protocol.ErrCodePermissionDenied, "take terminal control first")
		}
		n, err := s.ptyMgr.WriteUser(p.SessionID, payload)
		if err != nil {
			if errors.Is(err, pty.ErrSessionNotFound) {
				return nil, protocol.NewRPCError(protocol.ErrCodeNotFound, err.Error())
			}
			return nil, protocol.NewRPCError(protocol.ErrCodePTYError, err.Error())
		}
		return protocol.PTYInputResult{BytesWritten: n}, nil
	})

	s.router.Register(protocol.MethodPTYResize, func(_ context.Context, conn *ClientConn, raw json.RawMessage) (any, error) {
		var p protocol.PTYResizeParams
		if err := DecodeParams(raw, &p); err != nil {
			return nil, err
		}
		if p.SessionID == "" || p.Cols <= 0 || p.Rows <= 0 {
			return nil, protocol.NewRPCError(protocol.ErrCodeInvalidParams, "sessionId, cols (>0), and rows (>0) are required")
		}
		s.controlMu.Lock()
		defer s.controlMu.Unlock()
		if s.owners[p.SessionID] != conn || !conn.canControl() {
			return nil, protocol.NewRPCError(protocol.ErrCodePermissionDenied, "take terminal control first")
		}
		if err := s.ptyMgr.Resize(p.SessionID, p.Cols, p.Rows); err != nil {
			if errors.Is(err, pty.ErrSessionNotFound) {
				return nil, protocol.NewRPCError(protocol.ErrCodeNotFound, err.Error())
			}
			return nil, protocol.NewRPCError(protocol.ErrCodePTYError, err.Error())
		}
		return protocol.PTYResizeResult{Cols: p.Cols, Rows: p.Rows}, nil
	})

	s.router.Register(protocol.MethodPTYKill, func(_ context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
		var p protocol.PTYKillParams
		if err := DecodeParams(raw, &p); err != nil {
			return nil, err
		}
		if p.SessionID == "" {
			return nil, protocol.NewRPCError(protocol.ErrCodeInvalidParams, "sessionId is required")
		}
		if err := s.ptyMgr.Kill(p.SessionID, p.Signal); err != nil {
			if errors.Is(err, pty.ErrSessionNotFound) {
				return nil, protocol.NewRPCError(protocol.ErrCodeNotFound, err.Error())
			}
			return nil, protocol.NewRPCError(protocol.ErrCodePTYError, err.Error())
		}
		return protocol.PTYKillResult{Killed: true}, nil
	})

	// --- Store-backed Repository / Worktree / SSH Target / Thread / Permission Queries ---
	s.router.Register(protocol.MethodRepoList, func(ctx context.Context, _ *ClientConn, _ json.RawMessage) (any, error) {
		repos, err := s.store.ListRepositories(ctx)
		if err != nil {
			return nil, err
		}
		for i := range repos {
			if pc, err := config.LoadProjectConfig(repos[i].Path); err == nil && pc != nil {
				repos[i].Config = pc
			}
		}
		return protocol.RepoListResult{Repositories: repos}, nil
	})

	s.router.Register(protocol.MethodRepoAdd, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
		var p protocol.RepoAddParams
		if err := DecodeParams(raw, &p); err != nil {
			return nil, err
		}
		if p.Path == "" {
			return nil, protocol.NewRPCError(protocol.ErrCodeInvalidParams, "path is required")
		}
		absPath, err := filepath.Abs(p.Path)
		if err != nil {
			return nil, protocol.NewRPCError(protocol.ErrCodeInvalidParams, err.Error())
		}
		info, err := os.Stat(absPath)
		if err != nil || !info.IsDir() {
			return nil, protocol.NewRPCError(protocol.ErrCodeNotFound, fmt.Sprintf("directory does not exist: %s", absPath))
		}
		name := p.Name
		if name == "" {
			name = filepath.Base(absPath)
		}
		repo := protocol.Repository{
			ID:            "repo_" + shortRandHex(6),
			Name:          name,
			Path:          absPath,
			DefaultBranch: "main",
			AddedAt:       time.Now().UTC().Format(time.RFC3339Nano),
		}
		if err := s.store.UpsertRepository(ctx, repo); err != nil {
			return nil, err
		}
		if pc, err := config.LoadProjectConfig(absPath); err == nil && pc != nil {
			repo.Config = pc
		}
		return protocol.RepoAddResult{Repository: repo}, nil
	})

	s.router.Register(protocol.MethodRepoRemove, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
		var p protocol.RepoRemoveParams
		if err := DecodeParams(raw, &p); err != nil {
			return nil, err
		}
		removed, err := s.store.DeleteRepository(ctx, p.ID)
		if err != nil {
			return nil, err
		}
		return protocol.RepoRemoveResult{Removed: removed}, nil
	})

	s.router.Register(protocol.MethodWorktreeList, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
		var p protocol.WorktreeListParams
		if err := DecodeParams(raw, &p); err != nil {
			return nil, err
		}
		wts, err := s.store.ListWorktrees(ctx, p.RepoID)
		if err != nil {
			return nil, err
		}
		return protocol.WorktreeListResult{Worktrees: wts}, nil
	})

	s.router.Register(protocol.MethodSSHListTargets, func(ctx context.Context, _ *ClientConn, _ json.RawMessage) (any, error) {
		targets, err := s.store.ListSSHTargets(ctx)
		if err != nil {
			return nil, err
		}
		return protocol.SSHListTargetsResult{Targets: targets}, nil
	})

	s.router.Register(protocol.MethodSSHUpsertTarget, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
		var p protocol.SSHUpsertTargetParams
		if err := DecodeParams(raw, &p); err != nil {
			return nil, err
		}
		if p.Host == "" || p.Hostname == "" {
			return nil, protocol.NewRPCError(protocol.ErrCodeInvalidParams, "host and hostname are required")
		}
		id := p.ID
		if id == "" {
			id = "ssh_" + shortRandHex(6)
		}
		name := p.Name
		if name == "" {
			name = p.Host
		}
		port := p.Port
		if port <= 0 {
			port = 22
		}
		target := protocol.SSHTargetConfig{
			ID:            id,
			Name:          name,
			Host:          p.Host,
			Hostname:      p.Hostname,
			User:          p.User,
			Port:          port,
			IdentityFile:  p.IdentityFile,
			ProxyJump:     p.ProxyJump,
			ControlMaster: p.ControlMaster,
			AutoBootstrap: p.AutoBootstrap,
			RemoteBinPath: p.RemoteBinPath,
			Source:        "manual",
			Status:        "offline",
			UpdatedAt:     time.Now().UTC().Format(time.RFC3339Nano),
		}
		if err := s.store.UpsertSSHTarget(ctx, target); err != nil {
			return nil, err
		}
		return protocol.SSHUpsertTargetResult{Target: target}, nil
	})

	s.router.Register(protocol.MethodSSHDeleteTarget, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
		var p protocol.SSHDeleteTargetParams
		if err := DecodeParams(raw, &p); err != nil {
			return nil, err
		}
		deleted, err := s.store.DeleteSSHTarget(ctx, p.ID)
		if err != nil {
			return nil, err
		}
		return protocol.SSHDeleteTargetResult{Deleted: deleted}, nil
	})

	s.router.Register(protocol.MethodThreadList, func(ctx context.Context, c *ClientConn, raw json.RawMessage) (any, error) {
		var p protocol.ThreadListParams
		if err := DecodeParams(raw, &p); err != nil {
			return nil, err
		}
		threads, err := s.store.ListThreads(ctx, p.WorktreeID, p.RepoID)
		if err != nil {
			return nil, err
		}
		return map[string]any{"threads": threads}, nil
	})

	s.router.Register(protocol.MethodThreadEvents, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
		var p protocol.ThreadEventsParams
		if err := DecodeParams(raw, &p); err != nil {
			return nil, err
		}
		events, err := s.store.ListThreadEvents(ctx, p.ThreadID, p.AfterEventID, p.Limit)
		if err != nil {
			return nil, err
		}
		return protocol.ThreadEventsResult{Events: events}, nil
	})

	s.router.Register(protocol.MethodPermissionList, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
		var p protocol.PermissionListParams
		if err := DecodeParams(raw, &p); err != nil {
			return nil, err
		}
		perms, err := s.store.ListPermissions(ctx, p.ThreadID, p.Status)
		if err != nil {
			return nil, err
		}
		return protocol.PermissionListResult{Permissions: perms}, nil
	})
}

func (s *Server) registerMilestone2Methods() {
	// --- SSH & Port Forwarding ---
	if s.sshMgr != nil {
		s.router.Register(protocol.MethodSSHListTargets, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p struct {
				IncludeConfig *bool `json:"includeConfig"`
			}
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			includeConfig := true
			if p.IncludeConfig != nil {
				includeConfig = *p.IncludeConfig
			}
			targets, err := s.sshMgr.ListTargets(ctx, includeConfig)
			if err != nil {
				return nil, err
			}
			if targets == nil {
				targets = []protocol.SSHTargetConfig{}
			}
			return protocol.SSHListTargetsResult{Targets: targets}, nil
		})

		s.router.Register(protocol.MethodSSHDeleteTarget, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.SSHDeleteTargetParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			s.sshMgr.CloseForwardsForTarget(p.ID)
			s.sshMgr.Disconnect(p.ID)
			deleted, err := s.store.DeleteSSHTarget(ctx, p.ID)
			if err != nil {
				return nil, err
			}
			return protocol.SSHDeleteTargetResult{Deleted: deleted}, nil
		})

		s.router.Register(protocol.MethodSSHConnect, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.SSHConnectParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			return s.sshMgr.Connect(ctx, p)
		})

		s.router.Register(protocol.MethodSSHBootstrap, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.SSHBootstrapParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			return s.sshMgr.Bootstrap(ctx, p)
		})

		s.router.Register(protocol.MethodSSHManageRemote, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.SSHManageRemoteParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			return s.sshMgr.ManageRemote(ctx, p)
		})

		s.router.Register(protocol.MethodPortForward, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.PortForwardParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			return s.sshMgr.ForwardPort(ctx, p)
		})

		s.router.Register(protocol.MethodPortList, func(_ context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.PortListParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			forwards := s.sshMgr.ListForwards(p.WorktreeID, p.TargetID)
			if forwards == nil {
				forwards = []protocol.PortForward{}
			}
			return protocol.PortListResult{Forwards: forwards}, nil
		})

		s.router.Register(protocol.MethodPortUnforward, func(_ context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.PortUnforwardParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			if p.ID == "" {
				return nil, protocol.NewRPCError(protocol.ErrCodeInvalidParams, "id is required")
			}
			return protocol.PortUnforwardResult{Closed: s.sshMgr.CloseForward(p.ID)}, nil
		})
	}

	// --- Repository, Worktree, Git Review, Filesystem & Checkpoints ---
	if s.gitMgr != nil {
		s.router.Register(protocol.MethodRepoList, func(ctx context.Context, _ *ClientConn, _ json.RawMessage) (any, error) {
			repos, err := s.gitMgr.ListRepositories(ctx)
			if err != nil {
				return nil, err
			}
			if repos == nil {
				repos = []protocol.Repository{}
			}
			return protocol.RepoListResult{Repositories: repos}, nil
		})

		s.router.Register(protocol.MethodRepoAdd, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.RepoAddParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			repo, err := s.gitMgr.OpenWorkspace(ctx, p.Path, p.Name, p.Kind)
			if err != nil {
				return nil, err
			}
			// A linked checkout registers its main repository. Keep the exact
			// selected root so a folder link never silently points to main.
			selected, _ := filepath.EvalSymlinks(p.Path)
			return protocol.RepoAddResult{Repository: repo, SelectedPath: selected}, nil
		})

		s.router.Register(protocol.MethodRepoRemove, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.RepoRemoveParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			if wts, err := s.store.ListWorktrees(ctx, p.ID); err == nil {
				for _, wt := range wts {
					s.gitMgr.UnwatchWorktree(wt.ID)
				}
			}
			removed, err := s.store.DeleteRepository(ctx, p.ID)
			if err != nil {
				return nil, err
			}
			return protocol.RepoRemoveResult{Removed: removed}, nil
		})

		s.router.Register("worktree.linkFolder", func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p struct {
				protocol.FolderLink
				Remove bool `json:"remove"`
			}
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			if err := s.store.ChangeFolder(ctx, p.FolderLink, p.Remove); err != nil {
				return nil, protocol.NewRPCError(protocol.ErrCodeInvalidParams, err.Error())
			}
			if s.bus != nil {
				s.bus.PublishEphemeral("folders.changed", struct{}{})
			}
			return struct{}{}, nil
		})
		s.router.Register(protocol.MethodWorktreeCreate, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.WorktreeCreateParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			res, err := s.gitMgr.CreateWorktree(ctx, p)
			if err != nil {
				return nil, err
			}
			_ = s.gitMgr.WatchWorktree(ctx, res.Worktree.ID)
			return res, nil
		})

		s.router.Register(protocol.MethodWorktreeList, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.WorktreeListParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			wts, err := s.gitMgr.ListWorktrees(ctx, p.RepoID)
			if err != nil {
				return nil, err
			}
			if wts == nil {
				wts = []protocol.Worktree{}
			}
			links, err := s.store.FolderLinks(ctx, p.RepoID)
			if err != nil {
				return nil, err
			}
			return protocol.WorktreeListResult{Worktrees: wts, FolderLinks: links}, nil
		})

		s.router.Register(protocol.MethodWorktreeRemove, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.WorktreeRemoveParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			removed, err := s.gitMgr.RemoveWorktree(ctx, p)
			if err != nil {
				return nil, err
			}
			return protocol.WorktreeRemoveResult{Removed: removed}, nil
		})

		s.router.Register(protocol.MethodGitStatus, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.GitStatusParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			return s.gitMgr.Status(ctx, p.WorktreeID)
		})

		s.router.Register(protocol.MethodGitDiff, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.GitDiffParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			return s.gitMgr.Diff(ctx, p)
		})

		s.router.Register(protocol.MethodGitStage, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.GitStageParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			return s.gitMgr.Stage(ctx, p)
		})

		s.router.Register(protocol.MethodGitUnstage, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.GitUnstageParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			return s.gitMgr.Unstage(ctx, p)
		})

		s.router.Register("git.operation", func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p struct{ OperationID string }
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			return s.gitMgr.Operation(ctx, p.OperationID)
		})
		s.router.Register(protocol.MethodGitCommit, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.GitCommitParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			return s.gitMgr.RunOperation(ctx, p.OperationID, p, func(run context.Context) (any, error) { return s.gitMgr.Commit(run, p) })
		})

		s.router.Register(protocol.MethodGitDraftCommit, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.GitDraftCommitParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			return s.gitMgr.DraftCommit(ctx, p)
		})

		s.router.Register(protocol.MethodGitPush, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.GitPushParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			return s.gitMgr.RunOperation(ctx, p.OperationID, p, func(run context.Context) (any, error) { return s.gitMgr.Push(run, p) })
		})

		s.router.Register(protocol.MethodFSListTree, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.FSListTreeParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			entries, err := s.gitMgr.ListTree(ctx, p.WorktreeID, p.Path)
			if err != nil {
				return nil, err
			}
			if entries == nil {
				entries = []protocol.FileEntry{}
			}
			return protocol.FSListTreeResult{Entries: entries}, nil
		})

		s.router.Register(protocol.MethodFSSearchFiles, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.FSSearchFilesParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			files, err := s.gitMgr.SearchFiles(ctx, p.WorktreeID, p.Query, p.Limit)
			if err != nil {
				return nil, err
			}
			if files == nil {
				files = []protocol.FSSearchFileItem{}
			}
			return protocol.FSSearchFilesResult{Files: files}, nil
		})

		s.router.Register(protocol.MethodFSReadFile, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.FSReadFileParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			return s.gitMgr.ReadFile(ctx, p.WorktreeID, p.Path)
		})

		s.router.Register(protocol.MethodFSCreateFile, func(ctx context.Context, c *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.FSWriteFileParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			return s.gitMgr.SaveDocument(ctx, p, true, c.canControl)
		})
		s.router.Register(protocol.MethodFSWriteFile, func(ctx context.Context, c *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.FSWriteFileParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			return s.gitMgr.SaveDocument(ctx, p, false, c.canControl)
		})

		s.router.Register(protocol.MethodCheckpointList, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.CheckpointListParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			cps, err := s.gitMgr.ListCheckpoints(ctx, p.ThreadID)
			if err != nil {
				return nil, err
			}
			if cps == nil {
				cps = []protocol.Checkpoint{}
			}
			return protocol.CheckpointListResult{Checkpoints: cps}, nil
		})

		s.router.Register(protocol.MethodCheckpointDiff, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.CheckpointDiffParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			return s.gitMgr.DiffCheckpoint(ctx, p.CheckpointID)
		})

		s.router.Register("checkpoint.preview", func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.CheckpointRollbackParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			return s.gitMgr.PreviewRollback(ctx, p.CheckpointID)
		})
		s.router.Register(protocol.MethodCheckpointRollback, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.CheckpointRollbackParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			if s.agentMgr == nil {
				return s.gitMgr.RollbackCheckpoint(ctx, p)
			}
			cp, err := s.gitMgr.GetCheckpoint(ctx, p.CheckpointID)
			if err != nil {
				return nil, err
			}
			return s.agentMgr.Restore(ctx, cp, p.TruncateConversation, func() (protocol.CheckpointRollbackResult, error) {
				return s.gitMgr.RollbackCheckpoint(ctx, p)
			})
		})
	}

	// --- Multi-Agent Threads, Inline Review & Permissions ---
	if s.agentMgr != nil {
		s.router.Register(protocol.MethodThreadFork, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p struct {
				ThreadID  string `json:"threadId"`
				MessageID string `json:"messageId"`
			}
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			th, err := s.agentMgr.ForkThread(ctx, p.ThreadID, p.MessageID)
			if err != nil {
				return nil, agent.ToRPCError(err)
			}
			return protocol.ThreadCreateResult{Thread: th}, nil
		})

		s.router.Register(protocol.MethodThreadCreate, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.ThreadCreateParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			th, err := s.agentMgr.CreateThread(ctx, p)
			if err != nil {
				return nil, agent.ToRPCError(err)
			}
			return protocol.ThreadCreateResult{Thread: th}, nil
		})

		s.router.Register("reference.preview", func(ctx context.Context, c *ClientConn, raw json.RawMessage) (any, error) {
			var p agent.ReferenceRequest
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			res, err := s.agentMgr.Reference(ctx, p)
			if err != nil {
				return nil, agent.ToRPCError(err)
			}
			return res, nil
		})
		s.router.Register("desk.edit", func(ctx context.Context, c *ClientConn, raw json.RawMessage) (any, error) {
			var p agent.DeskEdit
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			if p.Action == "finish" || p.Action == "expire" || !c.canControl() {
				return nil, protocol.NewRPCError(protocol.ErrCodePermissionDenied, "control required")
			}
			if err := s.agentMgr.EditDesk(ctx, p, c.Local()); err != nil {
				return nil, agent.ToRPCError(err)
			}
			return map[string]bool{"ok": true}, nil
		})
		s.router.Register(protocol.MethodThreadList, func(ctx context.Context, c *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.ThreadListParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			threads, err := s.agentMgr.ListThreads(ctx, p.WorktreeID, p.RepoID)
			if err != nil {
				return nil, agent.ToRPCError(err)
			}
			if threads == nil {
				threads = []protocol.Thread{}
			}
			return map[string]any{"threads": threads, "desk": s.agentMgr.DeskSnapshot(c.Local(), c.canControl())}, nil
		})

		s.router.Register(protocol.MethodThreadGet, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.ThreadGetParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			res, err := s.agentMgr.GetThread(ctx, p.ThreadID)
			if err != nil {
				return nil, agent.ToRPCError(err)
			}
			return res, nil
		})

		s.router.Register(protocol.MethodThreadEvents, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.ThreadEventsParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			events, err := s.agentMgr.ListThreadEvents(ctx, p)
			if err != nil {
				return nil, agent.ToRPCError(err)
			}
			if events == nil {
				events = []protocol.ThreadEvent{}
			}
			return protocol.ThreadEventsResult{Events: events}, nil
		})

		s.router.Register(protocol.MethodThreadPrompt, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.ThreadPromptParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			res, err := s.agentMgr.SendPrompt(ctx, p)
			if err != nil {
				return nil, agent.ToRPCError(err)
			}
			return res, nil
		})

		s.router.Register(protocol.MethodThreadCancel, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.ThreadCancelParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			cancelled, err := s.agentMgr.CancelThread(ctx, p.ThreadID)
			if err != nil {
				return nil, agent.ToRPCError(err)
			}
			return protocol.ThreadCancelResult{Cancelled: cancelled}, nil
		})

		s.router.Register(protocol.MethodThreadSetViewMode, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.ThreadSetViewModeParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			res, err := s.agentMgr.SetViewMode(ctx, p.ThreadID, p.ViewMode)
			if err != nil {
				return nil, agent.ToRPCError(err)
			}
			return res, nil
		})

		s.router.Register(protocol.MethodThreadSetPolicy, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.ThreadSetPolicyParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			res, err := s.agentMgr.SetPolicy(ctx, p.ThreadID, p.Policy)
			if err != nil {
				return nil, agent.ToRPCError(err)
			}
			return res, nil
		})

		s.router.Register(protocol.MethodThreadRestart, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.ThreadRestartParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			preserve := true
			if p.PreserveSummary != nil {
				preserve = *p.PreserveSummary
			}
			th, err := s.agentMgr.RestartThread(ctx, p.ThreadID, preserve)
			if err != nil {
				return nil, agent.ToRPCError(err)
			}
			return protocol.ThreadRestartResult{Thread: th}, nil
		})

		s.router.Register(protocol.MethodAgentListModels, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p struct {
				Provider string `json:"provider"`
				ThreadID string `json:"threadId,omitempty"`
			}
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			models, err := s.agentMgr.ListModels(ctx, p.Provider, p.ThreadID)
			if err != nil {
				return nil, agent.ToRPCError(err)
			}
			return map[string]any{"models": models}, nil
		})
		s.router.Register(protocol.MethodAgentListProviders, func(ctx context.Context, c *ClientConn, raw json.RawMessage) (any, error) {
			local := c.Local()
			return map[string]any{"providers": s.agentMgr.Discover(ctx, local), "canManage": local && platform.Current.Features.CodingAgents}, nil
		})
		// Only the owner connection can register executables. Paired clients receive summaries only.
		s.router.Register(protocol.MethodAgentSaveProvider, func(ctx context.Context, c *ClientConn, raw json.RawMessage) (any, error) {
			if !c.Local() {
				return nil, protocol.NewRPCError(protocol.ErrCodePermissionDenied, "host only")
			}
			var p agent.CustomProvider
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			if err := s.agentMgr.SaveProvider(ctx, p); err != nil {
				return nil, agent.ToRPCError(err)
			}
			return map[string]bool{"saved": true}, nil
		})
		s.router.Register(protocol.MethodAgentDeleteProvider, func(ctx context.Context, c *ClientConn, raw json.RawMessage) (any, error) {
			if !c.Local() {
				return nil, protocol.NewRPCError(protocol.ErrCodePermissionDenied, "host only")
			}
			var p struct {
				ID string `json:"id"`
			}
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			if err := s.agentMgr.DeleteProvider(ctx, p.ID); err != nil {
				return nil, agent.ToRPCError(err)
			}
			return map[string]bool{"deleted": true}, nil
		})
		s.router.Register(protocol.MethodAgentListCommands, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.AgentListCommandsParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			cmds := s.agentMgr.ListCommands(ctx, p.WorktreeID, p.Provider, p.ThreadID)
			if cmds == nil {
				cmds = []protocol.AgentCommandItem{}
			}
			return protocol.AgentListCommandsResult{Commands: cmds}, nil
		})

		s.router.Register(protocol.MethodQuestionAnswer, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.QuestionAnswerParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			q, err := s.agentMgr.AnswerQuestion(ctx, p)
			if err != nil {
				return nil, agent.ToRPCError(err)
			}
			return protocol.QuestionAnswerResult{Question: q}, nil
		})

		s.router.Register(protocol.MethodThreadHandoff, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.ThreadHandoffParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			res, err := s.agentMgr.Handoff(ctx, p)
			if err != nil {
				return nil, agent.ToRPCError(err)
			}
			return res, nil
		})

		s.router.Register(protocol.MethodProviderListProfiles, func(_ context.Context, _ *ClientConn, _ json.RawMessage) (any, error) {
			profs := s.agentMgr.ListProfiles()
			if profs == nil {
				profs = []protocol.APIProfile{}
			}
			return protocol.ProviderListProfilesResult{Profiles: profs}, nil
		})

		s.router.Register(protocol.MethodProviderUpsertProfile, func(_ context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.ProviderUpsertProfileParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			prof, err := s.agentMgr.UpsertProfile(p)
			if err != nil {
				return nil, agent.ToRPCError(err)
			}
			return protocol.ProviderUpsertProfileResult{Profile: prof}, nil
		})

		s.router.Register(protocol.MethodProviderDeleteProfile, func(_ context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.ProviderDeleteProfileParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			deleted, err := s.agentMgr.DeleteProfile(p.ID)
			if err != nil {
				return nil, agent.ToRPCError(err)
			}
			return protocol.ProviderDeleteProfileResult{Deleted: deleted}, nil
		})

		s.router.Register(protocol.MethodProviderTestProfile, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.ProviderTestProfileParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			res, err := s.agentMgr.TestProfile(ctx, p)
			if err != nil {
				return nil, agent.ToRPCError(err)
			}
			return res, nil
		})

		s.router.Register(protocol.MethodReviewSendInlineComments, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.ReviewSendInlineCommentsParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			res, err := s.agentMgr.SendInlineComments(ctx, p)
			if err != nil {
				return nil, agent.ToRPCError(err)
			}
			return res, nil
		})

		s.router.Register(protocol.MethodPermissionList, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.PermissionListParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			perms, err := s.agentMgr.ListPermissions(ctx, p.ThreadID, p.Status)
			if err != nil {
				return nil, agent.ToRPCError(err)
			}
			if perms == nil {
				perms = []protocol.PermissionRequest{}
			}
			return protocol.PermissionListResult{Permissions: perms}, nil
		})

		s.router.Register(protocol.MethodPermissionResolve, func(ctx context.Context, _ *ClientConn, raw json.RawMessage) (any, error) {
			var p protocol.PermissionResolveParams
			if err := DecodeParams(raw, &p); err != nil {
				return nil, err
			}
			perm, err := s.agentMgr.ResolvePermission(ctx, p.PermissionID, p.Decision, p.Reason)
			if err != nil {
				return nil, agent.ToRPCError(err)
			}
			return protocol.PermissionResolveResult{Permission: perm}, nil
		})
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func newClientID() string {
	return "cli_" + shortRandHex(6)
}

func shortRandHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func (c *ClientConn) Local() bool { return c != nil && c.local }
