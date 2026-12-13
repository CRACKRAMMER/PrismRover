package netroute

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/netip"
	"os/exec"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Kind identifies the network plane of a discovered local endpoint.
type Kind string

const (
	KindLAN       Kind = "lan"
	KindTailscale Kind = "tailscale"
	KindZeroTier  Kind = "zerotier"
	KindIPv6      Kind = "ipv6"
	KindLoopback  Kind = "loopback"
)

// Route describes one candidate network address on the local machine.
type Route struct {
	Kind      Kind   `json:"kind"`
	Interface string `json:"interface"`
	IP        string `json:"ip"`
	DNSName   string `json:"dnsName,omitempty"`
	Priority  int    `json:"priority"` // lower is preferred
}

// DiscoveryResult summarizes all detected local network planes without interfering with host daemons.
type DiscoveryResult struct {
	Routes           []Route `json:"routes"`
	HasLAN           bool    `json:"hasLan"`
	HasTailscale     bool    `json:"hasTailscale"`
	TailscaleDNSName string  `json:"tailscaleDnsName,omitempty"`
	HasZeroTier      bool    `json:"hasZeroTier"`
	HasPublicIPv6    bool    `json:"hasPublicIpv6"`
}

var (
	tailscaleCGNAT = netip.MustParsePrefix("100.64.0.0/10")
	tailscaleULA   = netip.MustParsePrefix("fd7a:115c:a1e0::/48")
)

// Discover inspects host network interfaces (read-only) to classify LAN, Tailscale, ZeroTier, and IPv6 routes.
// Strictly non-intrusive: never starts, stops, or claims host tailscaled or zerotier-one.
func Discover(ctx context.Context) DiscoveryResult {
	ifaces, err := net.Interfaces()
	if err != nil {
		return DiscoveryResult{}
	}

	tsDNS := queryTailscaleMagicDNS(ctx)
	var routes []Route
	seen := make(map[string]struct{})

	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			ip := extractIP(a)
			if !ip.IsValid() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() {
				continue
			}
			kind, prio := ClassifyAddress(iface.Name, ip)
			if kind == "" {
				continue
			}
			ipStr := ip.String()
			key := string(kind) + "|" + ipStr
			if _, ok := seen[key]; ok {
				continue
			}
			seen[key] = struct{}{}
			r := Route{
				Kind:      kind,
				Interface: iface.Name,
				IP:        ipStr,
				Priority:  prio,
			}
			if kind == KindTailscale && tsDNS != "" {
				r.DNSName = tsDNS
			}
			routes = append(routes, r)
		}
	}

	sort.Slice(routes, func(i, j int) bool {
		if routes[i].Priority != routes[j].Priority {
			return routes[i].Priority < routes[j].Priority
		}
		return routes[i].IP < routes[j].IP
	})

	res := DiscoveryResult{
		Routes:           routes,
		TailscaleDNSName: tsDNS,
	}
	for _, r := range routes {
		switch r.Kind {
		case KindLAN:
			res.HasLAN = true
		case KindTailscale:
			res.HasTailscale = true
		case KindZeroTier:
			res.HasZeroTier = true
		case KindIPv6:
			res.HasPublicIPv6 = true
		}
	}
	return res
}

// ClassifyAddress classifies an interface + IP pair into PrismRover's priority tiers:
//
//	LAN (10) -> Tailscale (20) -> ZeroTier (30) -> Public IPv6 (40) -> Loopback (90).
func ClassifyAddress(ifaceName string, ip netip.Addr) (Kind, int) {
	ip = ip.Unmap()
	if !ip.IsValid() {
		return "", 999
	}
	if ip.IsLoopback() {
		return KindLoopback, 90
	}

	lower := strings.ToLower(strings.TrimSpace(ifaceName))

	// ZeroTier virtual interfaces are named zt* on Linux/macOS or contain "zerotier" on Windows.
	if strings.HasPrefix(lower, "zt") || strings.Contains(lower, "zerotier") {
		if ip.Is4() {
			return KindZeroTier, 30
		}
		return KindZeroTier, 31
	}

	// Tailscale IPv4 CGNAT (100.64.0.0/10) or Tailscale IPv6 ULA (fd7a:115c:a1e0::/48).
	if (ip.Is4() && tailscaleCGNAT.Contains(ip)) || (ip.Is6() && tailscaleULA.Contains(ip)) || strings.HasPrefix(lower, "tailscale") {
		if ip.Is4() {
			return KindTailscale, 20
		}
		return KindTailscale, 21
	}

	// Skip common container/bridge interfaces when selecting LAN addresses.
	if isContainerBridge(lower) {
		return "", 999
	}

	if ip.Is4() {
		if ip.IsPrivate() {
			return KindLAN, 10
		}
		return "", 999
	}

	// IPv6: ULA is LAN-local; global unicast is directly routable across the Internet.
	if ip.IsPrivate() {
		return KindLAN, 15
	}
	if ip.IsGlobalUnicast() {
		return KindIPv6, 40
	}
	return "", 999
}

// ResolveBindAddr resolves a --bind flag (local | auto | lan | tailscale | zerotier) into a TCP listen address.
func ResolveBindAddr(mode string, port int, disc DiscoveryResult) (string, error) {
	if port <= 0 || port > 65535 {
		return "", fmt.Errorf("invalid port %d", port)
	}
	p := strconv.Itoa(port)
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "", "local":
		return net.JoinHostPort("127.0.0.1", p), nil
	case "auto", "all":
		return ":" + p, nil
	case "lan":
		for _, r := range disc.Routes {
			if r.Kind == KindLAN {
				return net.JoinHostPort(r.IP, p), nil
			}
		}
		return "", fmt.Errorf("netroute: no active LAN interface found")
	case "tailscale":
		for _, r := range disc.Routes {
			if r.Kind == KindTailscale {
				return net.JoinHostPort(r.IP, p), nil
			}
		}
		return "", fmt.Errorf("netroute: no active Tailscale interface (100.64.0.0/10) found")
	case "zerotier":
		for _, r := range disc.Routes {
			if r.Kind == KindZeroTier {
				return net.JoinHostPort(r.IP, p), nil
			}
		}
		return "", fmt.Errorf("netroute: no active ZeroTier (zt*) interface found")
	default:
		// Allow explicit IP address bind as well.
		if ip, err := netip.ParseAddr(mode); err == nil {
			return net.JoinHostPort(ip.String(), p), nil
		}
		return "", fmt.Errorf("netroute: unsupported bind mode %q (use local|auto|lan|tailscale|zerotier)", mode)
	}
}

// BuildAdvertisedEndpoints generates priority-ordered direct WebSocket endpoints
// (excluding loopback) suitable for registering with prover-coord.
func BuildAdvertisedEndpoints(disc DiscoveryResult, port int, scheme string) []string {
	if scheme == "" {
		scheme = "wss"
	}
	p := strconv.Itoa(port)
	out := make([]string, 0, len(disc.Routes)+1)
	seen := make(map[string]struct{})
	add := func(u string) {
		if _, ok := seen[u]; ok {
			return
		}
		seen[u] = struct{}{}
		out = append(out, u)
	}

	// Emit routes in priority order; include Tailscale MagicDNS right alongside Tailscale IP.
	magicAdded := false
	for _, r := range disc.Routes {
		if r.Kind == KindLoopback {
			continue
		}
		if r.Kind == KindTailscale && disc.TailscaleDNSName != "" && !magicAdded {
			add(fmt.Sprintf("%s://%s/ws", scheme, net.JoinHostPort(disc.TailscaleDNSName, p)))
			magicAdded = true
		}
		add(fmt.Sprintf("%s://%s/ws", scheme, net.JoinHostPort(r.IP, p)))
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func extractIP(a net.Addr) netip.Addr {
	switch v := a.(type) {
	case *net.IPNet:
		if addr, ok := netip.AddrFromSlice(v.IP); ok {
			return addr.Unmap()
		}
	case *net.IPAddr:
		if addr, ok := netip.AddrFromSlice(v.IP); ok {
			return addr.Unmap()
		}
	}
	return netip.Addr{}
}

func isContainerBridge(lower string) bool {
	prefixes := []string{"docker", "br-", "veth", "virbr", "cni", "flannel", "kube", "podman"}
	for _, p := range prefixes {
		if strings.HasPrefix(lower, p) {
			return true
		}
	}
	return false
}

// queryTailscaleMagicDNS performs a fast, read-only `tailscale status --json` lookup if the CLI exists.
func queryTailscaleMagicDNS(ctx context.Context) string {
	path, err := exec.LookPath("tailscale")
	if err != nil {
		return ""
	}
	tctx, cancel := context.WithTimeout(ctx, 1200*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(tctx, path, "status", "--json").Output()
	if err != nil || len(out) == 0 {
		return ""
	}
	var parsed struct {
		BackendState string `json:"BackendState"`
		Self         struct {
			DNSName string `json:"DNSName"`
		} `json:"Self"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		return ""
	}
	if parsed.BackendState != "Running" {
		return ""
	}
	return strings.TrimSuffix(strings.TrimSpace(parsed.Self.DNSName), ".")
}
