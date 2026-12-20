package transport

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
)

// VirtualSession bridges a non-WebSocket transport (such as a WebRTC P2P dc_control DataChannel)
// directly onto Server's full JSON-RPC 2.0 router, EventBus fan-out, and PTY cleanup lifecycle.
type VirtualSession struct {
	server  *Server
	conn    *ClientConn
	ctx     context.Context
	cancel  context.CancelFunc
	busUns  func()
	closeMu sync.Once
}

// OpenVirtualSession registers a virtual client connected over WebRTC DataChannel.
// sendFn is called sequentially from a dedicated writer goroutine with raw JSON-RPC frames.
func (s *Server) OpenVirtualSession(parent context.Context, sendFn func([]byte) error) *VirtualSession {
	return s.OpenPairedSession(parent, sendFn, "", nil, nil)
}

func (s *Server) OpenPairedSession(parent context.Context, sendFn func([]byte) error, device string, role func() string, disconnect func()) *VirtualSession {
	ctx, cancel := context.WithCancel(parent)
	conn := &ClientConn{
		device: device, role: role, disconnect: disconnect,
		id:       "p2p_" + newClientID(),
		sendCh:   make(chan []byte, 256),
		done:     make(chan struct{}),
		ptyHooks: make(map[string]func()),
	}

	s.mu.Lock()
	s.conns[conn.id] = conn
	s.mu.Unlock()

	busCh, busUnsub := s.bus.Subscribe(conn.id, 128)
	vs := &VirtualSession{
		server: s,
		conn:   conn,
		ctx:    ctx,
		cancel: cancel,
		busUns: busUnsub,
	}

	// Fan-out durable & ephemeral EventBus notifications to outbound queue.
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case notif, ok := <-busCh:
				if !ok || !conn.queueJSON(ctx, notif) {
					if ctx.Err() == nil {
						conn.dropConnection()
					}
					cancel()
					return
				}
			}
		}
	}()

	// Dedicated serialized writer goroutine for the underlying DataChannel.
	go func() {
		defer vs.Close()
		for {
			select {
			case <-ctx.Done():
				return
			case frame := <-conn.sendCh:
				if err := sendFn(frame); err != nil {
					conn.dropConnection()
					return
				}
			}
		}
	}()

	return vs
}

// HandleFrame dispatches an incoming raw JSON-RPC 2.0 request frame from the DataChannel.
func (vs *VirtualSession) HandleFrame(payload []byte) {
	if vs == nil || vs.ctx.Err() != nil {
		return
	}
	frameCopy := make([]byte, len(payload))
	copy(frameCopy, payload)
	dispatch := func() {
		col := &postResponseCollector{}
		reqCtx := context.WithValue(vs.ctx, postResponseKey{}, col)
		resp := vs.server.router.Dispatch(reqCtx, vs.conn, frameCopy)
		if resp != nil && !vs.conn.queueJSON(vs.ctx, resp) {
			if vs.ctx.Err() == nil {
				vs.conn.dropConnection()
			}
			vs.cancel()
			return
		}
		col.runAll()
	}
	var h struct{ Method string }
	if json.Unmarshal(payload, &h) == nil && strings.HasPrefix(h.Method, "pty.") {
		dispatch()
	} else {
		go dispatch()
	}
}

// Close tears down the virtual session, unsubscribes from EventBus, and detaches PTY hooks.
func (vs *VirtualSession) Close() {
	if vs == nil {
		return
	}
	vs.closeMu.Do(func() {
		vs.cancel()
		vs.busUns()
		vs.conn.closeMu.Do(func() { close(vs.conn.done) })
		vs.conn.detachAllPTYs()
		vs.server.releaseControls(vs.conn)
		vs.server.mu.Lock()
		delete(vs.server.conns, vs.conn.id)
		vs.server.mu.Unlock()
	})
}
