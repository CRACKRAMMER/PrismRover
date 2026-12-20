package daemon

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/prism-rover/prover/apps/daemon/internal/platform"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/agent"
	"github.com/prism-rover/prover/apps/daemon/internal/config"
	"github.com/prism-rover/prover/apps/daemon/internal/git"
	"github.com/prism-rover/prover/apps/daemon/internal/netroute"
	"github.com/prism-rover/prover/apps/daemon/internal/p2p"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/pty"
	"github.com/prism-rover/prover/apps/daemon/internal/ssh"
	"github.com/prism-rover/prover/apps/daemon/internal/store"
	"github.com/prism-rover/prover/apps/daemon/internal/transport"
)

// Build metadata injected at compile time via -ldflags.
var (
	Version      = "0.2.0-dev"
	Commit       = "dev"
	DesktopBuild = ""
)

// Options configures a PrismRover daemon instance started via Start.
type Options struct {
	DesktopManaged   bool
	ConfigDir        string
	DataDir          string
	ListenAddr       string
	BindMode         string // local | auto | lan | tailscale | zerotier
	Port             int    // optional port override when BindMode is used
	EnableTLS        bool   // enable pinned ECDSA P-256 TLS directly on the listener
	CoordURL         string // optional prover-coord URL (disabled when DirectOnly=true)
	DirectOnly       bool   // skip prover-coord signaling completely
	PairingToken     string // optional single-use pairing token for coord registration
	CoordBearerToken string // optional Citadel/OIDC bearer token for coord registration
	AuthToken        string
	AuthDisabled     bool
	EnableTsnet      bool
	TsnetHostname    string
	TsnetAuthKey     string
	TsnetEphemeral   bool
	OnTsnetAuthURL   func(url string)
	OnLog            func(format string, args ...any)
}

// RuntimeInfo is persisted atomically to daemon.json (0600) for CLI auto-discovery.
type RuntimeInfo struct {
	DesktopBuild        string   `json:"desktopBuild,omitempty"`
	DesktopManaged      bool     `json:"desktopManaged,omitempty"`
	InstanceID          string   `json:"instanceId"`
	NodeID              string   `json:"nodeId"`
	NodeName            string   `json:"nodeName"`
	PID                 int      `json:"pid"`
	ListenAddr          string   `json:"listenAddr"`
	LocalHTTPURL        string   `json:"localHttpUrl"`
	LocalWSURL          string   `json:"localWsUrl"`
	TsnetURL            string   `json:"tsnetUrl,omitempty"`
	TsnetWSURL          string   `json:"tsnetWsUrl,omitempty"`
	DTLSFingerprint     string   `json:"dtlsFingerprint,omitempty"`
	AdvertisedEndpoints []string `json:"advertisedEndpoints,omitempty"`
	CoordURL            string   `json:"coordUrl,omitempty"`
	CoordDeviceID       string   `json:"coordDeviceId,omitempty"`
	DirectOnly          bool     `json:"directOnly,omitempty"`
	AuthToken           string   `json:"authToken,omitempty"`
	AuthDisabled        bool     `json:"authDisabled,omitempty"`
	StartedAt           string   `json:"startedAt"`
}

// App represents a running PrismRover daemon orchestrating SQLite persistence,
// EventBus fan-out, persistent PTY sessions, SSH/Git/Agent engines, local/pinned TLS HTTP/WS
// serving, pure-P2P WebRTC DataChannels, and optional tsnet TLS.
type App struct {
	core            transport.Engine
	remote          remoteState
	dataLock        *os.File
	cfg             *config.Config
	store           *store.Store
	storeMu         sync.RWMutex
	storeClosed     bool
	bus             *transport.EventBus
	ptyMgr          *pty.Manager
	sshMgr          *ssh.Manager
	gitMgr          *git.Manager
	agentMgr        *agent.Manager
	server          *transport.Server
	p2pIdentity     *p2p.DeviceIdentity
	p2pEngine       *p2p.HostEngine
	coordClient     *p2p.CoordClient
	blindPushUnsub  func()
	localHTTP       *http.Server
	tsHTTP          *http.Server
	tsNode          *transport.TsnetNode
	runtimeInfoPath string
	onLog           func(format string, args ...any)

	infoMu sync.RWMutex
	info   RuntimeInfo

	appCancel context.CancelFunc
	serveWG   sync.WaitGroup
	errCh     chan error
	doneCh    chan struct{}

	shutdownOnce sync.Once
	shutdownErr  error
}

// Start loads configuration, opens SQLite, initializes the EventBus, PTY Manager, and
// transport Server, binds the local TCP listener (supporting :0 for ephemeral ports),
// optionally brings up Tailscale tsnet TLS, and persists daemon.json atomically.
func Start(ctx context.Context, opts Options) (*App, error) {
	if ctx == nil {
		ctx = context.Background()
	}

	cfg, err := config.Load(opts.ConfigDir)
	if err != nil {
		return nil, fmt.Errorf("load config: %w", err)
	}

	if opts.DataDir != "" {
		cfg.DataDir = opts.DataDir
		cfg.Tailscale.StateDir = filepath.Join(opts.DataDir, config.DefaultTsnetDirName)
	}
	if opts.ListenAddr != "" {
		cfg.ListenAddr = opts.ListenAddr
	}
	if opts.AuthDisabled {
		cfg.AuthDisabled = true
	}
	if opts.AuthToken != "" {
		cfg.AuthToken = opts.AuthToken
		if !opts.AuthDisabled {
			cfg.AuthDisabled = false
		}
	}
	if opts.EnableTsnet {
		cfg.Tailscale.Enabled = true
	}
	if opts.TsnetHostname != "" {
		cfg.Tailscale.Hostname = opts.TsnetHostname
	}
	if opts.TsnetAuthKey != "" {
		cfg.Tailscale.AuthKey = opts.TsnetAuthKey
	}
	if opts.TsnetEphemeral {
		cfg.Tailscale.Ephemeral = true
	}
	if opts.CoordURL != "" {
		cfg.Coord.URL = opts.CoordURL
	}
	if opts.DirectOnly {
		cfg.Coord.DirectOnly = true
	}
	if opts.BindMode != "" {
		cfg.Coord.BindMode = opts.BindMode
	}
	if opts.EnableTLS {
		cfg.Coord.EnableTLS = true
	}

	if !platform.Current.Features.RemoteAccess {
		cfg.ListenAddr = "127.0.0.1:0"
		cfg.Coord.BindMode = "local"
		cfg.Coord.DirectOnly = true
		cfg.Tailscale.Enabled = false
		cfg.Coord.URL = ""
	}
	if opts.DesktopManaged {
		cfg.ListenAddr = "127.0.0.1:0"
		cfg.Coord.BindMode = "local"
		cfg.Coord.DirectOnly = true
		cfg.Coord.EnableTLS = false
		cfg.Tailscale.Enabled = false
		cfg.AuthDisabled = false
		var token [32]byte
		rand.Read(token[:])
		cfg.AuthToken = hex.EncodeToString(token[:])
	}
	if err := os.MkdirAll(cfg.DataDir, 0o700); err != nil {
		return nil, fmt.Errorf("create data dir %s: %w", cfg.DataDir, err)
	}

	// Non-intrusive multi-network discovery (LAN / Tailscale / ZeroTier / IPv6).
	netDisc := netroute.Discover(ctx)
	if opts.ListenAddr == "" && cfg.Coord.BindMode != "" && cfg.Coord.BindMode != "local" {
		bindPort := opts.Port
		if bindPort <= 0 {
			if _, pStr, err := net.SplitHostPort(cfg.ListenAddr); err == nil {
				if parsed, perr := strconv.Atoi(pStr); perr == nil && parsed > 0 {
					bindPort = parsed
				}
			}
			if bindPort <= 0 {
				bindPort = config.DefaultListenPort
			}
		}
		resolvedAddr, err := netroute.ResolveBindAddr(cfg.Coord.BindMode, bindPort, netDisc)
		if err != nil {
			return nil, fmt.Errorf("resolve --bind %s: %w", cfg.Coord.BindMode, err)
		}
		cfg.ListenAddr = resolvedAddr
	}

	lock, err := os.OpenFile(filepath.Join(cfg.DataDir, "engine.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err := lockDirectory(lock); err != nil {
		lock.Close()
		return nil, fmt.Errorf("data directory is already in use: %w", err)
	}
	retainLock := false
	defer func() {
		if !retainLock {
			lock.Close()
		}
	}()
	var instance [16]byte
	rand.Read(instance[:])

	// Persistent Ed25519 + ECDSA P-256 certificate for direct TLS pinning & WebRTC DTLS pinning.
	p2pIdentity, err := p2p.LoadOrCreateIdentity(cfg.DataDir, cfg.NodeName)
	if err != nil {
		return nil, fmt.Errorf("load p2p identity: %w", err)
	}

	st, err := store.Open(cfg.DBPath())
	if err != nil {
		return nil, fmt.Errorf("open store: %w", err)
	}

	cleanupStore := true
	defer func() {
		if cleanupStore {
			_ = st.Close()
		}
	}()

	if err := st.MarkOrphanPTYsExited(ctx); err != nil {
		return nil, fmt.Errorf("mark orphan ptys exited: %w", err)
	}

	bus := transport.NewEventBus(st)

	appCtx, appCancel := context.WithCancel(context.Background())
	app := &App{
		dataLock:        lock,
		cfg:             cfg,
		store:           st,
		bus:             bus,
		runtimeInfoPath: cfg.RuntimeInfoPath(),
		onLog:           opts.OnLog,
		appCancel:       appCancel,
		errCh:           make(chan error, 2),
		doneCh:          make(chan struct{}),
	}

	ptyMgr := pty.NewManager(cfg.PTYBufferBytes, cfg.DefaultShell, pty.Callbacks{
		OnCreate: func(sess protocol.PTYSession) {
			app.storeMu.RLock()
			if app.storeClosed {
				app.storeMu.RUnlock()
				return
			}
			saveCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			err := st.SavePTYSession(saveCtx, sess)
			cancel()
			app.storeMu.RUnlock()
			if err != nil {
				app.logf("warning: persist created pty %s: %v", sess.ID, err)
			}
		},
		OnExit: func(sess protocol.PTYSession, ev pty.ExitEvent) {
			app.storeMu.RLock()
			if app.storeClosed {
				app.storeMu.RUnlock()
				return
			}
			saveCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			saveErr := st.SavePTYSession(saveCtx, sess)
			_, pubErr := bus.PublishDurable(saveCtx, "pty:"+ev.SessionID, protocol.EventPTYExit, protocol.PTYExitNotification{
				SessionID: ev.SessionID,
				ExitCode:  ev.ExitCode,
				Signal:    ev.Signal,
				ExitedAt:  ev.ExitedAt,
			})
			cancel()
			app.storeMu.RUnlock()
			if saveErr != nil {
				app.logf("warning: persist exited pty %s: %v", sess.ID, saveErr)
			}
			if pubErr != nil {
				app.logf("warning: publish pty.exit for %s: %v", ev.SessionID, pubErr)
			}
		},
	})
	app.ptyMgr = ptyMgr

	gitMgr := git.NewManager(st, cfg, bus)
	gitMgr.SetLogger(app.logf)
	app.gitMgr = gitMgr

	sshMgr := ssh.NewManager(ssh.Options{
		Store:        st,
		DataDir:      cfg.DataDir,
		LocalVersion: Version,
		HostKeyMode:  ssh.HostKeyTOFU,
		Authorize: func(r *http.Request) bool {
			return transport.AuthorizeToken(cfg, r)
		},
		Logf: app.logf,
	})
	app.sshMgr = sshMgr

	agentMgr, err := agent.NewManager(agent.Options{
		Agy:         &cfg.Agy,
		Automation:  app.core.Tool,
		NodeID:      cfg.NodeID,
		DataDir:     cfg.DataDir,
		Store:       st,
		Bus:         bus,
		PTY:         ptyMgr,
		Worktrees:   &gitWorktreeResolver{gitMgr: gitMgr},
		Checkpoints: gitMgr,
		RuntimeDir:  filepath.Join(cfg.DataDir, "agent-runtime"),
		OnLog:       app.logf,
	})
	if err != nil {
		appCancel()
		gitMgr.Stop()
		_ = sshMgr.Close()
		ptyMgr.CloseAll()
		return nil, fmt.Errorf("init agent manager: %w", err)
	}
	app.agentMgr = agentMgr

	localLn, err := net.Listen("tcp", cfg.ListenAddr)
	if err != nil {
		appCancel()
		_ = agentMgr.Close()
		gitMgr.Stop()
		_ = sshMgr.Close()
		ptyMgr.CloseAll()
		return nil, fmt.Errorf("listen %s: %w", cfg.ListenAddr, err)
	}
	cleanupLocalLn := true
	defer func() {
		if cleanupLocalLn {
			_ = localLn.Close()
		}
	}()

	actualAddr := localLn.Addr().String()
	cfg.ListenAddr = actualAddr
	actualPort := config.DefaultListenPort
	if tcpAddr, ok := localLn.Addr().(*net.TCPAddr); ok && tcpAddr.Port > 0 {
		actualPort = tcpAddr.Port
	}

	useTLS := cfg.Coord.EnableTLS
	serveLn := localLn
	if useTLS {
		serveLn = tls.NewListener(localLn, p2pIdentity.ServerTLSConfig())
	}

	localHTTPURL, localWSURL := localEndpointURLs(actualAddr, useTLS)
	agentMgr.SetHookBaseURL(localHTTPURL + "/internal/agent/hook")

	wsScheme := "ws"
	if useTLS {
		wsScheme = "wss"
	}
	advertisedEps := netroute.BuildAdvertisedEndpoints(netDisc, actualPort, wsScheme)

	startedAt := time.Now().UTC()
	srv := transport.NewServer(transport.ServerConfig{
		Config:    cfg,
		Store:     st,
		PTY:       ptyMgr,
		Bus:       bus,
		SSH:       sshMgr,
		Git:       gitMgr,
		Agent:     agentMgr,
		Version:   Version,
		Commit:    Commit,
		Mode:      "local",
		StartedAt: startedAt,
	})
	srv.SetP2PInfo(platform.Current.Features.RemoteAccess, p2pIdentity.Fingerprint(), advertisedEps)
	app.server = srv
	if platform.Current.Features.Automation && opts.DesktopManaged && !opts.AuthDisabled {
		app.core.Register(srv)
	}
	app.p2pIdentity = p2pIdentity

	p2pEngine, err := p2p.NewHostEngine(p2pIdentity, srv, ptyMgr, nil, nil)
	if err != nil {
		appCancel()
		_ = agentMgr.Close()
		gitMgr.Stop()
		_ = sshMgr.Close()
		ptyMgr.CloseAll()
		return nil, fmt.Errorf("init p2p host engine: %w", err)
	}
	app.p2pEngine = p2pEngine

	var coordDeviceID string
	if cfg.Coord.URL != "" && !cfg.Coord.DirectOnly {
		cc, cerr := p2p.NewCoordClient(p2p.CoordClientConfig{
			CoordURL:            cfg.Coord.URL,
			DataDir:             cfg.DataDir,
			Alias:               cfg.NodeName,
			Role:                "host",
			PairingToken:        opts.PairingToken,
			BearerToken:         opts.CoordBearerToken,
			AdvertisedEndpoints: advertisedEps,
			Identity:            p2pIdentity,
			HostEngine:          p2pEngine,
			OnLog:               app.logf,
		})
		if cerr != nil {
			app.logf("warning: init coord client: %v", cerr)
		} else if serr := cc.Start(appCtx); serr != nil {
			if opts.PairingToken != "" || opts.CoordBearerToken != "" {
				appCancel()
				p2pEngine.CloseAll()
				_ = agentMgr.Close()
				gitMgr.Stop()
				_ = sshMgr.Close()
				ptyMgr.CloseAll()
				return nil, fmt.Errorf("connect prover-coord: %w", serr)
			}
			app.logf("warning: prover-coord unavailable (%v); continuing in local/direct mode", serr)
		} else {
			app.coordClient = cc
			coordDeviceID = cc.State().DeviceID
			// Zero-content blind push wakeup when any agent blocks on permission approval.
			evCh, unsub := bus.Subscribe("coord_blind_push", 32)
			app.blindPushUnsub = unsub
			go func() {
				for {
					select {
					case <-appCtx.Done():
						return
					case ev, ok := <-evCh:
						if !ok {
							return
						}
						if ev.Method == protocol.EventPermissionRequested {
							bctx, bcancel := context.WithTimeout(appCtx, 5*time.Second)
							_ = cc.SendBlindNotify(bctx, "approval_waiting")
							bcancel()
						}
					}
				}
			}()
		}
	}

	localHTTP := &http.Server{
		Handler:           srv,
		ReadHeaderTimeout: 10 * time.Second,
		BaseContext: func(net.Listener) context.Context {
			return appCtx
		},
	}
	app.localHTTP = localHTTP

	var tsNode *transport.TsnetNode
	var tsHTTP *http.Server
	if cfg.Tailscale.Enabled {
		hostname := cfg.Tailscale.Hostname
		if hostname == "" {
			hostname = cfg.NodeName
		}
		tsNode, err = transport.StartTsnet(ctx, transport.TsnetOptions{
			Hostname:  hostname,
			StateDir:  cfg.Tailscale.StateDir,
			AuthKey:   cfg.Tailscale.AuthKey,
			Ephemeral: cfg.Tailscale.Ephemeral,
			OnLog:     opts.OnLog,
			OnAuthURL: opts.OnTsnetAuthURL,
		})
		if err != nil {
			appCancel()
			_ = agentMgr.Close()
			gitMgr.Stop()
			_ = sshMgr.Close()
			ptyMgr.CloseAll()
			return nil, fmt.Errorf("start tailscale tsnet: %w", err)
		}
		srv.SetTsnetURL(tsNode.HTTPSURL)
		tsHandler := tsNode.WrapHandler(srv, func(r *http.Request, peer transport.TailscalePeerIdentity) {
			if r.URL.Path == "/ws" || r.URL.Path == "/api/info" {
				app.logf("tsnet peer %s (%s) -> %s %s", peer.EffectiveUser(), peer.NodeName, r.Method, r.URL.Path)
			}
		})
		tsHTTP = &http.Server{
			Handler:           tsHandler,
			ReadHeaderTimeout: 10 * time.Second,
			BaseContext: func(net.Listener) context.Context {
				return appCtx
			},
		}
		app.tsNode = tsNode
		app.tsHTTP = tsHTTP
	}

	authToken := cfg.AuthToken
	if cfg.AuthDisabled {
		authToken = ""
	}
	info := RuntimeInfo{
		DesktopBuild: DesktopBuild, DesktopManaged: opts.DesktopManaged, InstanceID: hex.EncodeToString(instance[:]),
		NodeID:              cfg.NodeID,
		NodeName:            cfg.NodeName,
		PID:                 os.Getpid(),
		ListenAddr:          actualAddr,
		LocalHTTPURL:        localHTTPURL,
		LocalWSURL:          localWSURL,
		DTLSFingerprint:     p2pIdentity.Fingerprint(),
		AdvertisedEndpoints: advertisedEps,
		CoordURL:            cfg.Coord.URL,
		CoordDeviceID:       coordDeviceID,
		DirectOnly:          cfg.Coord.DirectOnly,
		AuthToken:           authToken,
		AuthDisabled:        cfg.AuthDisabled,
		StartedAt:           startedAt.Format(time.RFC3339),
	}
	if tsNode != nil {
		info.TsnetURL = tsNode.HTTPSURL
		info.TsnetWSURL = tsNode.WSSURL
	}
	app.info = info
	app.registerEngine()
	app.registerRemote()

	if err := writeRuntimeInfoAtomic(app.runtimeInfoPath, info); err != nil {
		appCancel()
		if tsNode != nil {
			_ = tsNode.Close()
		}
		_ = agentMgr.Close()
		gitMgr.Stop()
		_ = sshMgr.Close()
		ptyMgr.CloseAll()
		return nil, fmt.Errorf("write runtime info: %w", err)
	}

	app.serveWG.Add(1)
	go func() { defer app.serveWG.Done(); agentMgr.RunDesk(appCtx) }()
	retainLock = true
	cleanupStore = false
	cleanupLocalLn = false

	app.serveWG.Add(1)
	go func() {
		defer app.serveWG.Done()
		if err := localHTTP.Serve(serveLn); err != nil && !errors.Is(err, http.ErrServerClosed) && !errors.Is(err, net.ErrClosed) {
			app.reportServeErr(fmt.Errorf("local http server: %w", err))
		}
	}()

	if tsHTTP != nil && tsNode != nil {
		app.serveWG.Add(1)
		go func() {
			defer app.serveWG.Done()
			if err := tsHTTP.Serve(tsNode.Listener); err != nil && !errors.Is(err, http.ErrServerClosed) && !errors.Is(err, net.ErrClosed) {
				app.reportServeErr(fmt.Errorf("tsnet https server: %w", err))
			}
		}()
	}

	go func() {
		app.serveWG.Wait()
		close(app.doneCh)
	}()

	return app, nil
}

// Info returns a snapshot of the running daemon's runtime endpoints and identity.
func (a *App) Info() RuntimeInfo {
	a.infoMu.RLock()
	defer a.infoMu.RUnlock()
	return a.info
}

// PairingURL returns the preferred pairing URL (TsnetURL if active, otherwise LocalHTTPURL),
// appending ?token=<authToken> when token authentication is enabled.
func (a *App) PairingURL() string {
	info := a.Info()
	base := info.TsnetURL
	if base == "" {
		base = info.LocalHTTPURL
	}
	if base == "" || info.AuthDisabled || info.AuthToken == "" {
		return base
	}
	parsed, err := url.Parse(base)
	if err != nil {
		return base + "?token=" + url.QueryEscape(info.AuthToken)
	}
	q := parsed.Query()
	q.Set("token", info.AuthToken)
	parsed.RawQuery = q.Encode()
	return parsed.String()
}

// Wait blocks until the daemon's HTTP listeners stop or encounter a fatal serve error.
func (a *App) Wait() error {
	select {
	case err := <-a.errCh:
		return err
	case <-a.doneCh:
		select {
		case err := <-a.errCh:
			return err
		default:
			return nil
		}
	}
}

// Shutdown gracefully stops HTTP/tsnet listeners, cancels active WebSocket connections,
// terminates PTY sessions, closes the SQLite store, and removes daemon.json.
func (a *App) Shutdown(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	a.shutdownOnce.Do(func() {
		var errs []error

		// Cancel base context first so active WebSocket read/write loops unwind cleanly.
		a.appCancel()
		a.stopRemote()

		if a.tsHTTP != nil {
			if err := a.tsHTTP.Shutdown(ctx); err != nil && !errors.Is(err, http.ErrServerClosed) {
				_ = a.tsHTTP.Close()
				errs = append(errs, fmt.Errorf("shutdown tsnet server: %w", err))
			}
		}
		if a.localHTTP != nil {
			if err := a.localHTTP.Shutdown(ctx); err != nil && !errors.Is(err, http.ErrServerClosed) {
				_ = a.localHTTP.Close()
				errs = append(errs, fmt.Errorf("shutdown local server: %w", err))
			}
		}
		if a.tsNode != nil {
			if err := a.tsNode.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
				errs = append(errs, fmt.Errorf("close tsnet node: %w", err))
			}
		}

		// Wait for listener goroutines to exit.
		select {
		case <-a.doneCh:
		case <-ctx.Done():
			if a.tsHTTP != nil {
				_ = a.tsHTTP.Close()
			}
			if a.localHTTP != nil {
				_ = a.localHTTP.Close()
			}
			<-a.doneCh
		}

		if a.blindPushUnsub != nil {
			a.blindPushUnsub()
		}
		if a.coordClient != nil {
			a.coordClient.Close()
		}
		if a.p2pEngine != nil {
			a.p2pEngine.CloseAll()
		}
		if a.agentMgr != nil {
			if err := a.agentMgr.Close(); err != nil {
				errs = append(errs, fmt.Errorf("close agent manager: %w", err))
			}
		}
		if a.gitMgr != nil {
			a.gitMgr.Stop()
		}
		if a.sshMgr != nil {
			if err := a.sshMgr.Close(); err != nil {
				errs = append(errs, fmt.Errorf("close ssh manager: %w", err))
			}
		}
		if a.ptyMgr != nil {
			a.ptyMgr.CloseAll()
		}

		a.storeMu.Lock()
		a.storeClosed = true
		if a.store != nil {
			if err := a.store.Close(); err != nil {
				errs = append(errs, fmt.Errorf("close store: %w", err))
			}
		}
		a.storeMu.Unlock()

		if a.runtimeInfoPath != "" {
			if err := os.Remove(a.runtimeInfoPath); err != nil && !errors.Is(err, os.ErrNotExist) {
				errs = append(errs, fmt.Errorf("remove runtime info %s: %w", a.runtimeInfoPath, err))
			}
		}

		if a.dataLock != nil {
			_ = a.dataLock.Close()
		}
		a.shutdownErr = errors.Join(errs...)
	})
	return a.shutdownErr
}

// ReadRuntimeInfo loads daemon.json from dataDir (or config.DefaultDataDir() if empty).
func ReadRuntimeInfo(dataDir string) (*RuntimeInfo, error) {
	if dataDir == "" {
		var err error
		dataDir, err = config.DefaultDataDir()
		if err != nil {
			return nil, err
		}
	}
	path := filepath.Join(dataDir, config.RuntimeInfoFile)
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read runtime info %s: %w", path, err)
	}
	var info RuntimeInfo
	if err := json.Unmarshal(raw, &info); err != nil {
		return nil, fmt.Errorf("parse runtime info %s: %w", path, err)
	}
	return &info, nil
}

func (a *App) reportServeErr(err error) {
	select {
	case a.errCh <- err:
	default:
	}
}

func (a *App) logf(format string, args ...any) {
	if a.onLog != nil {
		a.onLog(format, args...)
	}
}

type gitWorktreeResolver struct {
	gitMgr *git.Manager
}

func (r *gitWorktreeResolver) ResolveWorktree(ctx context.Context, worktreeID string) (agent.WorktreeInfo, error) {
	wt, err := r.gitMgr.GetWorktree(ctx, worktreeID)
	if err != nil {
		return agent.WorktreeInfo{}, err
	}
	info := agent.WorktreeInfo{
		Worktree:  wt,
		Additions: wt.Additions,
		Deletions: wt.Deletions,
	}
	if repo, err := r.gitMgr.GetRepository(ctx, wt.RepoID); err == nil {
		info.RepoPath = repo.Path
		info.ProjectConfig = repo.Config
	}
	if wt.GitEnabled() && info.ProjectConfig == nil && wt.Path != "" {
		if pc, err := config.LoadProjectConfig(wt.Path); err == nil && pc != nil {
			info.ProjectConfig = pc
		}
	}
	if !wt.GitEnabled() {
		return info, nil
	}
	if st, err := r.gitMgr.Status(ctx, worktreeID); err == nil {
		var adds, dels int
		changed := make([]string, 0, len(st.Files))
		for _, f := range st.Files {
			adds += f.Additions
			dels += f.Deletions
			changed = append(changed, f.Path)
		}
		info.Additions = adds
		info.Deletions = dels
		if st.Clean {
			info.DiffSummary = fmt.Sprintf("branch %s (clean)", st.Branch)
		} else {
			info.DiffSummary = fmt.Sprintf("branch %s (%d files changed, +%d/-%d: %s)",
				st.Branch, len(st.Files), adds, dels, strings.Join(changed, ", "))
		}
	}
	return info, nil
}

func localEndpointURLs(listenAddr string, useTLS bool) (httpURL, wsURL string) {
	httpScheme, wsScheme := "http://", "ws://"
	if useTLS {
		httpScheme, wsScheme = "https://", "wss://"
	}
	host, port, err := net.SplitHostPort(listenAddr)
	if err != nil {
		return httpScheme + listenAddr, wsScheme + listenAddr + "/ws"
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	authority := net.JoinHostPort(host, port)
	return httpScheme + authority, wsScheme + authority + "/ws"
}

func writeRuntimeInfoAtomic(path string, info RuntimeInfo) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create runtime dir %s: %w", dir, err)
	}

	raw, err := json.MarshalIndent(info, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal runtime info: %w", err)
	}
	raw = append(raw, '\n')

	tmp, err := os.CreateTemp(dir, ".daemon-*.json.tmp")
	if err != nil {
		return fmt.Errorf("create temp runtime info: %w", err)
	}
	tmpPath := tmp.Name()
	keepTmp := false
	defer func() {
		if !keepTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("chmod temp runtime info: %w", err)
	}
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp runtime info: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("sync temp runtime info: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp runtime info: %w", err)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return fmt.Errorf("rename runtime info to %s: %w", path, err)
	}
	keepTmp = true
	return nil
}
