package transport

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/prism-rover/prover/apps/daemon/internal/platform"
	"sync"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

// HandlerFunc handles a single JSON-RPC 2.0 method call.
type HandlerFunc func(ctx context.Context, conn *ClientConn, params json.RawMessage) (any, error)

// Router maps JSON-RPC 2.0 method names to handler functions.
type Router struct {
	// Admit work and seal the old process under the same mutex. A plain
	// activity snapshot misses prompts still launching their agent.
	admission sync.Mutex
	active    int
	draining  bool
	mu        sync.RWMutex
	handlers  map[string]HandlerFunc
}

// DrainIfIdle runs outside RPC dispatch. Either the current engine keeps
// accepting work, or all subsequent calls fail before their handler starts.
func (s *Server) DrainIfIdle(idle func() bool) bool {
	r := s.router
	r.admission.Lock()
	defer r.admission.Unlock()
	if r.draining || r.active != 0 || !idle() {
		return false
	}
	r.draining = true
	return true
}

// NewRouter creates an empty JSON-RPC method router.
func NewRouter() *Router {
	return &Router{
		handlers: make(map[string]HandlerFunc),
	}
}

// Register binds a JSON-RPC method name to a handler.
func (r *Router) Register(method string, fn HandlerFunc) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if platform.Current.Allows(method) {
		r.handlers[method] = fn
	}
}

// Dispatch parses a raw JSON-RPC 2.0 payload and invokes the registered handler.
// Returns nil if the incoming frame was a notification (no id) that succeeded.
func (r *Router) Dispatch(ctx context.Context, conn *ClientConn, raw []byte) *protocol.Response {
	var req protocol.Request
	if err := json.Unmarshal(raw, &req); err != nil {
		return errorResponse(nil, protocol.NewRPCError(protocol.ErrCodeParseError, "invalid JSON payload", err.Error()))
	}
	if req.JSONRPC != protocol.JSONRPCVersion || req.Method == "" {
		return errorResponse(req.ID, protocol.NewRPCError(protocol.ErrCodeInvalidRequest, "invalid JSON-RPC 2.0 request envelope"))
	}

	r.mu.RLock()
	handler, ok := r.handlers[req.Method]
	r.mu.RUnlock()
	if !ok {
		return errorResponse(req.ID, protocol.NewRPCError(protocol.ErrCodeMethodNotFound, fmt.Sprintf("method %q not found", req.Method)))
	}

	if conn != nil && !conn.allowed(req.Method) {
		return errorResponse(req.ID, protocol.NewRPCError(protocol.ErrCodePermissionDenied, "device access denied"))
	}
	r.admission.Lock()
	if r.draining {
		r.admission.Unlock()
		return errorResponse(req.ID, protocol.NewRPCError(protocol.ErrCodeConflict, "engine restarting, please retry"))
	}
	r.active++
	r.admission.Unlock()
	defer func() { r.admission.Lock(); r.active--; r.admission.Unlock() }()
	res, err := handler(ctx, conn, req.Params)
	if len(req.ID) == 0 || string(req.ID) == "null" {
		// Client sent a notification without expecting a reply.
		return nil
	}
	if err != nil {
		var rpcErr *protocol.RPCError
		if errors.As(err, &rpcErr) {
			return errorResponse(req.ID, rpcErr)
		}
		return errorResponse(req.ID, protocol.NewRPCError(protocol.ErrCodeInternalError, err.Error()))
	}

	return &protocol.Response{
		JSONRPC: protocol.JSONRPCVersion,
		ID:      req.ID,
		Result:  res,
	}
}

func errorResponse(id json.RawMessage, err *protocol.RPCError) *protocol.Response {
	if len(id) == 0 {
		id = json.RawMessage("null")
	}
	return &protocol.Response{
		JSONRPC: protocol.JSONRPCVersion,
		ID:      id,
		Error:   err,
	}
}

// DecodeParams decodes optional JSON-RPC params into dst.
func DecodeParams(raw json.RawMessage, dst any) error {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return protocol.NewRPCError(protocol.ErrCodeInvalidParams, "invalid params: "+err.Error())
	}
	return nil
}
