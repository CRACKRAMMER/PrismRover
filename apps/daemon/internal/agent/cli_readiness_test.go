package agent

import (
	"context"
	"io"
	"sync"
	"testing"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/pty"
)

// A local shell can reply from its reader goroutine while the writer is
// still inside Write. Model that ordering without scheduler-dependent sleeps.
type fastApprovalDevice struct {
	sm   *OutputStateMachine
	done chan struct{}
	once sync.Once
}

func (d *fastApprovalDevice) Write(data []byte) (int, error) {
	d.sm.Feed("y\r\naccepted\r\n$ ", time.Now())
	return len(data), nil
}
func (d *fastApprovalDevice) Read([]byte) (int, error) { <-d.done; return 0, io.EOF }
func (d *fastApprovalDevice) Wait() (int, error)       { <-d.done; return 0, nil }
func (d *fastApprovalDevice) Close() error             { d.once.Do(func() { close(d.done) }); return nil }
func (d *fastApprovalDevice) Resize(int, int) error    { return nil }

type approvalHost struct{ runtimeHost }

func (approvalHost) Authorize(context.Context, PermissionAsk) (Verdict, error) {
	return Verdict{Decision: DecisionAllowOnce}, nil
}

func TestApprovalPreservesFastPromptAndRejectsStalePrompt(t *testing.T) {
	mgr := pty.NewManager(4096, "", pty.Callbacks{})
	defer mgr.CloseAll()
	rt := newCLIRuntime(approvalHost{}, ProviderConfig{IdleQuiet: time.Millisecond}, runtimeSpec{}, mgr)
	defer rt.cancel()
	dev := &fastApprovalDevice{sm: rt.sm, done: make(chan struct{})}
	sess, err := mgr.CreateCustom(pty.CreateOptions{}, dev)
	if err != nil {
		t.Fatal(err)
	}
	rt.sessionID = sess.Metadata().ID
	rt.alive = true
	rt.sm.Feed("Proceed? [y/N]", time.Now())
	if rt.sm.State() != StateBlocked {
		t.Fatal("approval not detected")
	}
	rt.handleApproval("Proceed? [y/N]")
	if got := rt.sm.Tick(time.Now().Add(time.Second)); got != StateIdle {
		t.Fatal("approval reply lost the next prompt", got)
	}
	rt.sm.MarkWorking(time.Now())
	if got := rt.sm.Tick(time.Now().Add(time.Second)); got != "" {
		t.Fatal("a prior prompt ended the new turn", got)
	}
}
