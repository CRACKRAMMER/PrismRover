package agent

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

type delayedCheckpoint struct {
	started chan struct{}
	release chan struct{}
}

func (c *delayedCheckpoint) CreateCheckpoint(ctx context.Context, thread, worktree string, turn int, summary string) (protocol.Checkpoint, error) {
	close(c.started)
	select {
	case <-c.release:
		return protocol.Checkpoint{}, errors.New("test checkpoint failure")
	case <-ctx.Done():
		return protocol.Checkpoint{}, ctx.Err()
	}
}

func TestThreadNotIdleUntilCheckpointCompletes(t *testing.T) {
	cp := &delayedCheckpoint{started: make(chan struct{}), release: make(chan struct{})}
	m, _, _, _, _ := newTestHarness(t, map[string]ProviderConfig{"echo": acpHelperProvider(t, "echo", "echo")}, cp)
	defer func() {
		select {
		case <-cp.release:
		default:
			close(cp.release)
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	th, err := m.CreateThread(ctx, protocol.ThreadCreateParams{WorktreeID: "wt_1", Provider: "echo", Title: "ready"})
	if err != nil {
		t.Fatal(err)
	}
	p := protocol.ThreadPromptParams{ThreadID: th.ID, Text: "sample"}
	if _, err := m.SendPrompt(ctx, p); err != nil {
		t.Fatal(err)
	}
	select {
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	case <-cp.started:
	}
	active, err := m.GetThread(ctx, th.ID)
	if err != nil || active.Thread.Status != "working" || !m.HasWork() {
		t.Fatal("published idle too early", active.Thread.Status, err)
	}
	if _, err := m.SendPrompt(ctx, p); !errors.Is(err, ErrTurnInProgress) {
		t.Fatal("launched during checkpoint", err)
	}
	close(cp.release)
	if err := m.WaitForTurn(ctx, th.ID); err != nil {
		t.Fatal(err)
	}
	idle, err := m.GetThread(ctx, th.ID)
	if err != nil || idle.Thread.Status != "idle" || m.HasWork() {
		t.Fatal("did not publish idle", idle.Thread.Status, err)
	}
	for _, ev := range idle.Events {
		if ev.Kind == "error" && strings.Contains(string(ev.Payload), "checkpoint_failed") {
			return
		}
	}
	t.Fatal("failed checkpoint silently hidden")
}
