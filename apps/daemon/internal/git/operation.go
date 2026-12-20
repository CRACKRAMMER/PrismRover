package git

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/store"
)

func isObjectID(s string) bool {
	_, err := hex.DecodeString(s)
	return err == nil && (len(s) == 40 || len(s) == 64)
}

type Operation struct {
	State   string          `json:"state"`
	Request string          `json:"request"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   string          `json:"error,omitempty"`
}

func (m *Manager) Operation(ctx context.Context, id string) (Operation, error) {
	var op Operation
	raw, err := m.store.GetMeta(ctx, "git.operation."+id)
	if err != nil {
		return op, err
	}
	err = json.Unmarshal([]byte(raw), &op)
	return op, err
}

// Persist the reservation before invoking Git. A crash or dropped connection must
// never translate into a second invocation of a hook or another push.
func (m *Manager) RunOperation(ctx context.Context, id string, request any, run func(context.Context) (any, error)) (any, error) {
	m.operations.Add(1)
	defer m.operations.Add(-1)
	if id == "" {
		return run(ctx)
	}
	if len(id) > 100 {
		return nil, errInvalidParams("invalid operation id")
	}
	raw, err := json.Marshal(request)
	if err != nil {
		return nil, err
	}
	hash := fmt.Sprintf("%T:%x", request, sha256.Sum256(raw))
	unlock := m.lockWorktree("op:" + id)
	defer unlock()
	op, err := m.Operation(ctx, id)
	if err == nil {
		if op.Request != hash || op.State == "running" {
			return nil, protocol.NewRPCError(protocol.ErrCodeConflict, "operation already reserved. Check status")
		}
		if op.State == "failed" {
			return nil, errors.New(op.Error)
		}
		return op.Result, nil
	}
	if !errors.Is(err, store.ErrNotFound) {
		return nil, err
	}
	op = Operation{Request: hash, State: "running"}
	save := func() error {
		raw, err := json.Marshal(op)
		if err != nil {
			return err
		}
		writeCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return m.store.SetMeta(writeCtx, "git.operation."+id, string(raw))
	}
	if err = save(); err != nil {
		return nil, err
	}
	runCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 6*time.Minute)
	defer cancel()
	res, err := run(runCtx)
	if err != nil {
		op.State = "failed"
		op.Error = err.Error()
	} else {
		op.State = "done"
		op.Result, err = json.Marshal(res)
		if err != nil {
			return nil, err
		}
	}
	if saveErr := save(); saveErr != nil {
		return nil, fmt.Errorf("operation outcome uncertain: %w", saveErr)
	}
	return res, err
}

func (m *Manager) HasWork() bool { return m.operations.Load() > 0 }
