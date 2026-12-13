package pty

import (
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

type fakeCustomPTY struct {
	inR, inW   *io.PipeReader
	inWriter   *io.PipeWriter
	outR       *io.PipeReader
	outW       *io.PipeWriter
	mu         sync.Mutex
	cols, rows int
	done       chan struct{}
	once       sync.Once
}

func newFakeCustomPTY() *fakeCustomPTY {
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	f := &fakeCustomPTY{
		inR:      inR,
		inWriter: inW,
		outR:     outR,
		outW:     outW,
		done:     make(chan struct{}),
	}
	// Echo loop simulating remote SSH shell
	go func() {
		buf := make([]byte, 1024)
		for {
			n, err := inR.Read(buf)
			if n > 0 {
				_, _ = outW.Write(append([]byte("SSH:"), buf[:n]...))
			}
			if err != nil {
				return
			}
		}
	}()
	return f
}

func (f *fakeCustomPTY) Read(b []byte) (int, error)  { return f.outR.Read(b) }
func (f *fakeCustomPTY) Write(b []byte) (int, error) { return f.inWriter.Write(b) }
func (f *fakeCustomPTY) Resize(cols, rows int) error {
	f.mu.Lock()
	f.cols, f.rows = cols, rows
	f.mu.Unlock()
	return nil
}
func (f *fakeCustomPTY) Wait() (int, error) {
	<-f.done
	return 0, nil
}
func (f *fakeCustomPTY) Close() error {
	f.once.Do(func() {
		_ = f.inWriter.Close()
		_ = f.inR.Close()
		_ = f.outW.Close()
		close(f.done)
	})
	return nil
}

func TestManagerCreateCustomSSHPTYBridge(t *testing.T) {
	var exited bool
	var mu sync.Mutex

	mgr := NewManager(64*1024, "", Callbacks{
		OnExit: func(_ protocol.PTYSession, ev ExitEvent) {
			mu.Lock()
			exited = true
			mu.Unlock()
		},
	})
	defer mgr.CloseAll()

	dev := newFakeCustomPTY()
	sess, err := mgr.CreateCustom(CreateOptions{
		TargetID: "hk-bastion",
		Title:    "SSH Bastion",
		Cols:     100,
		Rows:     30,
	}, dev)
	if err != nil {
		t.Fatalf("CreateCustom: %v", err)
	}

	att1, err := mgr.Attach(sess.Metadata().ID, "cli-1", 0)
	if err != nil {
		t.Fatalf("Attach: %v", err)
	}
	if _, err := mgr.Write(sess.Metadata().ID, []byte("uname -a\n")); err != nil {
		t.Fatalf("Write: %v", err)
	}

	var got strings.Builder
	deadline := time.After(3 * time.Second)
	for !strings.Contains(got.String(), "SSH:uname -a") {
		select {
		case chunk := <-att1.Stream:
			got.Write(chunk.Data)
		case <-deadline:
			t.Fatalf("timed out waiting for SSH echo, got %q", got.String())
		}
	}
	att1.Detach()

	if err := mgr.Resize(sess.Metadata().ID, 140, 44); err != nil {
		t.Fatalf("Resize: %v", err)
	}
	dev.mu.Lock()
	c, r := dev.cols, dev.rows
	dev.mu.Unlock()
	if c != 140 || r != 44 {
		t.Fatalf("expected custom PTY resized to 140x44, got %dx%d", c, r)
	}

	// Second client re-attaches and receives buffered output from RingBuffer!
	att2, err := mgr.Attach(sess.Metadata().ID, "cli-2", 0)
	if err != nil {
		t.Fatalf("Attach 2: %v", err)
	}
	defer att2.Detach()
	if !strings.Contains(string(att2.Snapshot), "SSH:uname -a") {
		t.Fatalf("expected ring buffer snapshot replay, got %q", string(att2.Snapshot))
	}

	if err := mgr.Kill(sess.Metadata().ID, "SIGTERM"); err != nil {
		t.Fatalf("Kill: %v", err)
	}
	select {
	case <-sess.Done():
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for custom PTY exit")
	}

	mu.Lock()
	ok := exited
	mu.Unlock()
	if !ok {
		t.Fatalf("expected OnExit callback fired")
	}
}
