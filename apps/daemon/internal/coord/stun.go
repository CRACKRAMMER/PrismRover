package coord

import (
	"context"
	"fmt"
	"net"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/stun/v3"
)

// STUNServer is a lightweight, zero-log RFC 5389 UDP STUN Binding responder.
// IMPORTANT (SPEC.md §4.1):
//   - Must listen directly on the host public UDP interface (default :3478), NEVER
//     proxied behind Nginx UDP or Cloudflare Tunnel, so clients observe true public IP:Port.
//   - Strictly Binding-only (No-TURN): Allocate / CreatePermission / Send / ChannelBind
//     requests are unconditionally dropped (Fail-Closed).
type STUNServer struct {
	conn    *net.UDPConn
	limiter *ipRateLimiter
	closed  atomic.Bool
	done    chan struct{}

	requestsTotal atomic.Uint64
	droppedTotal  atomic.Uint64
}

// StartSTUN binds a UDP socket on listenAddr (e.g. ":3478" or "127.0.0.1:0")
// and begins serving RFC 5389 STUN Binding responses.
func StartSTUN(listenAddr string) (*STUNServer, error) {
	if listenAddr == "" {
		listenAddr = ":3478"
	}
	udpAddr, err := net.ResolveUDPAddr("udp", listenAddr)
	if err != nil {
		return nil, fmt.Errorf("resolve stun udp addr %q: %w", listenAddr, err)
	}
	conn, err := net.ListenUDP("udp", udpAddr)
	if err != nil {
		return nil, fmt.Errorf("listen stun udp %q: %w", listenAddr, err)
	}
	s := &STUNServer{
		conn:    conn,
		limiter: newIPRateLimiter(30, 60), // 30 req/s burst 60 per IP prevents reflection abuse
		done:    make(chan struct{}),
	}
	go s.serveLoop()
	return s, nil
}

// Addr returns the bound UDP address.
func (s *STUNServer) Addr() string {
	if s == nil || s.conn == nil {
		return ""
	}
	return s.conn.LocalAddr().String()
}

// Stats returns aggregate STUN packet counters (never storing client IPs).
func (s *STUNServer) Stats() (served, dropped uint64) {
	return s.requestsTotal.Load(), s.droppedTotal.Load()
}

// Close stops the STUN UDP server cleanly.
func (s *STUNServer) Close() error {
	if s == nil || !s.closed.CompareAndSwap(false, true) {
		return nil
	}
	err := s.conn.Close()
	<-s.done
	return err
}

func (s *STUNServer) serveLoop() {
	defer close(s.done)
	buf := make([]byte, 1500)
	for {
		n, remoteAddr, err := s.conn.ReadFromUDP(buf)
		if err != nil {
			if s.closed.Load() {
				return
			}
			continue
		}
		if n < 20 || remoteAddr == nil {
			s.droppedTotal.Add(1)
			continue
		}
		if !s.limiter.allow(remoteAddr.IP.String()) {
			s.droppedTotal.Add(1)
			continue
		}
		pkt := buf[:n]
		if !stun.IsMessage(pkt) {
			s.droppedTotal.Add(1)
			continue
		}
		req := new(stun.Message)
		req.Raw = pkt
		if err := req.Decode(); err != nil {
			s.droppedTotal.Add(1)
			continue
		}
		// Strictly allow ONLY STUN Binding Requests — drop TURN Allocate & everything else (No-TURN).
		if req.Type != stun.BindingRequest {
			s.droppedTotal.Add(1)
			continue
		}

		ip := remoteAddr.IP
		if v4 := ip.To4(); v4 != nil {
			ip = v4
		}
		resp, err := stun.Build(
			req,
			stun.BindingSuccess,
			&stun.XORMappedAddress{IP: ip, Port: remoteAddr.Port},
			&stun.MappedAddress{IP: ip, Port: remoteAddr.Port},
			stun.Software("prover-coord"),
			stun.Fingerprint,
		)
		if err != nil {
			s.droppedTotal.Add(1)
			continue
		}
		if _, err := s.conn.WriteToUDP(resp.Raw, remoteAddr); err == nil {
			s.requestsTotal.Add(1)
		}
	}
}

// ProbeSTUN performs a lightweight RFC 5389 Binding request against stunAddr and returns
// the server-reflexive IP:Port observed by the STUN server.
func ProbeSTUN(ctx context.Context, stunAddr string) (mappedIP string, mappedPort int, rtt time.Duration, err error) {
	dialer := &net.Dialer{Timeout: 4 * time.Second}
	conn, err := dialer.DialContext(ctx, "udp", stunAddr)
	if err != nil {
		return "", 0, 0, fmt.Errorf("dial stun %s: %w", stunAddr, err)
	}
	defer conn.Close()

	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	} else {
		_ = conn.SetDeadline(time.Now().Add(4 * time.Second))
	}

	req, err := stun.Build(stun.TransactionID, stun.BindingRequest, stun.Fingerprint)
	if err != nil {
		return "", 0, 0, err
	}

	start := time.Now()
	if _, err := conn.Write(req.Raw); err != nil {
		return "", 0, 0, err
	}

	buf := make([]byte, 1500)
	n, err := conn.Read(buf)
	if err != nil {
		return "", 0, 0, err
	}
	rtt = time.Since(start)

	res := new(stun.Message)
	res.Raw = buf[:n]
	if err := res.Decode(); err != nil {
		return "", 0, rtt, err
	}
	if res.TransactionID != req.TransactionID {
		return "", 0, rtt, fmt.Errorf("stun transaction ID mismatch")
	}

	var xorAddr stun.XORMappedAddress
	if err := xorAddr.GetFrom(res); err == nil {
		return xorAddr.IP.String(), xorAddr.Port, rtt, nil
	}
	var mapped stun.MappedAddress
	if err := mapped.GetFrom(res); err == nil {
		return mapped.IP.String(), mapped.Port, rtt, nil
	}
	return "", 0, rtt, fmt.Errorf("stun response missing mapped address")
}

// ipRateLimiter is an in-memory per-IP token bucket that keeps no persistent logs.
type ipRateLimiter struct {
	mu      sync.Mutex
	rate    float64
	burst   float64
	buckets map[string]*tokenBucket
	lastGC  time.Time
}

type tokenBucket struct {
	tokens float64
	last   time.Time
}

func newIPRateLimiter(ratePerSec, burst float64) *ipRateLimiter {
	return &ipRateLimiter{
		rate:    ratePerSec,
		burst:   burst,
		buckets: make(map[string]*tokenBucket),
		lastGC:  time.Now(),
	}
}

func (l *ipRateLimiter) allow(ip string) bool {
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()

	if now.Sub(l.lastGC) > 2*time.Minute && len(l.buckets) > 1024 {
		for k, b := range l.buckets {
			if now.Sub(b.last) > 5*time.Minute {
				delete(l.buckets, k)
			}
		}
		l.lastGC = now
	}

	b := l.buckets[ip]
	if b == nil {
		b = &tokenBucket{tokens: l.burst - 1, last: now}
		l.buckets[ip] = b
		return true
	}
	elapsed := now.Sub(b.last).Seconds()
	b.last = now
	b.tokens += elapsed * l.rate
	if b.tokens > l.burst {
		b.tokens = l.burst
	}
	if b.tokens < 1 {
		return false
	}
	b.tokens -= 1
	return true
}
