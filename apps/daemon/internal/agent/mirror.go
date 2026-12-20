package agent

import (
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/pty"
)

const mirrorRingBytes = 512 * 1024

// terminalMirror renders an ACP agent's protocol traffic and tool output as a
// terminal transcript. It always keeps an in-memory ring, and on POSIX hosts also
// backs it with a real pty.Manager session (a raw-mode `cat` sink) so clients can
// pty.attach to the ACP thread exactly like a CLI thread when switching to Raw CLI.
type terminalMirror struct {
	muted     bool
	mu        sync.Mutex
	ring      []byte
	ptyMgr    *pty.Manager
	sessionID string
	ch        chan []byte
	done      chan struct{}
	pumpDone  chan struct{}
	closeOnce sync.Once
}

func newTerminalMirror(ptyMgr *pty.Manager, worktreeID, cwd, title string) *terminalMirror {
	t := &terminalMirror{
		ptyMgr:   ptyMgr,
		ch:       make(chan []byte, 1024),
		done:     make(chan struct{}),
		pumpDone: make(chan struct{}),
	}
	if ptyMgr != nil && runtime.GOOS != "windows" {
		t.startPTY(worktreeID, cwd, title)
	}
	go t.pump()
	return t
}

func (t *terminalMirror) startPTY(worktreeID, cwd, title string) {
	script := `stty raw -echo 2>/dev/null; printf '\033[2m[prism-rover] ACP protocol mirror attached\033[0m\r\n'; exec cat`
	sess, err := t.ptyMgr.Create(pty.CreateOptions{Internal: true,
		WorktreeID: worktreeID,
		Title:      title,
		Shell:      "/bin/sh",
		Args:       []string{"-c", script},
		Cwd:        cwd,
		Cols:       120,
		Rows:       36,
	})
	if err != nil {
		return
	}
	id := sess.Metadata().ID
	// Wait for the readiness banner so raw mode is active before mirroring.
	if att, err := t.ptyMgr.Attach(id, "agent-mirror-ready", 0); err == nil {
		if len(att.Snapshot) == 0 {
			select {
			case <-att.Stream:
			case <-time.After(3 * time.Second):
			}
		}
		att.Detach()
	}
	t.mu.Lock()
	t.sessionID = id
	t.mu.Unlock()
}

func (t *terminalMirror) pump() {
	defer close(t.pumpDone)
	for {
		select {
		case <-t.done:
			return
		case chunk := <-t.ch:
			t.mu.Lock()
			id := t.sessionID
			t.mu.Unlock()
			if id == "" {
				continue
			}
			for len(chunk) > 0 {
				n := len(chunk)
				if n > 512 {
					n = 512
				}
				if _, err := t.ptyMgr.Write(id, chunk[:n]); err != nil {
					break
				}
				chunk = chunk[n:]
			}
		}
	}
}

// Write appends terminal text to the mirror (LF is rendered as CRLF).
func (t *terminalMirror) Write(s string) {
	if t.muted || s == "" {
		return
	}
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\n", "\r\n")
	b := []byte(s)
	t.mu.Lock()
	t.ring = append(t.ring, b...)
	if len(t.ring) > mirrorRingBytes {
		t.ring = append([]byte(nil), t.ring[len(t.ring)-mirrorRingBytes:]...)
	}
	t.mu.Unlock()
	select {
	case <-t.done:
	case t.ch <- b:
	default:
		// Mirror sink is saturated; the in-memory ring still holds the transcript.
	}
}

// Snapshot returns the in-memory transcript.
func (t *terminalMirror) Snapshot() []byte {
	t.mu.Lock()
	defer t.mu.Unlock()
	return append([]byte(nil), t.ring...)
}

// SessionID returns the backing PTY session ID ("" when unavailable).
func (t *terminalMirror) SessionID() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.sessionID
}

func (t *terminalMirror) Close() {
	t.closeOnce.Do(func() {
		close(t.done)
		<-t.pumpDone
		t.mu.Lock()
		id := t.sessionID
		t.mu.Unlock()
		if id != "" && t.ptyMgr != nil {
			_ = t.ptyMgr.Kill(id, "SIGKILL")
			if sess, err := t.ptyMgr.Get(id); err == nil {
				select {
				case <-sess.Done():
				case <-time.After(3 * time.Second):
				}
			}
		}
	})
}
