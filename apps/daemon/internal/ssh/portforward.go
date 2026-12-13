package ssh

import (
	"bufio"
	"context"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

// PreviewPathPrefix is the mount point for forwarded dev-server previews.
const PreviewPathPrefix = "/preview/"

// LocalTargetID identifies forwards served directly from the hub host (local worktrees).
const LocalTargetID = "local"

const previewCookiePrefix = "prover_preview_"

// forward is one active port forward (local reverse proxy or SSH tunnel).
type forward struct {
	mu     sync.Mutex
	info   protocol.PortForward
	dial   func(ctx context.Context) (net.Conn, error)
	ln     net.Listener
	conns  map[net.Conn]struct{}
	secret string
	closed bool
	wg     sync.WaitGroup
}

func (f *forward) snapshot() protocol.PortForward {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.info
}

func (f *forward) track(c net.Conn) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.closed {
		return false
	}
	f.conns[c] = struct{}{}
	return true
}

func (f *forward) untrack(c net.Conn) {
	f.mu.Lock()
	delete(f.conns, c)
	f.mu.Unlock()
}

func (f *forward) close() {
	f.mu.Lock()
	if f.closed {
		f.mu.Unlock()
		return
	}
	f.closed = true
	f.info.Status = "closed"
	ln := f.ln
	conns := make([]net.Conn, 0, len(f.conns))
	for c := range f.conns {
		conns = append(conns, c)
	}
	f.mu.Unlock()
	if ln != nil {
		_ = ln.Close()
	}
	for _, c := range conns {
		_ = c.Close()
	}
	f.wg.Wait()
}

// ForwardPort exposes remoteHost:remotePort (as seen from the target) on a hub loopback port
// and under PreviewHandler at /preview/<forwardId>/. targetId "" or "local" forwards from the
// hub host itself (local worktree dev servers); any other targetId tunnels through SSH.
func (m *Manager) ForwardPort(ctx context.Context, p protocol.PortForwardParams) (protocol.PortForwardResult, error) {
	if p.RemotePort <= 0 || p.RemotePort > 65535 {
		return protocol.PortForwardResult{}, protocol.NewRPCError(protocol.ErrCodeInvalidParams, "remotePort must be between 1 and 65535")
	}
	if p.LocalPort < 0 || p.LocalPort > 65535 {
		return protocol.PortForwardResult{}, protocol.NewRPCError(protocol.ErrCodeInvalidParams, "localPort must be between 0 and 65535")
	}
	remoteHost := strings.TrimSpace(p.RemoteHost)
	if remoteHost == "" {
		remoteHost = "127.0.0.1"
	}
	targetID := strings.TrimSpace(p.TargetID)
	if targetID == "" {
		targetID = LocalTargetID
	}
	remoteAddr := net.JoinHostPort(remoteHost, strconv.Itoa(p.RemotePort))

	var dial func(ctx context.Context) (net.Conn, error)
	if targetID == LocalTargetID {
		dial = func(ctx context.Context) (net.Conn, error) {
			d := net.Dialer{Timeout: 10 * time.Second}
			return d.DialContext(ctx, "tcp", remoteAddr)
		}
	} else {
		target, _, err := m.resolveTarget(ctx, targetID)
		if err != nil {
			return protocol.PortForwardResult{}, err
		}
		targetID = target.ID
		if _, err := m.clientFor(ctx, targetID); err != nil {
			return protocol.PortForwardResult{}, protocol.NewRPCError(protocol.ErrCodeSSHError, err.Error())
		}
		dial = func(ctx context.Context) (net.Conn, error) {
			return m.DialRemote(ctx, targetID, remoteAddr)
		}
	}

	id := "pf_" + randomHex(6)
	f := &forward{
		dial:   dial,
		conns:  make(map[net.Conn]struct{}),
		secret: randomHex(16),
		info: protocol.PortForward{
			ID:         id,
			TargetID:   targetID,
			WorktreeID: p.WorktreeID,
			RemoteHost: remoteHost,
			RemotePort: p.RemotePort,
			ProxyURL:   PreviewPathPrefix + id + "/",
			Label:      p.Label,
			Status:     "active",
			CreatedAt:  time.Now().UTC().Format(time.RFC3339Nano),
		},
	}

	// Local forwards to a loopback dev server need no extra listener unless a distinct
	// localPort was requested; SSH forwards always get a hub loopback listener (ssh -L).
	needListener := targetID != LocalTargetID || (p.LocalPort != 0 && p.LocalPort != p.RemotePort) || !isLoopbackHost(remoteHost)
	if needListener {
		ln, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(p.LocalPort)))
		if err != nil {
			return protocol.PortForwardResult{}, protocol.NewRPCError(protocol.ErrCodeConflict, fmt.Sprintf("listen on local port %d: %v", p.LocalPort, err))
		}
		f.ln = ln
		f.info.LocalPort = ln.Addr().(*net.TCPAddr).Port
		f.wg.Add(1)
		go m.serveForward(f)
	} else {
		f.info.LocalPort = p.RemotePort
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		f.close()
		return protocol.PortForwardResult{}, errors.New("ssh: manager closed")
	}
	m.forwards[id] = f
	m.mu.Unlock()
	m.logf("port forward %s: 127.0.0.1:%d -> %s via %s", id, f.info.LocalPort, remoteAddr, targetID)
	return protocol.PortForwardResult{Forward: f.snapshot()}, nil
}

func (m *Manager) serveForward(f *forward) {
	defer f.wg.Done()
	for {
		c, err := f.ln.Accept()
		if err != nil {
			f.mu.Lock()
			closed := f.closed
			if !closed {
				f.info.Status = "error"
			}
			f.mu.Unlock()
			return
		}
		if !f.track(c) {
			_ = c.Close()
			return
		}
		f.wg.Add(1)
		go func(local net.Conn) {
			defer f.wg.Done()
			defer f.untrack(local)
			defer local.Close()
			ctx, cancel := context.WithTimeout(m.ctx, 20*time.Second)
			upstream, err := f.dial(ctx)
			cancel()
			if err != nil {
				m.logf("port forward %s: dial upstream: %v", f.info.ID, err)
				return
			}
			if !f.track(upstream) {
				_ = upstream.Close()
				return
			}
			defer f.untrack(upstream)
			defer upstream.Close()
			pipeConns(local, upstream)
		}(c)
	}
}

// pipeConns copies bidirectionally and half-closes where supported.
func pipeConns(a, b net.Conn) {
	done := make(chan struct{}, 2)
	cp := func(dst, src net.Conn) {
		_, _ = io.Copy(dst, src)
		if cw, ok := dst.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		} else {
			_ = dst.Close()
		}
		done <- struct{}{}
	}
	go cp(a, b)
	go cp(b, a)
	<-done
	<-done
}

// ListForwards returns active forwards filtered by worktreeID and/or targetID.
func (m *Manager) ListForwards(worktreeID, targetID string) []protocol.PortForward {
	m.mu.Lock()
	fwds := make([]*forward, 0, len(m.forwards))
	for _, f := range m.forwards {
		fwds = append(fwds, f)
	}
	m.mu.Unlock()
	out := make([]protocol.PortForward, 0, len(fwds))
	for _, f := range fwds {
		info := f.snapshot()
		if worktreeID != "" && info.WorktreeID != worktreeID {
			continue
		}
		if targetID != "" && info.TargetID != targetID {
			continue
		}
		out = append(out, info)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt < out[j].CreatedAt })
	return out
}

// CloseForward stops a forward and its active connections.
func (m *Manager) CloseForward(id string) bool {
	m.mu.Lock()
	f := m.forwards[id]
	delete(m.forwards, id)
	m.mu.Unlock()
	if f == nil {
		return false
	}
	f.close()
	m.previewTransport.CloseIdleConnections()
	return true
}

// CloseForwardsForTarget closes every forward bound to a target (e.g. when deleting it).
func (m *Manager) CloseForwardsForTarget(targetID string) int {
	n := 0
	for _, f := range m.ListForwards("", targetID) {
		if m.CloseForward(f.ID) {
			n++
		}
	}
	return n
}

// ============================================================================
// /preview/<forwardId>/... reverse proxy
// ============================================================================

const previewHostSuffix = ".preview.invalid"

func previewHost(id string) string {
	return "f" + hex.EncodeToString([]byte(id)) + previewHostSuffix + ":80"
}

func (m *Manager) dialPreviewHost(ctx context.Context, _, addr string) (net.Conn, error) {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	if !strings.HasPrefix(host, "f") || !strings.HasSuffix(host, previewHostSuffix) {
		return nil, fmt.Errorf("preview: unexpected host %q", host)
	}
	raw, err := hex.DecodeString(strings.TrimSuffix(host[1:], previewHostSuffix))
	if err != nil {
		return nil, err
	}
	m.mu.Lock()
	f := m.forwards[string(raw)]
	m.mu.Unlock()
	if f == nil {
		return nil, fmt.Errorf("preview: forward %s not found", raw)
	}
	return f.dial(ctx)
}

// PreviewHandler serves /preview/<forwardId>/<path> by reverse-proxying HTTP and WebSocket
// (HMR) traffic to the forwarded dev server. When Options.Authorize is set, the first
// authorized request (e.g. iframe src with ?token=) receives a per-forward HttpOnly cookie so
// subsequent sub-resource requests from the embedded page are authorized too.
func (m *Manager) PreviewHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rest := strings.TrimPrefix(r.URL.Path, PreviewPathPrefix)
		if rest == r.URL.Path || rest == "" {
			http.Error(w, "missing forward id", http.StatusBadRequest)
			return
		}
		id, sub, hasSlash := strings.Cut(rest, "/")
		m.mu.Lock()
		f := m.forwards[id]
		m.mu.Unlock()
		if f == nil {
			http.Error(w, "port forward not found", http.StatusNotFound)
			return
		}
		prefix := PreviewPathPrefix + id
		cookieName := previewCookiePrefix + id
		if m.opts.Authorize != nil {
			authorized := false
			if c, err := r.Cookie(cookieName); err == nil && subtle.ConstantTimeCompare([]byte(c.Value), []byte(f.secret)) == 1 {
				authorized = true
			} else if m.opts.Authorize(r) {
				authorized = true
				http.SetCookie(w, &http.Cookie{
					Name:     cookieName,
					Value:    f.secret,
					Path:     prefix,
					HttpOnly: true,
					SameSite: http.SameSiteLaxMode,
					Secure:   r.TLS != nil,
				})
			}
			if !authorized {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
		}
		if !hasSlash {
			target := prefix + "/"
			if q := stripTokenQuery(r.URL.RawQuery); q != "" {
				target += "?" + q
			}
			http.Redirect(w, r, target, http.StatusTemporaryRedirect)
			return
		}
		info := f.snapshot()
		hostHeader := net.JoinHostPort("localhost", strconv.Itoa(info.RemotePort))
		if !isLoopbackHost(info.RemoteHost) {
			hostHeader = net.JoinHostPort(info.RemoteHost, strconv.Itoa(info.RemotePort))
		}
		rp := &httputil.ReverseProxy{
			Transport: m.previewTransport,
			Rewrite: func(pr *httputil.ProxyRequest) {
				pr.Out.URL.Scheme = "http"
				pr.Out.URL.Host = previewHost(id)
				pr.Out.URL.Path = "/" + sub
				pr.Out.URL.RawPath = ""
				pr.Out.URL.RawQuery = stripTokenQuery(pr.In.URL.RawQuery)
				pr.Out.Host = hostHeader
				pr.Out.Header.Del("Authorization")
				stripCookie(pr.Out, cookieName)
				pr.SetXForwarded()
				pr.Out.Header.Set("X-Forwarded-Prefix", prefix)
			},
			ModifyResponse: func(resp *http.Response) error {
				if loc := resp.Header.Get("Location"); strings.HasPrefix(loc, "/") && !strings.HasPrefix(loc, "//") && !strings.HasPrefix(loc, prefix+"/") {
					resp.Header.Set("Location", prefix+loc)
				}
				// Allow embedding in the Preview pane iframe served by the hub.
				resp.Header.Del("X-Frame-Options")
				return nil
			},
			FlushInterval: -1,
			ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
				http.Error(w, "preview upstream error: "+err.Error(), http.StatusBadGateway)
			},
		}
		rp.ServeHTTP(w, r)
	})
}

func stripTokenQuery(raw string) string {
	if raw == "" || !strings.Contains(raw, "token=") {
		return raw
	}
	parts := strings.Split(raw, "&")
	kept := parts[:0]
	for _, p := range parts {
		if strings.HasPrefix(p, "token=") || p == "token" {
			continue
		}
		kept = append(kept, p)
	}
	return strings.Join(kept, "&")
}

func stripCookie(r *http.Request, name string) {
	cookies := r.Cookies()
	r.Header.Del("Cookie")
	for _, c := range cookies {
		if c.Name == name {
			continue
		}
		r.AddCookie(c)
	}
}

func isLoopbackHost(h string) bool {
	if strings.EqualFold(h, "localhost") {
		return true
	}
	ip := net.ParseIP(strings.Trim(h, "[]"))
	return ip != nil && ip.IsLoopback()
}

// ============================================================================
// Local listening-port discovery
// ============================================================================

// DiscoveredPort is a local TCP port in LISTEN state that likely hosts a dev server.
type DiscoveredPort struct {
	Port    int    `json:"port"`
	Address string `json:"address"`
	Label   string `json:"label,omitempty"`
}

var wellKnownDevPorts = map[int]string{
	3000: "Next.js / React / Rails", 3001: "Dev server", 4000: "Dev server", 4200: "Angular",
	4321: "Astro", 5000: "Flask / Dev server", 5173: "Vite", 5174: "Vite", 5500: "Live Server",
	6006: "Storybook", 8000: "Django / HTTP", 8080: "HTTP", 8081: "HTTP / Metro", 8787: "Wrangler",
	8888: "Jupyter", 9000: "Dev server", 1420: "Tauri (Vite)", 19006: "Expo Web",
}

// DiscoverLocalPorts lists localhost-reachable TCP listeners (>= 1024) on the hub host. On
// Linux it parses /proc/net/tcp{,6}; elsewhere it probes well-known dev-server ports.
func (m *Manager) DiscoverLocalPorts(ctx context.Context) ([]DiscoveredPort, error) {
	return DiscoverLocalPorts(ctx, m.excludedPorts())
}

func (m *Manager) excludedPorts() map[int]bool {
	ex := map[int]bool{}
	m.mu.Lock()
	for _, f := range m.forwards {
		f.mu.Lock()
		if f.ln != nil {
			ex[f.info.LocalPort] = true
		}
		f.mu.Unlock()
	}
	m.mu.Unlock()
	return ex
}

// DiscoverLocalPorts is the standalone discovery helper; exclude omits ports (e.g. proverd's own).
func DiscoverLocalPorts(ctx context.Context, exclude map[int]bool) ([]DiscoveredPort, error) {
	found := map[int]DiscoveredPort{}
	procOK := false
	for _, file := range []string{"/proc/net/tcp", "/proc/net/tcp6"} {
		entries, err := parseProcNetTCP(file)
		if err != nil {
			continue
		}
		procOK = true
		for _, e := range entries {
			if e.Port < 1024 || exclude[e.Port] {
				continue
			}
			if _, dup := found[e.Port]; dup {
				continue
			}
			found[e.Port] = DiscoveredPort{Port: e.Port, Address: e.Address, Label: wellKnownDevPorts[e.Port]}
		}
	}
	if !procOK {
		var mu sync.Mutex
		var wg sync.WaitGroup
		for port, label := range wellKnownDevPorts {
			if exclude[port] {
				continue
			}
			wg.Add(1)
			go func(port int, label string) {
				defer wg.Done()
				d := net.Dialer{Timeout: 300 * time.Millisecond}
				c, err := d.DialContext(ctx, "tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
				if err != nil {
					return
				}
				_ = c.Close()
				mu.Lock()
				found[port] = DiscoveredPort{Port: port, Address: "127.0.0.1", Label: label}
				mu.Unlock()
			}(port, label)
		}
		wg.Wait()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	out := make([]DiscoveredPort, 0, len(found))
	for _, p := range found {
		out = append(out, p)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Port < out[j].Port })
	return out, nil
}

type procListen struct {
	Address string
	Port    int
}

// parseProcNetTCP returns LISTEN sockets reachable via loopback (bound to loopback or wildcard).
func parseProcNetTCP(path string) ([]procListen, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var out []procListen
	sc := bufio.NewScanner(f)
	first := true
	for sc.Scan() {
		if first {
			first = false
			continue
		}
		fields := strings.Fields(sc.Text())
		if len(fields) < 4 || fields[3] != "0A" { // 0A = TCP_LISTEN
			continue
		}
		hostHex, portHex, ok := strings.Cut(fields[1], ":")
		if !ok {
			continue
		}
		port, err := strconv.ParseUint(portHex, 16, 16)
		if err != nil {
			continue
		}
		ip := decodeProcIP(hostHex)
		if ip == nil || !(ip.IsLoopback() || ip.IsUnspecified()) {
			continue
		}
		out = append(out, procListen{Address: ip.String(), Port: int(port)})
	}
	return out, sc.Err()
}

// decodeProcIP decodes /proc/net/tcp hex addresses (little-endian 32-bit words).
func decodeProcIP(h string) net.IP {
	raw, err := hex.DecodeString(h)
	if err != nil || (len(raw) != 4 && len(raw) != 16) {
		return nil
	}
	ip := make(net.IP, len(raw))
	for i := 0; i < len(raw); i += 4 {
		ip[i], ip[i+1], ip[i+2], ip[i+3] = raw[i+3], raw[i+2], raw[i+1], raw[i]
	}
	return ip
}
