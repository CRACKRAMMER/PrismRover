package netroute

import (
	"context"
	"net/netip"
	"testing"
)

func TestClassifyAddress(t *testing.T) {
	tests := []struct {
		iface string
		ip    string
		want  Kind
	}{
		{"eth0", "192.168.1.42", KindLAN},
		{"wlan0", "10.0.0.15", KindLAN},
		{"tailscale0", "100.88.12.34", KindTailscale},
		{"utun4", "100.100.10.1", KindTailscale},
		{"utun4", "fd7a:115c:a1e0::1234", KindTailscale},
		{"ztks4abc12", "10.147.20.5", KindZeroTier},
		{"ZeroTier One [abcd]", "172.25.0.10", KindZeroTier},
		{"eth0", "2408:8207:1234::1", KindIPv6},
		{"lo", "127.0.0.1", KindLoopback},
		{"docker0", "172.17.0.1", ""},
		{"br-abc123", "172.18.0.1", ""},
	}
	for _, tc := range tests {
		ip := netip.MustParseAddr(tc.ip)
		got, _ := ClassifyAddress(tc.iface, ip)
		if got != tc.want {
			t.Errorf("ClassifyAddress(%q, %q) = %q, want %q", tc.iface, tc.ip, got, tc.want)
		}
	}
}

func TestResolveBindAddrAndAdvertisedEndpoints(t *testing.T) {
	disc := DiscoveryResult{
		HasLAN:           true,
		HasTailscale:     true,
		TailscaleDNSName: "mac-studio.tailnet.ts.net",
		HasZeroTier:      true,
		HasPublicIPv6:    true,
		Routes: []Route{
			{Kind: KindLAN, Interface: "en0", IP: "192.168.1.10", Priority: 10},
			{Kind: KindTailscale, Interface: "utun3", IP: "100.64.0.5", DNSName: "mac-studio.tailnet.ts.net", Priority: 20},
			{Kind: KindZeroTier, Interface: "zt0", IP: "10.147.17.9", Priority: 30},
			{Kind: KindIPv6, Interface: "en0", IP: "2409:8a00::42", Priority: 40},
			{Kind: KindLoopback, Interface: "lo0", IP: "127.0.0.1", Priority: 90},
		},
	}

	cases := map[string]string{
		"local":     "127.0.0.1:7420",
		"auto":      ":7420",
		"lan":       "192.168.1.10:7420",
		"tailscale": "100.64.0.5:7420",
		"zerotier":  "10.147.17.9:7420",
	}
	for mode, want := range cases {
		got, err := ResolveBindAddr(mode, 7420, disc)
		if err != nil {
			t.Fatalf("ResolveBindAddr(%q): %v", mode, err)
		}
		if got != want {
			t.Errorf("ResolveBindAddr(%q) = %q, want %q", mode, got, want)
		}
	}

	eps := BuildAdvertisedEndpoints(disc, 7420, "wss")
	wantEps := []string{
		"wss://192.168.1.10:7420/ws",
		"wss://mac-studio.tailnet.ts.net:7420/ws",
		"wss://100.64.0.5:7420/ws",
		"wss://10.147.17.9:7420/ws",
		"wss://[2409:8a00::42]:7420/ws",
	}
	if len(eps) != len(wantEps) {
		t.Fatalf("endpoints len=%d (%v), want %d (%v)", len(eps), eps, len(wantEps), wantEps)
	}
	for i := range wantEps {
		if eps[i] != wantEps[i] {
			t.Errorf("endpoint[%d] = %q, want %q", i, eps[i], wantEps[i])
		}
	}

	// Smoke-test live Discover on current host does not panic.
	_ = Discover(context.Background())
}
