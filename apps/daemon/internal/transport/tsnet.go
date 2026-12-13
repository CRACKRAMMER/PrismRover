package transport

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/tsnet"
)

const (
	// HeaderTailscaleUser carries the verified Tailscale WhoIs user login (or display name)
	// injected by PrismRover's tsnet middleware on tailnet-served requests.
	HeaderTailscaleUser = "X-PrismRover-Tailscale-User"
	// HeaderTailscaleNode carries the verified Tailscale MagicDNS node name from WhoIs.
	HeaderTailscaleNode = "X-PrismRover-Tailscale-Node"
)

// TailscalePeerIdentity holds the peer identity resolved from Tailscale LocalClient().WhoIs.
type TailscalePeerIdentity struct {
	LoginName   string
	DisplayName string
	NodeName    string
}

// EffectiveUser returns the preferred user identifier (LoginName, falling back to DisplayName).
func (p TailscalePeerIdentity) EffectiveUser() string {
	if p.LoginName != "" {
		return p.LoginName
	}
	return p.DisplayName
}

// IsEmpty reports whether no Tailscale user or node identity was populated.
func (p TailscalePeerIdentity) IsEmpty() bool {
	return p.LoginName == "" && p.DisplayName == "" && p.NodeName == ""
}

// WhoIsLookup resolves a Tailscale peer identity for a given remote address.
type WhoIsLookup func(ctx context.Context, remoteAddr string) (TailscalePeerIdentity, error)

type tailscalePeerContextKey struct{}

// WithTailscalePeer returns a derived context carrying peer.
func WithTailscalePeer(ctx context.Context, peer TailscalePeerIdentity) context.Context {
	return context.WithValue(ctx, tailscalePeerContextKey{}, peer)
}

// TailscalePeerFromContext extracts a verified TailscalePeerIdentity from ctx, if present.
func TailscalePeerFromContext(ctx context.Context) (TailscalePeerIdentity, bool) {
	if ctx == nil {
		return TailscalePeerIdentity{}, false
	}
	peer, ok := ctx.Value(tailscalePeerContextKey{}).(TailscalePeerIdentity)
	return peer, ok && !peer.IsEmpty()
}

// TsnetOptions configures the embedded Tailscale tsnet listener.
type TsnetOptions struct {
	Hostname  string
	StateDir  string
	AuthKey   string
	Ephemeral bool
	OnLog     func(format string, args ...any)
	OnAuthURL func(url string)
}

// TsnetNode wraps a running embedded Tailscale node with automatic HTTPS/WSS TLS.
type TsnetNode struct {
	Server      *tsnet.Server
	LocalClient *local.Client
	Listener    net.Listener
	DNSName     string
	HTTPSURL    string
	WSSURL      string
}

// StartTsnet brings up an embedded Tailscale tsnet node and opens an auto-TLS
// listener on :443 so Web PWA, Desktop, and Android clients connect over trusted wss://.
func StartTsnet(ctx context.Context, opts TsnetOptions) (*TsnetNode, error) {
	if opts.Hostname == "" {
		return nil, fmt.Errorf("tsnet hostname is required")
	}
	if opts.StateDir != "" {
		if err := os.MkdirAll(opts.StateDir, 0o700); err != nil {
			return nil, fmt.Errorf("create tsnet state dir %s: %w", opts.StateDir, err)
		}
	}

	authKey := opts.AuthKey
	if authKey == "" {
		authKey = os.Getenv("TS_AUTHKEY")
	}

	srv := &tsnet.Server{
		Hostname:  opts.Hostname,
		Dir:       opts.StateDir,
		AuthKey:   authKey,
		Ephemeral: opts.Ephemeral,
	}

	srv.Logf = func(format string, args ...any) {
		msg := fmt.Sprintf(format, args...)
		if opts.OnAuthURL != nil && strings.Contains(msg, "https://login.tailscale.com/") {
			for _, field := range strings.Fields(msg) {
				if strings.HasPrefix(field, "https://login.tailscale.com/") {
					opts.OnAuthURL(strings.TrimRight(field, ".,;)"))
					break
				}
			}
		}
		if opts.OnLog != nil {
			opts.OnLog(format, args...)
		}
	}

	status, err := srv.Up(ctx)
	if err != nil {
		_ = srv.Close()
		return nil, fmt.Errorf("bring up tsnet node %q: %w", opts.Hostname, err)
	}

	dnsName := ""
	if status != nil && status.Self != nil {
		dnsName = strings.TrimSuffix(status.Self.DNSName, ".")
	}
	if dnsName == "" {
		if domains := srv.CertDomains(); len(domains) > 0 {
			dnsName = strings.TrimSuffix(domains[0], ".")
		}
	}
	if dnsName == "" {
		_ = srv.Close()
		return nil, fmt.Errorf("tsnet connected but MagicDNS name is unavailable; enable MagicDNS & HTTPS in Tailscale admin")
	}

	ln, err := srv.ListenTLS("tcp", ":443")
	if err != nil {
		_ = srv.Close()
		return nil, fmt.Errorf("tsnet ListenTLS :443 on %s: %w", dnsName, err)
	}

	lc, err := srv.LocalClient()
	if err != nil {
		_ = ln.Close()
		_ = srv.Close()
		return nil, fmt.Errorf("tsnet LocalClient on %s: %w", dnsName, err)
	}

	return &TsnetNode{
		Server:      srv,
		LocalClient: lc,
		Listener:    ln,
		DNSName:     dnsName,
		HTTPSURL:    "https://" + dnsName,
		WSSURL:      "wss://" + dnsName + "/ws",
	}, nil
}

// WhoIs resolves the Tailscale peer identity for remoteAddr via LocalClient().WhoIs.
func (n *TsnetNode) WhoIs(ctx context.Context, remoteAddr string) (TailscalePeerIdentity, error) {
	if n == nil {
		return TailscalePeerIdentity{}, errors.New("tsnet node is nil")
	}
	if strings.TrimSpace(remoteAddr) == "" {
		return TailscalePeerIdentity{}, errors.New("remote address is empty")
	}
	lc := n.LocalClient
	if lc == nil && n.Server != nil {
		var err error
		lc, err = n.Server.LocalClient()
		if err != nil {
			return TailscalePeerIdentity{}, err
		}
	}
	if lc == nil {
		return TailscalePeerIdentity{}, errors.New("tsnet local client unavailable")
	}

	lookupCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()

	who, err := lc.WhoIs(lookupCtx, remoteAddr)
	if err != nil {
		return TailscalePeerIdentity{}, err
	}
	if who == nil {
		return TailscalePeerIdentity{}, errors.New("empty whois response")
	}

	var peer TailscalePeerIdentity
	if who.UserProfile != nil {
		peer.LoginName = who.UserProfile.LoginName
		peer.DisplayName = who.UserProfile.DisplayName
	}
	if who.Node != nil {
		peer.NodeName = strings.TrimSuffix(who.Node.Name, ".")
	}
	return peer, nil
}

// WrapHandler wraps next with Tailscale WhoIs peer identity middleware on tsnet-served
// requests while leaving downstream token authentication strictly enforced.
func (n *TsnetNode) WrapHandler(next http.Handler, onPeer func(r *http.Request, peer TailscalePeerIdentity)) http.Handler {
	if n == nil {
		return next
	}
	return WrapWithTailscaleWhoIs(next, n.WhoIs, onPeer)
}

// WrapWithTailscaleWhoIs returns an HTTP middleware that strips any client-supplied
// PrismRover Tailscale identity headers, resolves the peer identity via lookup, attaches
// X-PrismRover-Tailscale-User / X-PrismRover-Tailscale-Node and context metadata when
// available, and delegates to next without bypassing token auth.
func WrapWithTailscaleWhoIs(next http.Handler, lookup WhoIsLookup, onPeer func(r *http.Request, peer TailscalePeerIdentity)) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		req := r.Clone(r.Context())
		req.Header.Del(HeaderTailscaleUser)
		req.Header.Del(HeaderTailscaleNode)

		if lookup != nil && req.RemoteAddr != "" {
			if peer, err := lookup(req.Context(), req.RemoteAddr); err == nil && !peer.IsEmpty() {
				if user := peer.EffectiveUser(); user != "" {
					req.Header.Set(HeaderTailscaleUser, user)
				}
				if peer.NodeName != "" {
					req.Header.Set(HeaderTailscaleNode, peer.NodeName)
				}
				req = req.WithContext(WithTailscalePeer(req.Context(), peer))
				if onPeer != nil {
					onPeer(req, peer)
				}
			}
		}

		next.ServeHTTP(w, req)
	})
}

// Close shuts down the TLS listener and embedded Tailscale node.
func (n *TsnetNode) Close() error {
	if n == nil {
		return nil
	}
	var firstErr error
	if n.Listener != nil {
		if err := n.Listener.Close(); err != nil {
			firstErr = err
		}
	}
	if n.Server != nil {
		if err := n.Server.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}
