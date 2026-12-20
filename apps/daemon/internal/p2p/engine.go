package p2p

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/pion/webrtc/v4"

	"github.com/prism-rover/prover/apps/daemon/internal/pty"
	"github.com/prism-rover/prover/apps/daemon/internal/transport"
)

const (
	// ChannelControl carries high-priority JSON-RPC 2.0 control plane frames.
	ChannelControl = "dc_control"
	// ChannelPTYPrefix prefixes binary PTY/SSH stream DataChannels (`dc_pty_<sessionId>`).
	ChannelPTYPrefix = "dc_pty_"
	// ChannelPortPrefix prefixes binary TCP port-forward DataChannels (`dc_port_<port>`).
	ChannelPortPrefix = "dc_port_"
)

var (
	// ErrTurnForbidden is returned whenever any TURN relay ICE server is configured (Fail-Closed No-TURN).
	ErrTurnForbidden = errors.New("p2p: TURN relay is strictly forbidden (Fail-Closed No-TURN)")
	// ErrFingerprintMismatch indicates the peer's SDP or DTLS certificate did not match its pinned SHA-256 fingerprint.
	ErrFingerprintMismatch = errors.New("p2p: remote DTLS SHA-256 fingerprint mismatch")
)

// ValidateICEServers strictly enforces Fail-Closed No-TURN: ONLY stun:/stuns: URLs are permitted.
func ValidateICEServers(servers []webrtc.ICEServer) error {
	for _, srv := range servers {
		for _, u := range srv.URLs {
			low := strings.ToLower(strings.TrimSpace(u))
			if low == "" {
				continue
			}
			if strings.HasPrefix(low, "turn:") || strings.HasPrefix(low, "turns:") {
				return fmt.Errorf("%w: rejected %q", ErrTurnForbidden, u)
			}
			if !strings.HasPrefix(low, "stun:") && !strings.HasPrefix(low, "stuns:") {
				return fmt.Errorf("%w: unsupported ICE URL scheme %q", ErrTurnForbidden, u)
			}
		}
	}
	return nil
}

// PortResolver resolves a portId or port number to a local TCP target (e.g. "127.0.0.1:3000").
type PortResolver func(portID string) (string, error)

// HostEngine accepts incoming WebRTC P2P connections for a proverd host and routes
// SCTP DataChannels (dc_control, dc_pty_*, dc_port_*) directly into local daemon subsystems.
type HostEngine struct {
	// Set before signaling starts. Managed hosts require a local pairing in addition to coordinator identity.
	Authorize func(fingerprint string) (string, func() string)

	identity        *DeviceIdentity
	server          *transport.Server
	ptyMgr          *pty.Manager
	portResolver    PortResolver
	iceServers      []webrtc.ICEServer
	includeLoopback bool

	mu    sync.Mutex
	peers map[string]*PeerSession // peerDeviceID -> active PeerSession
}

// PeerSession tracks one active P2P WebRTC PeerConnection and its bound virtual session.
type PeerSession struct {
	device        string
	role          func() string
	PeerID        string
	PinnedFP      string
	PC            *webrtc.PeerConnection
	ctx           context.Context
	cancel        context.CancelFunc
	mu            sync.Mutex
	virtualSess   *transport.VirtualSession
	cleanupHooks  []func()
	pendingICE    []webrtc.ICECandidateInit
	remoteDescSet bool
}

// Close closes the WebRTC PeerConnection and releases all attached virtual/PTY/port resources.
func (ps *PeerSession) Close() error {
	ps.cancel()
	ps.mu.Lock()
	vs := ps.virtualSess
	ps.virtualSess = nil
	hooks := ps.cleanupHooks
	ps.cleanupHooks = nil
	ps.mu.Unlock()

	if vs != nil {
		vs.Close()
	}
	for _, fn := range hooks {
		fn()
	}
	if ps.PC != nil {
		return ps.PC.Close()
	}
	return nil
}

// NewHostEngine creates a pure-P2P WebRTC host engine with Fail-Closed No-TURN enforcement.
func NewHostEngine(identity *DeviceIdentity, srv *transport.Server, ptyMgr *pty.Manager, iceServers []webrtc.ICEServer, portResolver PortResolver) (*HostEngine, error) {
	if err := ValidateICEServers(iceServers); err != nil {
		return nil, err
	}
	if portResolver == nil {
		portResolver = defaultLocalPortResolver
	}
	return &HostEngine{
		identity:     identity,
		server:       srv,
		ptyMgr:       ptyMgr,
		portResolver: portResolver,
		iceServers:   append([]webrtc.ICEServer(nil), iceServers...),
		peers:        make(map[string]*PeerSession),
	}, nil
}

// SetICEServers updates the STUN-only ICE server list (still enforcing No-TURN).
func (e *HostEngine) SetICEServers(servers []webrtc.ICEServer) error {
	if err := ValidateICEServers(servers); err != nil {
		return err
	}
	e.mu.Lock()
	e.iceServers = append([]webrtc.ICEServer(nil), servers...)
	e.mu.Unlock()
	return nil
}

// SetIncludeLoopback enables loopback ICE candidates (useful for local tests and same-host P2P).
func (e *HostEngine) SetIncludeLoopback(include bool) {
	e.mu.Lock()
	e.includeLoopback = include
	e.mu.Unlock()
}

func newWebRTCAPI(includeLoopback bool) *webrtc.API {
	if !includeLoopback {
		return webrtc.NewAPI()
	}
	var se webrtc.SettingEngine
	se.SetIncludeLoopbackCandidate(true)
	return webrtc.NewAPI(webrtc.WithSettingEngine(se))
}

// HandleOffer validates the peer's pinned DTLS SHA-256 fingerprint, builds a STUN-only WebRTC
// PeerConnection, mounts DataChannel handlers, and returns the SDP Answer.
func (e *HostEngine) HandleOffer(
	parent context.Context,
	peerID string,
	pinnedFingerprint string,
	offer webrtc.SessionDescription,
	onICECandidate func(webrtc.ICECandidateInit),
) (webrtc.SessionDescription, *PeerSession, error) {
	var device string
	var role func() string
	if e.Authorize != nil {
		device, role = e.Authorize(pinnedFingerprint)
		if device == "" || role == nil || role() == "" {
			return webrtc.SessionDescription{}, nil, errors.New("device not paired")
		}
	}
	if strings.Contains(offer.SDP, " typ relay") {
		return webrtc.SessionDescription{}, nil, ErrTurnForbidden
	}
	// 1. Pre-handshake SDP DTLS SHA-256 fingerprint pin check.
	if pinnedFingerprint != "" {
		sdpFP := ExtractSDPFingerprint(offer.SDP)
		if !VerifyFingerprint(pinnedFingerprint, sdpFP) {
			return webrtc.SessionDescription{}, nil, fmt.Errorf("%w: sdp=%q expected=%q", ErrFingerprintMismatch, sdpFP, pinnedFingerprint)
		}
	}

	e.mu.Lock()
	iceCopy := append([]webrtc.ICEServer(nil), e.iceServers...)
	incLoopback := e.includeLoopback
	e.mu.Unlock()

	if err := ValidateICEServers(iceCopy); err != nil {
		return webrtc.SessionDescription{}, nil, err
	}

	api := newWebRTCAPI(incLoopback)
	pc, err := api.NewPeerConnection(webrtc.Configuration{
		ICEServers:   iceCopy,
		Certificates: []webrtc.Certificate{e.identity.WebRTCCertificate()},
		// Strictly allow direct host / IPv6 / srflx candidates only (never relay).
		ICETransportPolicy: webrtc.ICETransportPolicyAll,
	})
	if err != nil {
		return webrtc.SessionDescription{}, nil, fmt.Errorf("create peer connection: %w", err)
	}

	ctx, cancel := context.WithCancel(parent)
	sess := &PeerSession{
		device: device, role: role,
		PeerID:   peerID,
		PinnedFP: pinnedFingerprint,
		PC:       pc,
		ctx:      ctx,
		cancel:   cancel,
	}

	// Replace any stale session for this peer.
	e.mu.Lock()
	if prev := e.peers[peerID]; prev != nil {
		go func(old *PeerSession) { _ = old.Close() }(prev)
	}
	e.peers[peerID] = sess
	e.mu.Unlock()

	pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c == nil || onICECandidate == nil {
			return
		}
		// Never emit relay candidates even if anything unexpected occurs.
		if c.Typ == webrtc.ICECandidateTypeRelay {
			return
		}
		onICECandidate(c.ToJSON())
	})

	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		switch state {
		case webrtc.PeerConnectionStateConnected:
			// Post-DTLS handshake active certificate pin enforcement!
			if pinnedFingerprint != "" {
				if err := verifyActiveDTLSPin(pc, pinnedFingerprint); err != nil {
					_ = sess.Close()
					return
				}
			}
		case webrtc.PeerConnectionStateFailed, webrtc.PeerConnectionStateClosed:
			e.removePeer(peerID, sess)
			_ = sess.Close()
		}
	})

	pc.OnDataChannel(func(dc *webrtc.DataChannel) {
		e.attachDataChannel(sess, dc)
	})

	if err := pc.SetRemoteDescription(offer); err != nil {
		_ = sess.Close()
		e.removePeer(peerID, sess)
		return webrtc.SessionDescription{}, nil, fmt.Errorf("set remote offer: %w", err)
	}
	sess.mu.Lock()
	sess.remoteDescSet = true
	queued := sess.pendingICE
	sess.pendingICE = nil
	sess.mu.Unlock()
	for _, cand := range queued {
		_ = pc.AddICECandidate(cand)
	}

	answer, err := pc.CreateAnswer(nil)
	if err != nil {
		_ = sess.Close()
		e.removePeer(peerID, sess)
		return webrtc.SessionDescription{}, nil, fmt.Errorf("create answer: %w", err)
	}
	if err := pc.SetLocalDescription(answer); err != nil {
		_ = sess.Close()
		e.removePeer(peerID, sess)
		return webrtc.SessionDescription{}, nil, fmt.Errorf("set local answer: %w", err)
	}
	return answer, sess, nil
}

// AddRemoteICECandidate adds a trickled ICE candidate for an active peer (dropping any relay candidate).
func (e *HostEngine) AddRemoteICECandidate(peerID string, cand webrtc.ICECandidateInit) error {
	if strings.Contains(strings.ToLower(cand.Candidate), " typ relay") {
		return ErrTurnForbidden
	}
	e.mu.Lock()
	sess := e.peers[peerID]
	e.mu.Unlock()
	if sess == nil {
		return fmt.Errorf("p2p: unknown peer %q", peerID)
	}
	sess.mu.Lock()
	ready := sess.remoteDescSet
	if !ready {
		sess.pendingICE = append(sess.pendingICE, cand)
		sess.mu.Unlock()
		return nil
	}
	sess.mu.Unlock()
	return sess.PC.AddICECandidate(cand)
}

// ActivePeerCount returns the number of active P2P peer sessions.
func (e *HostEngine) ActivePeerCount() int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return len(e.peers)
}

// CloseAll tears down all active P2P peer connections.
func (e *HostEngine) CloseAll() {
	e.mu.Lock()
	all := make([]*PeerSession, 0, len(e.peers))
	for _, p := range e.peers {
		all = append(all, p)
	}
	e.peers = make(map[string]*PeerSession)
	e.mu.Unlock()
	for _, p := range all {
		_ = p.Close()
	}
}

func (e *HostEngine) removePeer(peerID string, sess *PeerSession) {
	e.mu.Lock()
	if e.peers[peerID] == sess {
		delete(e.peers, peerID)
	}
	e.mu.Unlock()
}

func (e *HostEngine) attachDataChannel(sess *PeerSession, dc *webrtc.DataChannel) {
	label := dc.Label()
	// Paired clients use the same authorized PTY RPCs as WSS. Never
	// attach an unguarded binary PTY or arbitrary TCP channel.
	if sess.role != nil && (label != ChannelControl || sess.role() == "") {
		_ = dc.Close()
		return
	}
	switch {
	case label == ChannelControl:
		e.wireControlChannel(sess, dc)
	case strings.HasPrefix(label, ChannelPTYPrefix):
		sessionID := strings.TrimPrefix(label, ChannelPTYPrefix)
		e.wirePTYChannel(sess, dc, sessionID)
	case strings.HasPrefix(label, ChannelPortPrefix):
		portID := strings.TrimPrefix(label, ChannelPortPrefix)
		e.wirePortChannel(sess, dc, portID)
	default:
		_ = dc.Close()
	}
}

func (e *HostEngine) wireControlChannel(sess *PeerSession, dc *webrtc.DataChannel) {
	if e.server == nil {
		_ = dc.Close()
		return
	}
	var vs *transport.VirtualSession
	var vsMu sync.Mutex
	var openOnce sync.Once

	ensureOpen := func() *transport.VirtualSession {
		openOnce.Do(func() {
			if sess.PinnedFP != "" {
				if err := verifyActiveDTLSPin(sess.PC, sess.PinnedFP); err != nil {
					_ = sess.Close()
					return
				}
			}
			if sess.role != nil && sess.role() == "" {
				_ = sess.Close()
				return
			}
			opened := e.server.OpenPairedSession(sess.ctx, func(frame []byte) error {
				if sess.role == nil {
					return dc.SendText(string(frame))
				}
				if sess.role() == "" {
					return errors.New("revoked")
				}
				// Ordered binary continuation frames followed by the last text frame.
				for len(frame) > 16000 {
					n := 16000
					for n > 0 && !utf8.RuneStart(frame[n]) {
						n--
					}
					if err := dc.Send(frame[:n]); err != nil {
						return err
					}
					frame = frame[n:]
				}
				return dc.SendText(string(frame))
			}, sess.device, sess.role, func() { _ = sess.Close() })
			vsMu.Lock()
			vs = opened
			vsMu.Unlock()
			sess.mu.Lock()
			sess.virtualSess = opened
			sess.mu.Unlock()
		})
		vsMu.Lock()
		defer vsMu.Unlock()
		return vs
	}

	dc.OnOpen(func() {
		_ = ensureOpen()
	})

	var partial []byte
	dc.OnMessage(func(msg webrtc.DataChannelMessage) {
		if cur := ensureOpen(); cur != nil {
			if sess.role != nil {
				if len(partial)+len(msg.Data) > 16<<20 {
					_ = dc.Close()
					return
				}
				if !msg.IsString {
					partial = append(partial, msg.Data...)
					return
				}
				msg.Data = append(partial, msg.Data...)
				partial = nil
			}
			cur.HandleFrame(msg.Data)
		}
	})

	dc.OnClose(func() {
		vsMu.Lock()
		cur := vs
		vs = nil
		vsMu.Unlock()
		if cur != nil {
			cur.Close()
		}
	})

	if dc.ReadyState() == webrtc.DataChannelStateOpen {
		_ = ensureOpen()
	}
}

func (e *HostEngine) wirePTYChannel(sess *PeerSession, dc *webrtc.DataChannel, sessionID string) {
	if e.ptyMgr == nil || sessionID == "" {
		_ = dc.Close()
		return
	}
	var openOnce sync.Once
	var detachOnce sync.Once
	var detachFn func()
	stopStream := make(chan struct{})

	cleanup := func() {
		detachOnce.Do(func() {
			close(stopStream)
			if detachFn != nil {
				detachFn()
			}
		})
	}

	ensureOpen := func() {
		openOnce.Do(func() {
			if sess.PinnedFP != "" {
				if err := verifyActiveDTLSPin(sess.PC, sess.PinnedFP); err != nil {
					_ = sess.Close()
					return
				}
			}
			clientID := "p2p_pty_" + sess.PeerID + "_" + sessionID
			att, err := e.ptyMgr.Attach(sessionID, clientID, 0)
			if err != nil {
				_ = dc.Close()
				return
			}
			detachFn = att.Detach
			sess.mu.Lock()
			sess.cleanupHooks = append(sess.cleanupHooks, cleanup)
			sess.mu.Unlock()

			// Stream ring-buffer replay first, then live binary chunks prefixed with 8-byte big-endian seq.
			go func() {
				if len(att.Snapshot) > 0 {
					if err := sendPTYBinaryFrame(dc, att.Seq, att.Snapshot); err != nil {
						cleanup()
						return
					}
				}
				for {
					select {
					case <-sess.ctx.Done():
						cleanup()
						return
					case <-stopStream:
						return
					case chunk, ok := <-att.Stream:
						if !ok {
							_ = dc.Close()
							return
						}
						if err := sendPTYBinaryFrame(dc, chunk.Seq, chunk.Data); err != nil {
							cleanup()
							return
						}
					}
				}
			}()
		})
	}

	dc.OnOpen(ensureOpen)

	dc.OnMessage(func(msg webrtc.DataChannelMessage) {
		ensureOpen()
		if len(msg.Data) > 0 {
			_, _ = e.ptyMgr.WriteUser(sessionID, msg.Data)
		}
	})

	dc.OnClose(cleanup)

	if dc.ReadyState() == webrtc.DataChannelStateOpen {
		ensureOpen()
	}
}

func (e *HostEngine) wirePortChannel(sess *PeerSession, dc *webrtc.DataChannel, portID string) {
	targetAddr, err := e.portResolver(portID)
	if err != nil {
		_ = dc.Close()
		return
	}
	var tcpConn net.Conn
	var mu sync.Mutex

	cleanup := func() {
		mu.Lock()
		c := tcpConn
		tcpConn = nil
		mu.Unlock()
		if c != nil {
			_ = c.Close()
		}
	}

	dc.OnOpen(func() {
		if sess.PinnedFP != "" {
			if err := verifyActiveDTLSPin(sess.PC, sess.PinnedFP); err != nil {
				_ = sess.Close()
				return
			}
		}
		d := net.Dialer{Timeout: 5 * time.Second}
		c, derr := d.DialContext(sess.ctx, "tcp", targetAddr)
		if derr != nil {
			_ = dc.Close()
			return
		}
		mu.Lock()
		tcpConn = c
		mu.Unlock()
		sess.mu.Lock()
		sess.cleanupHooks = append(sess.cleanupHooks, cleanup)
		sess.mu.Unlock()

		go func() {
			defer func() {
				cleanup()
				_ = dc.Close()
			}()
			buf := make([]byte, 32*1024)
			for {
				n, rerr := c.Read(buf)
				if n > 0 {
					if serr := dc.Send(buf[:n]); serr != nil {
						return
					}
				}
				if rerr != nil {
					if !errors.Is(rerr, io.EOF) {
						return
					}
					return
				}
			}
		}()
	})

	dc.OnMessage(func(msg webrtc.DataChannelMessage) {
		mu.Lock()
		c := tcpConn
		mu.Unlock()
		if c != nil && len(msg.Data) > 0 {
			_, _ = c.Write(msg.Data)
		}
	})

	dc.OnClose(cleanup)
}

func sendPTYBinaryFrame(dc *webrtc.DataChannel, seq uint64, data []byte) error {
	// Chunk large replays into 32 KiB SCTP-friendly binary frames: [8-byte big-endian seq][raw bytes].
	const maxChunk = 32 * 1024
	for offset := 0; offset < len(data); offset += maxChunk {
		end := offset + maxChunk
		if end > len(data) {
			end = len(data)
		}
		frame := make([]byte, 8+(end-offset))
		remaining := uint64(len(data) - end)
		if remaining > seq {
			return fmt.Errorf("invalid PTY sequence")
		}
		binary.BigEndian.PutUint64(frame[:8], seq-remaining)
		copy(frame[8:], data[offset:end])
		if err := dc.Send(frame); err != nil {
			return err
		}
	}
	return nil
}

func verifyActiveDTLSPin(pc *webrtc.PeerConnection, expectedFP string) error {
	if expectedFP == "" {
		return nil
	}
	sctp := pc.SCTP()
	if sctp == nil || sctp.Transport() == nil {
		return ErrFingerprintMismatch
	}
	der := sctp.Transport().GetRemoteCertificate()
	if len(der) == 0 {
		return ErrFingerprintMismatch
	}
	actual := FormatCertFingerprint(der)
	if !VerifyFingerprint(expectedFP, actual) {
		return fmt.Errorf("%w: dtls=%q expected=%q", ErrFingerprintMismatch, actual, expectedFP)
	}
	return nil
}

func defaultLocalPortResolver(portID string) (string, error) {
	port, err := strconv.Atoi(strings.TrimSpace(portID))
	if err != nil || port <= 0 || port > 65535 {
		return "", fmt.Errorf("p2p: invalid local port %q", portID)
	}
	return net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), nil
}

// --- Dialer PeerClient (used by CLI diagnostics and end-to-end integration tests) ---

// PeerClient initiates an outbound WebRTC P2P connection to a proverd host with
// Fail-Closed No-TURN and DTLS SHA-256 fingerprint pinning.
type PeerClient struct {
	PC        *webrtc.PeerConnection
	ControlDC *webrtc.DataChannel
	pinnedFP  string
}

// NewPeerClient creates an outbound PeerConnection with dc_control opened.
func NewPeerClient(identity *DeviceIdentity, iceServers []webrtc.ICEServer, pinnedHostFP string) (*PeerClient, error) {
	return newPeerClient(identity, iceServers, pinnedHostFP, false)
}

func newPeerClient(identity *DeviceIdentity, iceServers []webrtc.ICEServer, pinnedHostFP string, includeLoopback bool) (*PeerClient, error) {
	if err := ValidateICEServers(iceServers); err != nil {
		return nil, err
	}
	api := newWebRTCAPI(includeLoopback)
	pc, err := api.NewPeerConnection(webrtc.Configuration{
		ICEServers:   iceServers,
		Certificates: []webrtc.Certificate{identity.WebRTCCertificate()},
	})
	if err != nil {
		return nil, err
	}
	ordered := true
	dc, err := pc.CreateDataChannel(ChannelControl, &webrtc.DataChannelInit{Ordered: &ordered})
	if err != nil {
		_ = pc.Close()
		return nil, err
	}
	return &PeerClient{PC: pc, ControlDC: dc, pinnedFP: pinnedHostFP}, nil
}

// CreateOffer generates and installs the local SDP offer.
func (c *PeerClient) CreateOffer() (webrtc.SessionDescription, error) {
	offer, err := c.PC.CreateOffer(nil)
	if err != nil {
		return webrtc.SessionDescription{}, err
	}
	if err := c.PC.SetLocalDescription(offer); err != nil {
		return webrtc.SessionDescription{}, err
	}
	return offer, nil
}

// AcceptAnswer verifies the host's pinned DTLS SHA-256 fingerprint in the SDP Answer
// and installs the remote description.
func (c *PeerClient) AcceptAnswer(answer webrtc.SessionDescription) error {
	if c.pinnedFP != "" {
		sdpFP := ExtractSDPFingerprint(answer.SDP)
		if !VerifyFingerprint(c.pinnedFP, sdpFP) {
			return fmt.Errorf("%w: answer=%q expected=%q", ErrFingerprintMismatch, sdpFP, c.pinnedFP)
		}
	}
	return c.PC.SetRemoteDescription(answer)
}

// Close closes the PeerClient connection.
func (c *PeerClient) Close() error {
	if c == nil || c.PC == nil {
		return nil
	}
	return c.PC.Close()
}
