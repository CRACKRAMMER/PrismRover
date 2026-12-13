// Package agent implements the PrismRover multi-coding-agent engine: a dual-track
// runtime (native ACP JSON-RPC over stdio, and CLI agents hosted inside persistent
// PTYs with hook + output state-machine permission interception), a 3-tier
// permission interceptor, and the thread orchestrator that persists every turn,
// event, permission and checkpoint into SQLite and fans them out on the EventBus.
package agent

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

// Sentinel errors returned by the agent engine. Use ToRPCError to map them onto
// JSON-RPC error codes from packages/protocol/schema.ts.
var (
	ErrThreadNotFound     = errors.New("agent: thread not found")
	ErrPermissionNotFound = errors.New("agent: permission request not found")
	ErrPermissionResolved = errors.New("agent: permission request already resolved")
	ErrInvalidArgument    = errors.New("agent: invalid argument")
	ErrTurnInProgress     = errors.New("agent: a turn is already in progress for this thread")
	ErrRuntimeUnavailable = errors.New("agent: runtime unavailable")
	ErrRuntimeExited      = errors.New("agent: runtime process exited")
	ErrClosed             = errors.New("agent: manager closed")
)

func invalidf(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrInvalidArgument, fmt.Sprintf(format, args...))
}

// ToRPCError maps agent engine errors onto structured JSON-RPC errors.
func ToRPCError(err error) *protocol.RPCError {
	if err == nil {
		return nil
	}
	var rpcErr *protocol.RPCError
	if errors.As(err, &rpcErr) {
		return rpcErr
	}
	switch {
	case errors.Is(err, ErrThreadNotFound), errors.Is(err, ErrPermissionNotFound), errors.Is(err, ErrQuestionNotFound):
		return protocol.NewRPCError(protocol.ErrCodeNotFound, err.Error())
	case errors.Is(err, ErrPermissionResolved), errors.Is(err, ErrQuestionResolved), errors.Is(err, ErrTurnInProgress):
		return protocol.NewRPCError(protocol.ErrCodeConflict, err.Error())
	case errors.Is(err, ErrInvalidArgument):
		return protocol.NewRPCError(protocol.ErrCodeInvalidParams, err.Error())
	default:
		return protocol.NewRPCError(protocol.ErrCodeAgentError, err.Error())
	}
}

func newID(prefix string) string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return prefix + "_" + hex.EncodeToString(b)
}

func nowUTC() string {
	return time.Now().UTC().Format(time.RFC3339Nano)
}

func truncate(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	if n <= 1 {
		return string(r[:n])
	}
	return string(r[:n-1]) + "…"
}

func tailString(s string, n int) string {
	if len(s) <= n {
		return s
	}
	cut := len(s) - n
	// Advance to a valid UTF-8 boundary.
	for cut < len(s) && (s[cut]&0xC0) == 0x80 {
		cut++
	}
	return s[cut:]
}
