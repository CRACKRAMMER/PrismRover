package pty

import (
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

func TestManagerPersistenceReconnectReplayAndResize(t *testing.T) {
	var exitMu sync.Mutex
	var exitEvent *ExitEvent

	mgr := NewManager(64*1024, "", Callbacks{
		OnExit: func(_ protocol.PTYSession, ev ExitEvent) {
			exitMu.Lock()
			exitEvent = &ev
			exitMu.Unlock()
		},
	})
	defer mgr.CloseAll()

	shell := "/bin/sh"
	args := []string{}
	enter := "\n"
	if runtime.GOOS == "windows" {
		shell = "cmd.exe"
		enter = "\r" // ConPTY Enter, LF alone only echoes the command
	}

	sess, err := mgr.Create(CreateOptions{
		Title: "test-shell",
		Cwd:   t.TempDir(),
		Shell: shell,
		Args:  args,
		Cols:  80,
		Rows:  24,
	})
	if err != nil {
		t.Fatalf("Create PTY: %v", err)
	}

	// Client 1 attaches, sends a command, reads output, then disconnects.
	att1, err := mgr.Attach(sess.Metadata().ID, "client-1", 0)
	if err != nil {
		t.Fatalf("Attach client-1: %v", err)
	}

	if _, err := mgr.Write(sess.Metadata().ID, []byte("echo PRISM_MARKER_ONE"+enter)); err != nil {
		t.Fatalf("Write marker 1: %v", err)
	}

	var got strings.Builder
	got.Write(att1.Snapshot)
	deadline := time.After(5 * time.Second)
	for !strings.Contains(got.String(), "PRISM_MARKER_ONE") {
		select {
		case chunk, ok := <-att1.Stream:
			if !ok {
				t.Fatalf("stream closed prematurely; output so far: %q", got.String())
			}
			got.Write(chunk.Data)
		case <-deadline:
			t.Fatalf("timed out waiting for PRISM_MARKER_ONE; got %q", got.String())
		}
	}

	// Client 1 detaches — PTY MUST remain alive!
	att1.Detach()
	if mgr.ActiveCount() != 1 {
		t.Fatalf("expected PTY to stay alive after client detach, active=%d", mgr.ActiveCount())
	}

	// Resize while detached
	if err := mgr.Resize(sess.Metadata().ID, 132, 42); err != nil {
		t.Fatalf("Resize: %v", err)
	}
	if meta := sess.Metadata(); meta.Cols != 132 || meta.Rows != 42 {
		t.Fatalf("expected 132x42 after resize, got %dx%d", meta.Cols, meta.Rows)
	}

	// Produce output while NO client is attached
	if _, err := mgr.Write(sess.Metadata().ID, []byte("echo PRISM_WHILE_DETACHED"+enter)); err != nil {
		t.Fatalf("Write while detached: %v", err)
	}
	time.Sleep(250 * time.Millisecond)

	// Client 2 connects and MUST receive both earlier and detached output via RingBuffer snapshot!
	att2, err := mgr.Attach(sess.Metadata().ID, "client-2", 0)
	if err != nil {
		t.Fatalf("Attach client-2: %v", err)
	}
	defer att2.Detach()

	var got2 strings.Builder
	got2.Write(att2.Snapshot)
	deadline2 := time.After(5 * time.Second)
	for !strings.Contains(got2.String(), "PRISM_WHILE_DETACHED") {
		select {
		case chunk, ok := <-att2.Stream:
			if !ok {
				t.Fatalf("stream2 closed prematurely; got %q", got2.String())
			}
			got2.Write(chunk.Data)
		case <-deadline2:
			t.Fatalf("timed out waiting for PRISM_WHILE_DETACHED; got %q", got2.String())
		}
	}
	if !strings.Contains(got2.String(), "PRISM_MARKER_ONE") {
		t.Fatalf("expected ring buffer replay to include PRISM_MARKER_ONE, got %q", got2.String())
	}

	// Cleanly exit shell and verify OnExit fires
	if _, err := mgr.Write(sess.Metadata().ID, []byte("exit 0"+enter)); err != nil {
		t.Fatalf("Write exit: %v", err)
	}

	select {
	case <-sess.Done():
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for PTY session exit")
	}

	exitMu.Lock()
	defer exitMu.Unlock()
	if exitEvent == nil || exitEvent.ExitCode != 0 {
		t.Fatalf("expected exit event with code 0, got %+v", exitEvent)
	}
}

func TestManagerDefaultKillTerminatesInteractiveShell(t *testing.T) {
	mgr := NewManager(64*1024, "", Callbacks{})
	defer mgr.CloseAll()

	shell := "/bin/sh"
	if runtime.GOOS == "windows" {
		shell = "cmd.exe"
	}

	sess, err := mgr.Create(CreateOptions{
		Title: "interactive-kill-test",
		Shell: shell,
		Cols:  80,
		Rows:  24,
	})
	if err != nil {
		t.Fatalf("Create PTY: %v", err)
	}

	// Give the interactive shell a moment to initialize and install signal handlers.
	time.Sleep(150 * time.Millisecond)

	if err := mgr.Kill(sess.Metadata().ID, ""); err != nil {
		t.Fatalf("Kill default signal: %v", err)
	}

	select {
	case <-sess.Done():
	case <-time.After(5 * time.Second):
		t.Fatalf("interactive shell did not exit after default Kill; status=%s", sess.Metadata().Status)
	}

	if got := sess.Metadata().Status; got != "exited" {
		t.Fatalf("expected status=exited, got %q", got)
	}
}

func TestManagerKillEscalatesToSIGKILLWhenSignalsIgnored(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX signal trapping test is Unix-only")
	}

	origGrace := killGracePeriod
	killGracePeriod = 200 * time.Millisecond
	defer func() { killGracePeriod = origGrace }()

	mgr := NewManager(64*1024, "", Callbacks{})
	defer mgr.CloseAll()

	sess, err := mgr.Create(CreateOptions{
		Title: "trap-escalation-test",
		Shell: "/bin/sh",
		Args:  []string{"-c", "trap '' TERM HUP INT; echo READY; sleep 30"},
		Cols:  80,
		Rows:  24,
	})
	if err != nil {
		t.Fatalf("Create PTY: %v", err)
	}

	att, err := mgr.Attach(sess.Metadata().ID, "watcher", 0)
	if err != nil {
		t.Fatalf("Attach: %v", err)
	}
	defer att.Detach()

	var out strings.Builder
	out.Write(att.Snapshot)
	readyDeadline := time.After(5 * time.Second)
	for !strings.Contains(out.String(), "READY") {
		select {
		case chunk, ok := <-att.Stream:
			if !ok {
				t.Fatalf("stream closed before READY")
			}
			out.Write(chunk.Data)
		case <-readyDeadline:
			t.Fatalf("timed out waiting for READY; got %q", out.String())
		}
	}

	if err := mgr.Kill(sess.Metadata().ID, "SIGTERM"); err != nil {
		t.Fatalf("Kill SIGTERM: %v", err)
	}

	select {
	case <-sess.Done():
	case <-time.After(5 * time.Second):
		t.Fatalf("process ignoring TERM/HUP did not exit after SIGKILL escalation; status=%s", sess.Metadata().Status)
	}

	if got := sess.Metadata().Status; got != "exited" {
		t.Fatalf("expected status=exited, got %q", got)
	}
}
