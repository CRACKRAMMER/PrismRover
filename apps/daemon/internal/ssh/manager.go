package ssh

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"os"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/store"
	gossh "golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
)

const (
	// DefaultRemoteBinPath is where Auto-Bootstrap installs proverd on SSH hosts.
	DefaultRemoteBinPath = "~/.prover/bin/proverd"
	// DefaultRemotePort is the loopback port the bootstrapped remote proverd listens on.
	// It deliberately differs from DefaultDaemonPort so it never collides with a user's own proverd.
	DefaultRemotePort = protocol.DefaultDaemonPort + 1
	// ReleaseURLEnv overrides the release download base URL for tier-3 binary resolution.
	ReleaseURLEnv = "PRISM_ROVER_RELEASE_URL"
	// ProxyPathPrefix is the Hub Tunnel reverse proxy mount point.
	ProxyPathPrefix = "/proxy/ssh/"

	defaultDialTimeout       = 15 * time.Second
	defaultKeepaliveInterval = 15 * time.Second
	defaultKeepaliveTimeout  = 10 * time.Second
	defaultMaxMissed         = 3
	defaultReconnectAttempts = 12
	maxProxyJumpDepth        = 8
)

// ErrTargetNotFound is returned when a target ID matches neither SQLite nor ~/.ssh/config.
var ErrTargetNotFound = errors.New("ssh: target not found")

// ErrNotConnected is returned when an operation requires a live SSH connection.
var ErrNotConnected = errors.New("ssh: target is not connected")

// Options configures a Manager. Zero values pick sensible defaults.
type Options struct {
	// Store provides manually configured SSH targets (ssh_targets table). Optional.
	Store *store.Store
	// SSHConfigPath defaults to ~/.ssh/config. Set to "-" to disable config parsing.
	SSHConfigPath string
	// KnownHostsPath defaults to ~/.ssh/known_hosts.
	KnownHostsPath string
	// HostKeyMode selects strict vs trust-on-first-use (default TOFU).
	HostKeyMode HostKeyMode
	// HostKeyCallback, when set, replaces known_hosts verification entirely.
	HostKeyCallback gossh.HostKeyCallback
	// DisableAgent disables SSH agent (SSH_AUTH_SOCK) authentication.
	DisableAgent bool
	// AgentSocket overrides SSH_AUTH_SOCK.
	AgentSocket string
	// DefaultIdentityFiles are tried when a host has no IdentityFile (default ~/.ssh/id_{ed25519,ecdsa,rsa}).
	DefaultIdentityFiles []string

	// DataDir hosts the local release cache (<DataDir>/releases). Defaults to ~/.local/share/prism-rover.
	DataDir string
	// LocalBinaryPath is the local proverd binary reused when remote OS/arch matches (default os.Executable()).
	LocalBinaryPath string
	// LocalVersion is the hub's proverd version; remote binaries with a different version are upgraded.
	LocalVersion string
	// ReleaseBaseURL is the tier-3 download base (default $PRISM_ROVER_RELEASE_URL).
	ReleaseBaseURL string
	// RemotePort is the remote loopback port for bootstrapped proverd (default 7421).
	RemotePort int
	// HealthTimeout bounds waiting for a freshly launched remote proverd (default 20s).
	HealthTimeout time.Duration
	// HTTPClient is used for release downloads.
	HTTPClient *http.Client

	DialTimeout       time.Duration
	KeepaliveInterval time.Duration
	KeepaliveTimeout  time.Duration
	// MaxMissedKeepalives before a connection is considered dropped (default 3).
	MaxMissedKeepalives int
	// ReconnectAttempts before giving up on a dropped connection (default 12, <0 = unlimited).
	ReconnectAttempts int
	// ReconnectBackoff is the initial reconnect delay (default 500ms, doubling up to 30s).
	ReconnectBackoff time.Duration

	// Authorize gates ProxyHandler and PreviewHandler requests (e.g. hub bearer token). Optional.
	Authorize func(r *http.Request) bool
	// OnTargetUpdate is called whenever a target's live connection state changes.
	OnTargetUpdate func(target protocol.SSHTargetConfig)
	// Logf receives diagnostic log lines.
	Logf func(format string, args ...any)
}

// targetState tracks live, in-memory status for one target.
type targetState struct {
	target        protocol.SSHTargetConfig
	poolKey       string
	status        string
	lastErr       string
	rtt           time.Duration
	remoteOS      string
	remoteArch    string
	remoteVersion string
	remotePort    int
	remoteToken   string
	connectedAt   time.Time
}

// pooledClient is one physical SSH connection (optionally shared ControlMaster-style).
type pooledClient struct {
	key        string
	hc         HostConfig
	passphrase string
	client     *gossh.Client
	jumps      []*gossh.Client
	refs       map[string]bool
	generation int
	rtt        time.Duration
	stop       chan struct{}
	stopOnce   sync.Once
	ready      chan struct{} // closed when (re)connected; replaced on drop
}

// Manager owns the SSH connection pool and all SSH-backed features.
type Manager struct {
	opts Options

	ctx    context.Context
	cancel context.CancelFunc

	mu         sync.Mutex
	targets    map[string]*targetState
	pool       map[string]*pooledClient
	forwards   map[string]*forward
	knownHosts map[string]*KnownHosts
	closed     bool

	tunnelTransport  *http.Transport
	previewTransport *http.Transport
	wg               sync.WaitGroup
}

// NewManager constructs an SSH Manager.
func NewManager(opts Options) *Manager {
	if opts.SSHConfigPath == "" {
		opts.SSHConfigPath = DefaultSSHConfigPath()
	}
	if opts.KnownHostsPath == "" {
		opts.KnownHostsPath = DefaultKnownHostsPath()
	}
	if opts.HostKeyMode == "" {
		opts.HostKeyMode = HostKeyTOFU
	}
	if opts.DialTimeout <= 0 {
		opts.DialTimeout = defaultDialTimeout
	}
	if opts.KeepaliveInterval <= 0 {
		opts.KeepaliveInterval = defaultKeepaliveInterval
	}
	if opts.KeepaliveTimeout <= 0 {
		opts.KeepaliveTimeout = defaultKeepaliveTimeout
	}
	if opts.MaxMissedKeepalives <= 0 {
		opts.MaxMissedKeepalives = defaultMaxMissed
	}
	if opts.ReconnectAttempts == 0 {
		opts.ReconnectAttempts = defaultReconnectAttempts
	}
	if opts.ReconnectBackoff <= 0 {
		opts.ReconnectBackoff = 500 * time.Millisecond
	}
	if opts.RemotePort <= 0 {
		opts.RemotePort = DefaultRemotePort
	}
	if opts.HealthTimeout <= 0 {
		opts.HealthTimeout = 20 * time.Second
	}
	if opts.HTTPClient == nil {
		opts.HTTPClient = &http.Client{Timeout: 10 * time.Minute}
	}
	if opts.ReleaseBaseURL == "" {
		opts.ReleaseBaseURL = os.Getenv(ReleaseURLEnv)
	}
	if opts.DataDir == "" {
		if xdg := os.Getenv("PRISM_ROVER_DATA_DIR"); xdg != "" {
			opts.DataDir = xdg
		} else if xdg := os.Getenv("XDG_DATA_HOME"); xdg != "" {
			opts.DataDir = filepath.Join(xdg, "prism-rover")
		} else if home, err := os.UserHomeDir(); err == nil {
			opts.DataDir = filepath.Join(home, ".local", "share", "prism-rover")
		}
	}
	if opts.LocalBinaryPath == "" {
		if exe, err := os.Executable(); err == nil {
			opts.LocalBinaryPath = exe
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	m := &Manager{
		opts:       opts,
		ctx:        ctx,
		cancel:     cancel,
		targets:    make(map[string]*targetState),
		pool:       make(map[string]*pooledClient),
		forwards:   make(map[string]*forward),
		knownHosts: make(map[string]*KnownHosts),
	}
	m.tunnelTransport = &http.Transport{
		DialContext:           m.dialTunnelHost,
		MaxIdleConnsPerHost:   8,
		IdleConnTimeout:       90 * time.Second,
		ResponseHeaderTimeout: 0,
		ForceAttemptHTTP2:     false,
	}
	m.previewTransport = &http.Transport{
		DialContext:         m.dialPreviewHost,
		MaxIdleConnsPerHost: 8,
		IdleConnTimeout:     60 * time.Second,
		ForceAttemptHTTP2:   false,
	}
	return m
}

// Close tears down every forward and SSH connection.
func (m *Manager) Close() error {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil
	}
	m.closed = true
	pools := make([]*pooledClient, 0, len(m.pool))
	for _, pc := range m.pool {
		pools = append(pools, pc)
	}
	m.pool = make(map[string]*pooledClient)
	fwds := make([]*forward, 0, len(m.forwards))
	for _, f := range m.forwards {
		fwds = append(fwds, f)
	}
	m.forwards = make(map[string]*forward)
	m.mu.Unlock()

	m.cancel()
	for _, f := range fwds {
		f.close()
	}
	for _, pc := range pools {
		m.shutdownPooled(pc)
	}
	m.tunnelTransport.CloseIdleConnections()
	m.previewTransport.CloseIdleConnections()
	m.wg.Wait()
	return nil
}

func (m *Manager) logf(format string, args ...any) {
	if m.opts.Logf != nil {
		m.opts.Logf(format, args...)
	}
}

// ============================================================================
// Target resolution & listing
// ============================================================================

func (m *Manager) loadSSHConfig() *SSHConfig {
	if m.opts.SSHConfigPath == "-" {
		cfg, _ := ParseSSHConfig(strings.NewReader(""), "")
		return cfg
	}
	cfg, err := ParseSSHConfigFile(m.opts.SSHConfigPath)
	if err != nil {
		m.logf("ssh: parse %s: %v", m.opts.SSHConfigPath, err)
		cfg, _ = ParseSSHConfig(strings.NewReader(""), "")
	}
	return cfg
}

func (m *Manager) storedTargets(ctx context.Context) ([]protocol.SSHTargetConfig, error) {
	if m.opts.Store == nil {
		return nil, nil
	}
	return m.opts.Store.ListSSHTargets(ctx)
}

// ListTargets merges SQLite manual targets with (optionally) ~/.ssh/config hosts and overlays
// live connection status, RTT and remote proverd metadata.
func (m *Manager) ListTargets(ctx context.Context, includeConfig bool) ([]protocol.SSHTargetConfig, error) {
	stored, err := m.storedTargets(ctx)
	if err != nil {
		return nil, fmt.Errorf("list stored ssh targets: %w", err)
	}
	var fromConfig []protocol.SSHTargetConfig
	if includeConfig {
		fromConfig = m.loadSSHConfig().Targets()
	}
	merged := MergeTargets(stored, fromConfig)
	m.mu.Lock()
	defer m.mu.Unlock()
	for i := range merged {
		merged[i] = m.overlayLocked(merged[i])
	}
	return merged, nil
}

// Target returns one target (with live overlay) by ID or Host alias.
func (m *Manager) Target(ctx context.Context, targetID string) (protocol.SSHTargetConfig, error) {
	t, _, err := m.resolveTarget(ctx, targetID)
	if err != nil {
		return protocol.SSHTargetConfig{}, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.overlayLocked(t), nil
}

func (m *Manager) overlayLocked(t protocol.SSHTargetConfig) protocol.SSHTargetConfig {
	st := m.targets[t.ID]
	if st == nil {
		if t.Status == "" {
			t.Status = "offline"
		}
		return t
	}
	t.Status = st.status
	if st.rtt > 0 {
		t.RTTMs = rttMillis(st.rtt)
	}
	if st.remoteOS != "" {
		t.RemoteOS = st.remoteOS
	}
	if st.remoteArch != "" {
		t.RemoteArch = st.remoteArch
	}
	if st.remoteVersion != "" {
		t.RemoteVersion = st.remoteVersion
	}
	t.LastError = st.lastErr
	return t
}

// resolveTarget finds a target and computes its effective HostConfig
// (SQLite manual fields layered over ~/.ssh/config resolution for the Host alias).
func (m *Manager) resolveTarget(ctx context.Context, targetID string) (protocol.SSHTargetConfig, HostConfig, error) {
	if strings.TrimSpace(targetID) == "" {
		return protocol.SSHTargetConfig{}, HostConfig{}, protocol.NewRPCError(protocol.ErrCodeInvalidParams, "targetId is required")
	}
	cfg := m.loadSSHConfig()
	stored, err := m.storedTargets(ctx)
	if err != nil {
		return protocol.SSHTargetConfig{}, HostConfig{}, err
	}
	var target *protocol.SSHTargetConfig
	for i := range stored {
		if stored[i].ID == targetID {
			target = &stored[i]
			break
		}
	}
	if target == nil {
		for _, t := range cfg.Targets() {
			if t.ID == targetID || t.Host == targetID {
				tt := t
				target = &tt
				break
			}
		}
	}
	if target == nil {
		for i := range stored {
			if stored[i].Host == targetID {
				target = &stored[i]
				break
			}
		}
	}
	if target == nil {
		return protocol.SSHTargetConfig{}, HostConfig{}, protocol.NewRPCError(protocol.ErrCodeNotFound, fmt.Sprintf("%v: %s", ErrTargetNotFound, targetID))
	}
	hc := cfg.Resolve(target.Host)
	if target.Source == "manual" {
		if target.Hostname != "" {
			hc.HostName = target.Hostname
		}
		if target.User != "" {
			hc.User = target.User
		}
		if target.Port > 0 {
			hc.Port = target.Port
		}
		if target.ProxyJump != "" {
			hc.ProxyJump = target.ProxyJump
		}
	}
	if target.IdentityFile != "" {
		files := []string{ExpandPath(target.IdentityFile)}
		for _, f := range hc.IdentityFiles {
			files = appendUnique(files, f)
		}
		hc.IdentityFiles = files
	}
	if target.ControlMaster {
		if !hc.ControlMasterEnabled() {
			hc.ControlMaster = "auto"
		}
	} else {
		hc.ControlMaster = "no"
	}
	if hc.HostName == "" {
		hc.HostName = target.Hostname
	}
	if target.RemoteBinPath == "" {
		target.RemoteBinPath = DefaultRemoteBinPath
	}
	return *target, hc, nil
}

func (m *Manager) stateLocked(targetID string) *targetState {
	st := m.targets[targetID]
	if st == nil {
		st = &targetState{status: "offline"}
		m.targets[targetID] = st
	}
	return st
}

func (m *Manager) updateState(targetID string, fn func(st *targetState)) {
	m.mu.Lock()
	st := m.stateLocked(targetID)
	fn(st)
	snapshot := m.overlayLocked(st.target)
	cb := m.opts.OnTargetUpdate
	m.mu.Unlock()
	if cb != nil && snapshot.ID != "" {
		cb(snapshot)
	}
}

// ============================================================================
// Connect / Disconnect
// ============================================================================

// Connect establishes (or reuses) the SSH connection for a target, measures RTT, optionally
// runs Auto-Bootstrap, and verifies the tunnel to the remote proverd loopback port.
func (m *Manager) Connect(ctx context.Context, p protocol.SSHConnectParams) (protocol.SSHConnectResult, error) {
	target, hc, err := m.resolveTarget(ctx, p.TargetID)
	if err != nil {
		return protocol.SSHConnectResult{}, err
	}
	targetID := target.ID
	m.updateState(targetID, func(st *targetState) {
		st.target = target
		st.status = "connecting"
		st.lastErr = ""
	})

	pc, err := m.acquire(ctx, target, hc, p.Passphrase)
	if err != nil {
		m.updateState(targetID, func(st *targetState) {
			st.status = "error"
			st.lastErr = err.Error()
		})
		return protocol.SSHConnectResult{}, protocol.NewRPCError(protocol.ErrCodeSSHError, err.Error())
	}
	client := m.currentClient(pc)
	rtt, err := keepalive(client, m.opts.KeepaliveTimeout)
	if err != nil {
		rtt = 0
	}
	m.mu.Lock()
	pc.rtt = rtt
	m.mu.Unlock()
	m.updateState(targetID, func(st *targetState) {
		st.status = "online"
		st.rtt = rtt
		st.lastErr = ""
		st.connectedAt = time.Now()
	})

	autoBootstrap := target.AutoBootstrap
	if p.AutoBootstrap != nil {
		autoBootstrap = *p.AutoBootstrap
	}
	remoteURL := ""
	if autoBootstrap {
		if _, berr := m.Bootstrap(ctx, protocol.SSHBootstrapParams{TargetID: targetID}); berr != nil {
			m.updateState(targetID, func(st *targetState) { st.lastErr = "bootstrap: " + berr.Error() })
		} else {
			remoteURL = ProxyURL(targetID)
		}
	} else if err := m.probeRemoteDaemon(ctx, targetID); err == nil {
		remoteURL = ProxyURL(targetID)
	}

	final, _ := m.Target(ctx, targetID)
	return protocol.SSHConnectResult{
		Target:    final,
		Connected: true,
		RemoteURL: remoteURL,
		RTTMs:     rttMillis(rtt),
	}, nil
}

// ProxyURL returns the hub-relative Hub Tunnel WebSocket URL for a target.
func ProxyURL(targetID string) string {
	return ProxyPathPrefix + targetID + "/ws"
}

// Disconnect releases a target's reference on its pooled SSH connection, closing the
// connection once no ControlMaster sharers remain.
func (m *Manager) Disconnect(targetID string) bool {
	m.mu.Lock()
	st := m.targets[targetID]
	if st == nil || st.poolKey == "" {
		m.mu.Unlock()
		return false
	}
	pc := m.pool[st.poolKey]
	st.poolKey = ""
	st.status = "offline"
	st.rtt = 0
	var shutdown *pooledClient
	if pc != nil {
		delete(pc.refs, targetID)
		if len(pc.refs) == 0 {
			delete(m.pool, pc.key)
			shutdown = pc
		}
	}
	snapshot := m.overlayLocked(st.target)
	cb := m.opts.OnTargetUpdate
	m.mu.Unlock()
	if shutdown != nil {
		m.shutdownPooled(shutdown)
	}
	m.tunnelTransport.CloseIdleConnections()
	if cb != nil && snapshot.ID != "" {
		cb(snapshot)
	}
	return true
}

// IsConnected reports whether a target currently holds a live SSH connection.
func (m *Manager) IsConnected(targetID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	st := m.targets[targetID]
	if st == nil || st.poolKey == "" {
		return false
	}
	pc := m.pool[st.poolKey]
	return pc != nil && pc.client != nil
}

// ControlMasterShares returns, per pooled connection key, how many targets share it.
func (m *Manager) ControlMasterShares() map[string]int {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make(map[string]int, len(m.pool))
	for k, pc := range m.pool {
		out[k] = len(pc.refs)
	}
	return out
}

func controlKey(hc HostConfig) string {
	u := hc.User
	if u == "" {
		u = localUsername()
	}
	return u + "@" + hc.Address() + "|" + hc.ProxyJump
}

// acquire returns a pooled connection for target, dialing if needed. ControlMaster-enabled
// targets with identical user@host:port|proxyjump share one physical connection.
func (m *Manager) acquire(ctx context.Context, target protocol.SSHTargetConfig, hc HostConfig, passphrase string) (*pooledClient, error) {
	key := controlKey(hc)
	if !hc.ControlMasterEnabled() {
		key += "#" + target.ID
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, errors.New("ssh: manager closed")
	}
	st := m.stateLocked(target.ID)
	if st.poolKey != "" && st.poolKey != key {
		// Target configuration changed: release the old connection first.
		m.mu.Unlock()
		m.Disconnect(target.ID)
		m.mu.Lock()
		st = m.stateLocked(target.ID)
	}
	if pc := m.pool[key]; pc != nil {
		pc.refs[target.ID] = true
		st.poolKey = key
		ready := pc.ready
		m.mu.Unlock()
		// If the shared connection is mid-reconnect, wait for it briefly.
		select {
		case <-ready:
			return pc, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(m.opts.DialTimeout):
			return nil, errors.New("ssh: timed out waiting for shared connection to reconnect")
		}
	}
	m.mu.Unlock()

	dialCtx, cancel := context.WithTimeout(ctx, m.opts.DialTimeout*2)
	defer cancel()
	client, jumps, err := m.dialChain(dialCtx, hc, passphrase, 0)
	if err != nil {
		return nil, err
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		closeClients(client, jumps)
		return nil, errors.New("ssh: manager closed")
	}
	if existing := m.pool[key]; existing != nil {
		// Lost a dial race; reuse the winner.
		existing.refs[target.ID] = true
		m.stateLocked(target.ID).poolKey = key
		m.mu.Unlock()
		closeClients(client, jumps)
		return existing, nil
	}
	ready := make(chan struct{})
	close(ready)
	pc := &pooledClient{
		key:        key,
		hc:         hc,
		passphrase: passphrase,
		client:     client,
		jumps:      jumps,
		refs:       map[string]bool{target.ID: true},
		generation: 1,
		stop:       make(chan struct{}),
		ready:      ready,
	}
	m.pool[key] = pc
	m.stateLocked(target.ID).poolKey = key
	m.wg.Add(1)
	m.mu.Unlock()

	go m.monitor(pc)
	m.logf("ssh: connected %s (key %s)", hc.Address(), key)
	return pc, nil
}

func (m *Manager) currentClient(pc *pooledClient) *gossh.Client {
	m.mu.Lock()
	defer m.mu.Unlock()
	return pc.client
}

// clientFor returns the live SSH client for a target, auto-connecting (without bootstrap)
// when the target is known but not yet connected.
func (m *Manager) clientFor(ctx context.Context, targetID string) (*gossh.Client, error) {
	m.mu.Lock()
	var pc *pooledClient
	if st := m.targets[targetID]; st != nil && st.poolKey != "" {
		pc = m.pool[st.poolKey]
	}
	m.mu.Unlock()
	if pc == nil {
		target, hc, err := m.resolveTarget(ctx, targetID)
		if err != nil {
			return nil, err
		}
		m.updateState(target.ID, func(st *targetState) {
			st.target = target
			st.status = "connecting"
		})
		pc, err = m.acquire(ctx, target, hc, "")
		if err != nil {
			m.updateState(target.ID, func(st *targetState) {
				st.status = "error"
				st.lastErr = err.Error()
			})
			return nil, err
		}
		m.updateState(target.ID, func(st *targetState) {
			st.status = "online"
			st.lastErr = ""
			st.connectedAt = time.Now()
		})
	}
	for {
		m.mu.Lock()
		client := pc.client
		ready := pc.ready
		m.mu.Unlock()
		if client != nil {
			return client, nil
		}
		select {
		case <-ready:
		case <-pc.stop:
			return nil, ErrNotConnected
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

// Client exposes the live *ssh.Client for a target (auto-connecting if necessary).
func (m *Manager) Client(ctx context.Context, targetID string) (*gossh.Client, error) {
	return m.clientFor(ctx, targetID)
}

// DialRemote opens a TCP connection to addr as seen from the remote host (ssh -L semantics).
func (m *Manager) DialRemote(ctx context.Context, targetID, addr string) (net.Conn, error) {
	client, err := m.clientFor(ctx, targetID)
	if err != nil {
		return nil, err
	}
	return client.DialContext(ctx, "tcp", addr)
}

func (m *Manager) shutdownPooled(pc *pooledClient) {
	pc.stopOnce.Do(func() { close(pc.stop) })
	m.mu.Lock()
	client, jumps := pc.client, pc.jumps
	pc.client, pc.jumps = nil, nil
	m.mu.Unlock()
	closeClients(client, jumps)
}

func closeClients(client *gossh.Client, jumps []*gossh.Client) {
	if client != nil {
		_ = client.Close()
	}
	for i := len(jumps) - 1; i >= 0; i-- {
		_ = jumps[i].Close()
	}
}

// ============================================================================
// Keepalive & automatic reconnect
// ============================================================================

func keepalive(client *gossh.Client, timeout time.Duration) (time.Duration, error) {
	if client == nil {
		return 0, ErrNotConnected
	}
	start := time.Now()
	errCh := make(chan error, 1)
	go func() {
		_, _, err := client.SendRequest("keepalive@openssh.com", true, nil)
		errCh <- err
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case err := <-errCh:
		if err != nil {
			return 0, err
		}
		return time.Since(start), nil
	case <-timer.C:
		return 0, errors.New("ssh: keepalive timed out")
	}
}

func (m *Manager) monitor(pc *pooledClient) {
	defer m.wg.Done()
	for {
		m.mu.Lock()
		client := pc.client
		m.mu.Unlock()
		if client == nil {
			return
		}
		waitCh := make(chan struct{})
		go func() {
			_ = client.Wait()
			close(waitCh)
		}()

		ticker := time.NewTicker(m.opts.KeepaliveInterval)
		missed := 0
		dropped := false
		for !dropped {
			select {
			case <-m.ctx.Done():
				ticker.Stop()
				return
			case <-pc.stop:
				ticker.Stop()
				return
			case <-waitCh:
				dropped = true
			case <-ticker.C:
				rtt, err := keepalive(client, m.opts.KeepaliveTimeout)
				if err != nil {
					missed++
					if missed >= m.opts.MaxMissedKeepalives {
						_ = client.Close()
						dropped = true
					}
					continue
				}
				missed = 0
				m.recordRTT(pc, rtt)
			}
		}
		ticker.Stop()

		select {
		case <-pc.stop:
			return
		case <-m.ctx.Done():
			return
		default:
		}
		if !m.reconnect(pc) {
			return
		}
	}
}

func (m *Manager) recordRTT(pc *pooledClient, rtt time.Duration) {
	m.mu.Lock()
	pc.rtt = rtt
	refs := make([]string, 0, len(pc.refs))
	for id := range pc.refs {
		refs = append(refs, id)
	}
	m.mu.Unlock()
	for _, id := range refs {
		m.updateState(id, func(st *targetState) { st.rtt = rtt })
	}
}

func (m *Manager) refsOf(pc *pooledClient) []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]string, 0, len(pc.refs))
	for id := range pc.refs {
		out = append(out, id)
	}
	return out
}

// reconnect re-dials a dropped pooled connection with exponential backoff.
// Returns false when the pooled connection is abandoned.
func (m *Manager) reconnect(pc *pooledClient) bool {
	m.mu.Lock()
	oldClient, oldJumps := pc.client, pc.jumps
	pc.client, pc.jumps = nil, nil
	pc.ready = make(chan struct{})
	m.mu.Unlock()
	closeClients(oldClient, oldJumps)
	m.tunnelTransport.CloseIdleConnections()
	m.previewTransport.CloseIdleConnections()

	for _, id := range m.refsOf(pc) {
		m.updateState(id, func(st *targetState) {
			st.status = "connecting"
			st.lastErr = "connection lost; reconnecting"
		})
	}
	m.logf("ssh: connection %s dropped; reconnecting", pc.key)

	backoff := m.opts.ReconnectBackoff
	for attempt := 1; m.opts.ReconnectAttempts < 0 || attempt <= m.opts.ReconnectAttempts; attempt++ {
		select {
		case <-pc.stop:
			return false
		case <-m.ctx.Done():
			return false
		case <-time.After(backoff):
		}
		dialCtx, cancel := context.WithTimeout(m.ctx, m.opts.DialTimeout*2)
		client, jumps, err := m.dialChain(dialCtx, pc.hc, pc.passphrase, 0)
		cancel()
		if err == nil {
			m.mu.Lock()
			select {
			case <-pc.stop:
				m.mu.Unlock()
				closeClients(client, jumps)
				return false
			default:
			}
			pc.client = client
			pc.jumps = jumps
			pc.generation++
			close(pc.ready)
			m.mu.Unlock()
			rtt, _ := keepalive(client, m.opts.KeepaliveTimeout)
			m.recordRTT(pc, rtt)
			for _, id := range m.refsOf(pc) {
				m.updateState(id, func(st *targetState) {
					st.status = "online"
					st.lastErr = ""
					st.connectedAt = time.Now()
				})
			}
			m.logf("ssh: reconnected %s after %d attempt(s)", pc.key, attempt)
			return true
		}
		for _, id := range m.refsOf(pc) {
			msg := fmt.Sprintf("reconnect attempt %d failed: %v", attempt, err)
			m.updateState(id, func(st *targetState) { st.lastErr = msg })
		}
		backoff *= 2
		if backoff > 30*time.Second {
			backoff = 30 * time.Second
		}
	}

	// Give up: drop the pooled connection and mark sharers as errored.
	refs := m.refsOf(pc)
	m.mu.Lock()
	if m.pool[pc.key] == pc {
		delete(m.pool, pc.key)
	}
	for _, id := range refs {
		if st := m.targets[id]; st != nil && st.poolKey == pc.key {
			st.poolKey = ""
		}
	}
	m.mu.Unlock()
	pc.stopOnce.Do(func() { close(pc.stop) })
	for _, id := range refs {
		m.updateState(id, func(st *targetState) {
			st.status = "error"
			st.lastErr = "connection lost; reconnect attempts exhausted"
		})
	}
	return false
}

// Generation returns how many times a target's underlying connection has been (re)established.
func (m *Manager) Generation(targetID string) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	st := m.targets[targetID]
	if st == nil {
		return 0
	}
	if pc := m.pool[st.poolKey]; pc != nil {
		return pc.generation
	}
	return 0
}

// ============================================================================
// Dialing: ProxyJump chains, auth methods, host keys
// ============================================================================

func (m *Manager) resolveJumpHost(spec string) HostConfig {
	user, host, port := parseJumpSpec(spec)
	hc := m.loadSSHConfig().Resolve(host)
	if hc.HostName == "" {
		hc.HostName = host
	}
	if user != "" {
		hc.User = user
	}
	if port > 0 {
		hc.Port = port
	}
	return hc
}

func (m *Manager) dialChain(ctx context.Context, hc HostConfig, passphrase string, depth int) (*gossh.Client, []*gossh.Client, error) {
	if depth > maxProxyJumpDepth {
		return nil, nil, fmt.Errorf("ssh: ProxyJump chain deeper than %d hops", maxProxyJumpDepth)
	}
	var jumps []*gossh.Client
	var via *gossh.Client
	pj := strings.TrimSpace(hc.ProxyJump)
	if pj != "" && !strings.EqualFold(pj, "none") {
		for i, hop := range strings.Split(pj, ",") {
			hop = strings.TrimSpace(hop)
			if hop == "" {
				continue
			}
			jhc := m.resolveJumpHost(hop)
			var c *gossh.Client
			var err error
			if i == 0 && jhc.ProxyJump != "" && !strings.EqualFold(jhc.ProxyJump, "none") {
				var nested []*gossh.Client
				c, nested, err = m.dialChain(ctx, jhc, passphrase, depth+1)
				jumps = append(jumps, nested...)
			} else {
				jhc.ProxyJump = ""
				c, err = m.dialOne(ctx, jhc, via, passphrase)
			}
			if err != nil {
				closeClients(nil, jumps)
				return nil, nil, fmt.Errorf("ProxyJump hop %q (%s): %w", hop, jhc.Address(), err)
			}
			jumps = append(jumps, c)
			via = c
		}
	}
	client, err := m.dialOne(ctx, hc, via, passphrase)
	if err != nil {
		closeClients(nil, jumps)
		return nil, nil, err
	}
	return client, jumps, nil
}

func (m *Manager) dialOne(ctx context.Context, hc HostConfig, via *gossh.Client, passphrase string) (*gossh.Client, error) {
	addr := hc.Address()
	userName := hc.User
	if userName == "" {
		userName = localUsername()
	}
	auth, cleanup, authNotes := m.authMethods(hc, passphrase)
	defer cleanup()
	if len(auth) == 0 {
		return nil, fmt.Errorf("ssh %s@%s: no authentication methods available (%s)", userName, addr, strings.Join(authNotes, "; "))
	}
	cfg := &gossh.ClientConfig{
		User:            userName,
		Auth:            auth,
		HostKeyCallback: m.hostKeyCallbackFor(hc),
		Timeout:         m.opts.DialTimeout,
		ClientVersion:   "SSH-2.0-PrismRover_proverd",
	}

	var conn net.Conn
	var err error
	if via != nil {
		conn, err = via.DialContext(ctx, "tcp", addr)
	} else {
		d := net.Dialer{Timeout: m.opts.DialTimeout, KeepAlive: 30 * time.Second}
		conn, err = d.DialContext(ctx, "tcp", addr)
	}
	if err != nil {
		return nil, fmt.Errorf("dial %s: %w", addr, err)
	}

	// Bound the handshake by ctx and DialTimeout.
	deadline := time.Now().Add(m.opts.DialTimeout)
	if dl, ok := ctx.Deadline(); ok && dl.Before(deadline) {
		deadline = dl
	}
	_ = conn.SetDeadline(deadline)
	handshakeDone := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			_ = conn.Close()
		case <-handshakeDone:
		}
	}()
	c, chans, reqs, err := gossh.NewClientConn(conn, addr, cfg)
	close(handshakeDone)
	if err != nil {
		_ = conn.Close()
		if len(authNotes) > 0 && strings.Contains(err.Error(), "unable to authenticate") {
			return nil, fmt.Errorf("ssh handshake %s@%s: %w (%s)", userName, addr, err, strings.Join(authNotes, "; "))
		}
		return nil, fmt.Errorf("ssh handshake %s@%s: %w", userName, addr, err)
	}
	_ = conn.SetDeadline(time.Time{})
	return gossh.NewClient(c, chans, reqs), nil
}

// ErrPassphraseRequired reports an encrypted private key that needs a passphrase.
var ErrPassphraseRequired = errors.New("ssh: private key is passphrase-protected; supply passphrase")

func (m *Manager) authMethods(hc HostConfig, passphrase string) ([]gossh.AuthMethod, func(), []string) {
	var notes []string
	var fileSigners []gossh.Signer
	cleanup := func() {}

	files := hc.IdentityFiles
	explicit := len(files) > 0
	if !explicit {
		files = m.opts.DefaultIdentityFiles
		if len(files) == 0 {
			if home, err := os.UserHomeDir(); err == nil {
				for _, n := range []string{"id_ed25519", "id_ecdsa", "id_rsa"} {
					files = append(files, filepath.Join(home, ".ssh", n))
				}
			}
		}
	}
	for _, f := range files {
		path := ExpandPath(f)
		raw, err := os.ReadFile(path)
		if err != nil {
			if explicit {
				notes = append(notes, fmt.Sprintf("identity %s: %v", path, err))
			}
			continue
		}
		signer, err := gossh.ParsePrivateKey(raw)
		var missing *gossh.PassphraseMissingError
		if errors.As(err, &missing) {
			if passphrase == "" {
				notes = append(notes, fmt.Sprintf("identity %s: %v", path, ErrPassphraseRequired))
				continue
			}
			signer, err = gossh.ParsePrivateKeyWithPassphrase(raw, []byte(passphrase))
		}
		if err != nil {
			notes = append(notes, fmt.Sprintf("identity %s: %v", path, err))
			continue
		}
		fileSigners = append(fileSigners, signer)
	}

	var agentClient agent.ExtendedAgent
	if !m.opts.DisableAgent && runtime.GOOS != "windows" {
		sock := m.opts.AgentSocket
		if sock == "" {
			sock = os.Getenv("SSH_AUTH_SOCK")
		}
		if sock != "" {
			if conn, err := net.DialTimeout("unix", sock, 2*time.Second); err == nil {
				agentClient = agent.NewClient(conn)
				cleanup = func() { _ = conn.Close() }
			} else {
				notes = append(notes, fmt.Sprintf("ssh-agent %s: %v", sock, err))
			}
		}
	}

	var methods []gossh.AuthMethod
	if len(fileSigners) > 0 || agentClient != nil {
		methods = append(methods, gossh.PublicKeysCallback(func() ([]gossh.Signer, error) {
			signers := append([]gossh.Signer(nil), fileSigners...)
			if agentClient != nil {
				if as, err := agentClient.Signers(); err == nil {
					signers = append(signers, as...)
				}
			}
			return signers, nil
		}))
	}
	if passphrase != "" {
		// Allow the supplied secret to double as a password for password-auth hosts.
		pw := passphrase
		methods = append(methods,
			gossh.Password(pw),
			gossh.KeyboardInteractive(func(_, _ string, questions []string, _ []bool) ([]string, error) {
				answers := make([]string, len(questions))
				for i := range answers {
					answers[i] = pw
				}
				return answers, nil
			}),
		)
	}
	return methods, cleanup, notes
}

func (m *Manager) hostKeyCallbackFor(hc HostConfig) gossh.HostKeyCallback {
	if m.opts.HostKeyCallback != nil {
		return m.opts.HostKeyCallback
	}
	mode := m.opts.HostKeyMode
	switch hc.StrictHostKeyChecking {
	case "yes":
		mode = HostKeyStrict
	case "accept-new", "no", "off":
		mode = HostKeyTOFU
	}
	files := []string{m.opts.KnownHostsPath}
	if len(hc.UserKnownHostsFiles) > 0 && m.opts.KnownHostsPath == DefaultKnownHostsPath() {
		files = hc.UserKnownHostsFiles
	}
	key := string(mode) + "|" + strings.Join(files, "|")
	m.mu.Lock()
	kh := m.knownHosts[key]
	if kh == nil {
		kh = NewKnownHosts(mode, files...)
		m.knownHosts[key] = kh
	}
	m.mu.Unlock()
	return kh.HostKeyCallback()
}

// ============================================================================
// Remote command execution
// ============================================================================

// ExecResult is the outcome of a remote command.
type ExecResult struct {
	Stdout   string
	Stderr   string
	ExitCode int
}

// Exec runs a command on the target via `sh -c` semantics of the remote login shell.
func (m *Manager) Exec(ctx context.Context, targetID, cmd string, stdin io.Reader) (ExecResult, error) {
	client, err := m.clientFor(ctx, targetID)
	if err != nil {
		return ExecResult{}, err
	}
	return runRemote(ctx, client, cmd, stdin)
}

func runRemote(ctx context.Context, client *gossh.Client, cmd string, stdin io.Reader) (ExecResult, error) {
	sess, err := client.NewSession()
	if err != nil {
		return ExecResult{}, fmt.Errorf("open ssh session: %w", err)
	}
	defer sess.Close()
	var stdout, stderr limitedBuffer
	stdout.limit = 4 << 20
	stderr.limit = 1 << 20
	sess.Stdout = &stdout
	sess.Stderr = &stderr
	if stdin != nil {
		sess.Stdin = stdin
	}
	done := make(chan error, 1)
	go func() { done <- sess.Run(cmd) }()
	select {
	case err = <-done:
	case <-ctx.Done():
		_ = sess.Signal(gossh.SIGKILL)
		_ = sess.Close()
		return ExecResult{Stdout: stdout.String(), Stderr: stderr.String(), ExitCode: -1}, ctx.Err()
	}
	res := ExecResult{Stdout: stdout.String(), Stderr: stderr.String()}
	if err != nil {
		var exitErr *gossh.ExitError
		if errors.As(err, &exitErr) {
			res.ExitCode = exitErr.ExitStatus()
			return res, nil
		}
		var missing *gossh.ExitMissingError
		if errors.As(err, &missing) {
			res.ExitCode = -1
			return res, nil
		}
		return res, err
	}
	return res, nil
}

type limitedBuffer struct {
	mu    sync.Mutex
	buf   []byte
	limit int
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	room := b.limit - len(b.buf)
	if room > 0 {
		if len(p) <= room {
			b.buf = append(b.buf, p...)
		} else {
			b.buf = append(b.buf, p[:room]...)
		}
	}
	return len(p), nil
}

func (b *limitedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return string(b.buf)
}

// ============================================================================
// Remote PTY sessions
// ============================================================================

// RemotePTY is an interactive SSH PTY session (io.ReadWriteCloser + Resize).
type RemotePTY struct {
	session *gossh.Session
	stdin   io.WriteCloser
	reader  *io.PipeReader
	writer  *io.PipeWriter
	waitErr chan error
	once    sync.Once
	exitMu  sync.Mutex
	exit    int
	exited  bool
}

// OpenSSHPTY opens an interactive PTY on the target. An empty cmd starts the login shell.
func (m *Manager) OpenSSHPTY(ctx context.Context, targetID string, cols, rows int, cmd string) (*RemotePTY, error) {
	client, err := m.clientFor(ctx, targetID)
	if err != nil {
		return nil, err
	}
	if cols <= 0 {
		cols = 120
	}
	if rows <= 0 {
		rows = 32
	}
	sess, err := client.NewSession()
	if err != nil {
		return nil, fmt.Errorf("open ssh session: %w", err)
	}
	modes := gossh.TerminalModes{
		gossh.ECHO:          1,
		gossh.TTY_OP_ISPEED: 38400,
		gossh.TTY_OP_OSPEED: 38400,
	}
	if err := sess.RequestPty("xterm-256color", rows, cols, modes); err != nil {
		_ = sess.Close()
		return nil, fmt.Errorf("request pty: %w", err)
	}
	stdin, err := sess.StdinPipe()
	if err != nil {
		_ = sess.Close()
		return nil, err
	}
	pr, pw := io.Pipe()
	sess.Stdout = pw
	sess.Stderr = pw
	if cmd == "" {
		err = sess.Shell()
	} else {
		err = sess.Start(cmd)
	}
	if err != nil {
		_ = sess.Close()
		_ = pw.Close()
		return nil, fmt.Errorf("start remote shell: %w", err)
	}
	p := &RemotePTY{session: sess, stdin: stdin, reader: pr, writer: pw, waitErr: make(chan error, 1)}
	go func() {
		werr := sess.Wait()
		code := 0
		var exitErr *gossh.ExitError
		if errors.As(werr, &exitErr) {
			code = exitErr.ExitStatus()
		} else if werr != nil {
			code = -1
		}
		p.exitMu.Lock()
		p.exit, p.exited = code, true
		p.exitMu.Unlock()
		_ = pw.Close()
		p.waitErr <- werr
	}()
	return p, nil
}

func (p *RemotePTY) Read(b []byte) (int, error)  { return p.reader.Read(b) }
func (p *RemotePTY) Write(b []byte) (int, error) { return p.stdin.Write(b) }

// Resize sends a window-change request.
func (p *RemotePTY) Resize(cols, rows int) error {
	if cols <= 0 || rows <= 0 {
		return errors.New("ssh pty: cols and rows must be > 0")
	}
	return p.session.WindowChange(rows, cols)
}

// Wait blocks until the remote process exits and returns its exit code.
func (p *RemotePTY) Wait() (int, error) {
	err := <-p.waitErr
	p.waitErr <- err
	p.exitMu.Lock()
	defer p.exitMu.Unlock()
	return p.exit, err
}

// Close terminates the remote session.
func (p *RemotePTY) Close() error {
	p.once.Do(func() {
		_ = p.stdin.Close()
		_ = p.session.Signal(gossh.SIGHUP)
		_ = p.session.Close()
		_ = p.reader.Close()
	})
	return nil
}

// ============================================================================
// Hub Tunnel reverse proxy (/proxy/ssh/<targetId>/...)
// ============================================================================

const tunnelHostSuffix = ".ssh-tunnel.invalid"

func tunnelHost(targetID string, port int) string {
	return "t" + hex.EncodeToString([]byte(targetID)) + tunnelHostSuffix + ":" + strconv.Itoa(port)
}

func parseTunnelHost(addr string) (string, string, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return "", "", err
	}
	if !strings.HasSuffix(host, tunnelHostSuffix) || !strings.HasPrefix(host, "t") {
		return "", "", fmt.Errorf("ssh tunnel: unexpected host %q", host)
	}
	raw, err := hex.DecodeString(strings.TrimSuffix(host[1:], tunnelHostSuffix))
	if err != nil {
		return "", "", err
	}
	return string(raw), port, nil
}

func (m *Manager) dialTunnelHost(ctx context.Context, _, addr string) (net.Conn, error) {
	targetID, port, err := parseTunnelHost(addr)
	if err != nil {
		return nil, err
	}
	return m.DialRemote(ctx, targetID, net.JoinHostPort("127.0.0.1", port))
}

// remoteEndpoint returns the remote proverd loopback port and token, probing remote files if unknown.
func (m *Manager) remoteEndpoint(ctx context.Context, targetID string) (int, string, error) {
	m.mu.Lock()
	st := m.targets[targetID]
	var port int
	var token string
	if st != nil {
		port, token = st.remotePort, st.remoteToken
	}
	m.mu.Unlock()
	if port > 0 {
		return port, token, nil
	}
	if err := m.probeRemoteDaemon(ctx, targetID); err != nil {
		return 0, "", err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	st = m.targets[targetID]
	return st.remotePort, st.remoteToken, nil
}

// ProxyHandler serves /proxy/ssh/<targetId>/<path> by reverse-proxying HTTP and WebSocket
// traffic through the SSH connection to the remote proverd's loopback listener, injecting the
// remote daemon's bearer token so clients only ever authenticate against the hub.
func (m *Manager) ProxyHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if m.opts.Authorize != nil && !m.opts.Authorize(r) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		rest := strings.TrimPrefix(r.URL.Path, ProxyPathPrefix)
		if rest == r.URL.Path || rest == "" {
			http.Error(w, "missing target id", http.StatusBadRequest)
			return
		}
		targetID, upstreamPath, _ := strings.Cut(rest, "/")
		upstreamPath = "/" + upstreamPath
		port, token, err := m.remoteEndpoint(r.Context(), targetID)
		if err != nil {
			status := http.StatusBadGateway
			var rpcErr *protocol.RPCError
			if errors.As(err, &rpcErr) && rpcErr.Code == protocol.ErrCodeNotFound {
				status = http.StatusNotFound
			}
			http.Error(w, "remote proverd unavailable: "+err.Error(), status)
			return
		}
		prefix := ProxyPathPrefix + targetID
		rp := &httputil.ReverseProxy{
			Transport: m.tunnelTransport,
			Rewrite: func(pr *httputil.ProxyRequest) {
				pr.Out.URL.Scheme = "http"
				pr.Out.URL.Host = tunnelHost(targetID, port)
				pr.Out.URL.Path = upstreamPath
				pr.Out.URL.RawPath = ""
				q := pr.Out.URL.Query()
				q.Del("token")
				pr.Out.URL.RawQuery = q.Encode()
				pr.Out.Host = net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
				pr.Out.Header.Del("Cookie")
				if token != "" {
					pr.Out.Header.Set("Authorization", "Bearer "+token)
				} else {
					pr.Out.Header.Del("Authorization")
				}
				pr.SetXForwarded()
				pr.Out.Header.Set("X-Forwarded-Prefix", prefix)
				pr.Out.Header.Set("X-PrismRover-Target", targetID)
			},
			FlushInterval: -1,
			ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
				http.Error(w, "ssh tunnel proxy error: "+err.Error(), http.StatusBadGateway)
			},
		}
		rp.ServeHTTP(w, r)
	})
}

// ============================================================================
// helpers
// ============================================================================

func rttMillis(d time.Duration) int64 {
	if d <= 0 {
		return 0
	}
	ms := d.Milliseconds()
	if ms == 0 {
		ms = 1
	}
	return ms
}

func localUsername() string {
	if u, err := user.Current(); err == nil && u.Username != "" {
		name := u.Username
		if i := strings.LastIndex(name, `\`); i >= 0 {
			name = name[i+1:]
		}
		return name
	}
	if v := os.Getenv("USER"); v != "" {
		return v
	}
	return os.Getenv("USERNAME")
}

func randomHex(n int) string {
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		panic(fmt.Sprintf("crypto/rand failed: %v", err))
	}
	return hex.EncodeToString(buf)
}

func shQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// remoteShellPath renders a remote path for POSIX sh, expanding a leading ~ via $HOME.
func remoteShellPath(p string) string {
	if p == "~" {
		return `"$HOME"`
	}
	if strings.HasPrefix(p, "~/") {
		return `"$HOME"/` + shQuote(p[2:])
	}
	return shQuote(p)
}
