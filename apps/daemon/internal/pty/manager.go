package pty

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync"
	"time"

	gopty "github.com/aymanbagabas/go-pty"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

var (
	// ErrSessionNotFound is returned when a PTY session ID is unknown.
	ErrSessionNotFound = errors.New("pty: session not found")
	// ErrSessionExited is returned when writing/resizing an exited PTY session.
	ErrSessionExited = errors.New("pty: session already exited")
)

// OutputChunk represents a live chunk emitted by a PTY session.
type OutputChunk struct {
	SessionID string
	Data      []byte
	Seq       uint64
}

// ExitEvent represents the termination of a PTY session.
type ExitEvent struct {
	SessionID string
	ExitCode  int
	Signal    string
	ExitedAt  string
}

// CreateOptions configures a new PTY session.
type CreateOptions struct {
	Internal   bool
	ID         string
	WorktreeID string
	TargetID   string
	Title      string
	Shell      string
	Args       []string
	Cwd        string
	Env        map[string]string
	Cols       int
	Rows       int
}

// Callbacks allows the daemon/transport layer to persist and broadcast PTY lifecycle events.
type Callbacks struct {
	OnCreate func(sess protocol.PTYSession)
	OnExit   func(sess protocol.PTYSession, ev ExitEvent)
}

type subscriber struct {
	wake chan struct{}
	stop chan struct{}
	once sync.Once
}

func (s *subscriber) cancel() {
	s.once.Do(func() { close(s.stop) })
}

// Keep one cursor per client. A busy consumer only misses bytes if it falls
// behind the entire retention window, and queued wakeups can safely coalesce.
func (s *subscriber) forward(id string, ring *RingBuffer, seq uint64, out chan<- OutputChunk) {
	defer close(out)
	for {
		select {
		case <-s.stop:
			return
		case _, live := <-s.wake:
			for {
				data, end, _ := ring.readSince(seq, 32*1024)
				if len(data) == 0 {
					break
				}
				select {
				case <-s.stop:
					return
				case out <- OutputChunk{SessionID: id, Data: data, Seq: end}:
					seq = end
				}
			}
			if !live {
				return
			}
		}
	}
}

// CustomPTY is an external PTY transport (such as an SSH RemotePTY) that can
// be managed with PrismRover's 2 MiB ring-buffer persistence and multi-client attach.
type CustomPTY interface {
	io.ReadWriteCloser
	Resize(cols, rows int) error
	Wait() (int, error)
}

type ptyDevice interface {
	io.ReadWriteCloser
	Resize(cols, rows int) error
}

// Session wraps a single cross-platform PTY process with a 2 MiB ring buffer
// and multi-client fan-out subscriptions.
type Session struct {
	internal     bool
	userInput    bool
	mu           sync.RWMutex
	meta         protocol.PTYSession
	ptyDev       ptyDevice
	closeDevOnce sync.Once
	cmd          *gopty.Cmd
	custom       CustomPTY
	cancel       context.CancelFunc
	ring         *RingBuffer
	subscribers  map[string]*subscriber
	done         chan struct{}
	closed       bool
}

func (s *Session) closeDev() {
	s.closeDevOnce.Do(func() {
		if s.ptyDev != nil {
			_ = s.ptyDev.Close()
		}
	})
}

// Metadata returns a snapshot of the session's protocol metadata.
func (s *Session) Metadata() protocol.PTYSession {
	s.mu.RLock()
	defer s.mu.RUnlock()
	m := s.meta
	m.InternalMirror = s.internal && !s.userInput
	m.AttachedClients = len(s.subscribers)
	m.BufferBytes = s.ring.Len()
	return m
}

// Done returns a channel closed once the process exits and output finishes draining.
func (s *Session) Done() <-chan struct{} {
	return s.done
}

// Manager manages the lifecycle of all persistent PTY sessions on a host node.
type Manager struct {
	mu           sync.RWMutex
	sessions     map[string]*Session
	bufferBytes  int
	defaultShell string
	callbacks    Callbacks
}

// NewManager creates a new cross-platform PTY manager.
func NewManager(bufferBytes int, shellOverride string, callbacks Callbacks) *Manager {
	if bufferBytes <= 0 {
		bufferBytes = DefaultRingBufferBytes
	}
	return &Manager{
		sessions:     make(map[string]*Session),
		bufferBytes:  bufferBytes,
		defaultShell: shellOverride,
		callbacks:    callbacks,
	}
}

// Create spawns a new persistent PTY session detached from any single client lifecycle.
func (m *Manager) Create(opts CreateOptions) (*Session, error) {
	shell := opts.Shell
	if shell == "" {
		if m.defaultShell != "" {
			shell = m.defaultShell
		} else {
			shell = defaultShell()
		}
	}

	// ConPTY resolves bare commands relative to cmd.Dir. Look up a named
	// shell on the host before giving the PTY its workspace directory.
	if runtime.GOOS == "windows" && filepath.Base(shell) == shell {
		path, err := exec.LookPath(shell)
		if err != nil {
			return nil, fmt.Errorf("resolve pty command %q: %w", shell, err)
		}
		if !filepath.IsAbs(path) {
			return nil, fmt.Errorf("expected absolute pty command path for %q", shell)
		}
		shell = path
	}

	cols := opts.Cols
	if cols <= 0 {
		cols = 120
	}
	rows := opts.Rows
	if rows <= 0 {
		rows = 36
	}

	cwd := opts.Cwd
	if cwd == "" {
		var err error
		cwd, err = os.Getwd()
		if err != nil {
			cwd = "."
		}
	}

	id := opts.ID
	if id == "" {
		id = newSessionID()
	}

	targetID := opts.TargetID
	if targetID == "" {
		targetID = "local"
	}

	title := opts.Title
	if title == "" {
		title = shell
	}

	p, err := gopty.New()
	if err != nil {
		return nil, fmt.Errorf("allocate pty: %w", err)
	}
	if err := p.Resize(cols, rows); err != nil {
		_ = p.Close()
		return nil, fmt.Errorf("initial pty resize (%dx%d): %w", cols, rows, err)
	}

	procCtx, cancel := context.WithCancel(context.Background())
	cmd := p.CommandContext(procCtx, shell, opts.Args...)
	cmd.Dir = cwd
	// Explicitly configure Cancel so Windows ConPTY context cancellation never dereferences nil.
	cmd.Cancel = func() error {
		if cmd.Process != nil {
			return cmd.Process.Kill()
		}
		return nil
	}

	env := append([]string{}, os.Environ()...)
	hasTerm := false
	for _, kv := range env {
		if len(kv) >= 5 && kv[:5] == "TERM=" {
			hasTerm = true
			break
		}
	}
	if !hasTerm {
		env = append(env, "TERM=xterm-256color")
	}
	env = append(env, "COLORTERM=truecolor", "PRISM_ROVER_PTY=1", "PRISM_ROVER_PTY_ID="+id)
	for k, v := range opts.Env {
		env = append(env, k+"="+v)
	}
	cmd.Env = env

	if err := cmd.Start(); err != nil {
		cancel()
		_ = p.Close()
		return nil, fmt.Errorf("start pty command %q: %w", shell, err)
	}
	closeSlaveAfterStart(p)

	pid := 0
	if cmd.Process != nil {
		pid = cmd.Process.Pid
	}

	now := time.Now().UTC().Format(time.RFC3339Nano)
	sess := &Session{
		internal: opts.Internal,
		meta: protocol.PTYSession{
			ID:         id,
			WorktreeID: opts.WorktreeID,
			TargetID:   targetID,
			Title:      title,
			Shell:      shell,
			Cwd:        cwd,
			Cols:       cols,
			Rows:       rows,
			PID:        pid,
			Status:     "running",
			CreatedAt:  now,
		},
		ptyDev:      p,
		cmd:         cmd,
		cancel:      cancel,
		ring:        NewRingBuffer(m.bufferBytes),
		subscribers: make(map[string]*subscriber),
		done:        make(chan struct{}),
	}

	m.mu.Lock()
	m.sessions[id] = sess
	m.mu.Unlock()

	if m.callbacks.OnCreate != nil {
		m.callbacks.OnCreate(sess.Metadata())
	}

	go m.pump(sess)

	return sess, nil
}

// CreateCustom registers an external PTY transport (e.g. an SSH RemotePTY) inside
// Manager with full 2 MiB ring-buffer persistence, resize, and multi-client attach.
func (m *Manager) CreateCustom(opts CreateOptions, dev CustomPTY) (*Session, error) {
	if dev == nil {
		return nil, errors.New("pty: custom device is nil")
	}
	cols := opts.Cols
	if cols <= 0 {
		cols = 120
	}
	rows := opts.Rows
	if rows <= 0 {
		rows = 36
	}
	id := opts.ID
	if id == "" {
		id = newSessionID()
	}
	targetID := opts.TargetID
	if targetID == "" {
		targetID = "ssh"
	}
	shell := opts.Shell
	if shell == "" {
		shell = "ssh"
	}
	title := opts.Title
	if title == "" {
		title = targetID + " · ssh"
	}
	cwd := opts.Cwd
	if cwd == "" {
		cwd = "~"
	}

	_, cancel := context.WithCancel(context.Background())
	now := time.Now().UTC().Format(time.RFC3339Nano)
	sess := &Session{
		internal: opts.Internal,
		meta: protocol.PTYSession{
			ID:         id,
			WorktreeID: opts.WorktreeID,
			TargetID:   targetID,
			Title:      title,
			Shell:      shell,
			Cwd:        cwd,
			Cols:       cols,
			Rows:       rows,
			PID:        0,
			Status:     "running",
			CreatedAt:  now,
		},
		ptyDev:      dev,
		custom:      dev,
		cancel:      cancel,
		ring:        NewRingBuffer(m.bufferBytes),
		subscribers: make(map[string]*subscriber),
		done:        make(chan struct{}),
	}

	m.mu.Lock()
	m.sessions[id] = sess
	m.mu.Unlock()

	if m.callbacks.OnCreate != nil {
		m.callbacks.OnCreate(sess.Metadata())
	}

	go m.pump(sess)

	return sess, nil
}

func (m *Manager) pump(sess *Session) {
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		buf := make([]byte, 32*1024)
		for {
			n, err := sess.ptyDev.Read(buf)
			if n > 0 {
				sess.appendOutput(buf[:n])
			}
			if err != nil {
				if !errors.Is(err, io.EOF) {
					// On Linux/macOS, master.Read returns EIO when the slave closes after exit.
				}
				return
			}
		}
	}()

	exitCode := 0
	if sess.custom != nil {
		code, waitErr := sess.custom.Wait()
		if waitErr != nil && code == 0 {
			exitCode = -1
		} else {
			exitCode = code
		}
	} else {
		waitErr := sess.cmd.Wait()
		if waitErr != nil {
			var exitErr *exec.ExitError
			if errors.As(waitErr, &exitErr) {
				exitCode = exitErr.ExitCode()
			} else if sess.cmd.ProcessState != nil {
				exitCode = sess.cmd.ProcessState.ExitCode()
			} else {
				exitCode = -1
			}
		} else if sess.cmd.ProcessState != nil {
			exitCode = sess.cmd.ProcessState.ExitCode()
		}
	}

	// Give the reader a brief moment to drain any final kernel PTY bytes,
	// then close the PTY device so Windows ConPTY / lingering readers unblock cleanly.
	select {
	case <-readDone:
	case <-time.After(250 * time.Millisecond):
		sess.closeDev()
		<-readDone
	}
	sess.closeDev()

	exitedAt := time.Now().UTC().Format(time.RFC3339Nano)
	sess.mu.Lock()
	sess.closed = true
	sess.meta.Status = "exited"
	sess.meta.ExitCode = &exitCode
	sess.meta.ExitedAt = exitedAt
	for k, sub := range sess.subscribers {
		close(sub.wake)
		delete(sess.subscribers, k)
	}
	metaSnap := sess.meta
	metaSnap.BufferBytes = sess.ring.Len()
	sess.mu.Unlock()

	if m.callbacks.OnExit != nil {
		m.callbacks.OnExit(metaSnap, ExitEvent{
			SessionID: metaSnap.ID,
			ExitCode:  exitCode,
			ExitedAt:  exitedAt,
		})
	}
	close(sess.done)
}

func (sess *Session) appendOutput(data []byte) {
	sess.mu.RLock()
	defer sess.mu.RUnlock()
	sess.ring.Write(data)
	for _, sub := range sess.subscribers {
		select {
		case sub.wake <- struct{}{}:
		default:
		}
	}
}

// Get retrieves a session by ID.
func (m *Manager) Get(id string) (*Session, error) {
	m.mu.RLock()
	sess, ok := m.sessions[id]
	m.mu.RUnlock()
	if !ok {
		return nil, ErrSessionNotFound
	}
	return sess, nil
}

// List returns metadata for all tracked PTY sessions, optionally filtered by worktreeID.
func (m *Manager) List(worktreeID string) []protocol.PTYSession {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]protocol.PTYSession, 0, len(m.sessions))
	for _, sess := range m.sessions {
		meta := sess.Metadata()
		if worktreeID != "" && meta.WorktreeID != worktreeID {
			continue
		}
		out = append(out, meta)
	}
	return out
}

// ActiveCount returns the number of currently running PTY sessions.
func (m *Manager) ActiveCount() int {
	m.mu.RLock()
	defer m.mu.RUnlock()
	n := 0
	for _, sess := range m.sessions {
		sess.mu.RLock()
		if sess.meta.Status == "running" {
			n++
		}
		sess.mu.RUnlock()
	}
	return n
}

// AttachResult contains the atomic ring-buffer snapshot and live output stream channel.
type AttachResult struct {
	Session      protocol.PTYSession
	Snapshot     []byte
	Seq          uint64
	DroppedBytes uint64
	Stream       <-chan OutputChunk
	Detach       func()
}

// Attach atomically captures the ring-buffer replay snapshot and subscribes a client
// to live output chunks. Disconnecting/detaching never kills the underlying PTY process.
func (m *Manager) Attach(sessionID, clientID string, sinceSeq uint64) (*AttachResult, error) {
	sess, err := m.Get(sessionID)
	if err != nil {
		return nil, err
	}

	sess.mu.Lock()
	defer sess.mu.Unlock()

	snapshot, seq, dropped := sess.ring.ReadSince(sinceSeq)
	meta := sess.meta
	meta.BufferBytes = sess.ring.Len()

	if sess.closed {
		closedCh := make(chan OutputChunk)
		close(closedCh)
		return &AttachResult{
			Session:      meta,
			Snapshot:     snapshot,
			Seq:          seq,
			DroppedBytes: dropped,
			Stream:       closedCh,
			Detach:       func() {},
		}, nil
	}

	if old, exists := sess.subscribers[clientID]; exists {
		old.cancel()
	}
	ch := make(chan OutputChunk, 8)
	sub := &subscriber{wake: make(chan struct{}, 1), stop: make(chan struct{})}
	sess.subscribers[clientID] = sub
	go sub.forward(sessionID, sess.ring, seq, ch)
	meta.AttachedClients = len(sess.subscribers)

	detach := func() {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		sub.cancel()
		if sess.subscribers[clientID] == sub {
			delete(sess.subscribers, clientID)
		}
	}

	return &AttachResult{
		Session:      meta,
		Snapshot:     snapshot,
		Seq:          seq,
		DroppedBytes: dropped,
		Stream:       ch,
		Detach:       detach,
	}, nil
}

// Write sends input bytes to a running PTY session.
func (m *Manager) Write(sessionID string, data []byte) (int, error) {
	return m.write(sessionID, data, false)
}

// WriteUser distinguishes a command entered from a client from an adapter's
// own traffic. After direct input, returning to chat is not proof that a
// command has finished. Keep that PTY alive until its process actually exits.
func (m *Manager) WriteUser(sessionID string, data []byte) (int, error) {
	return m.write(sessionID, data, true)
}

func (m *Manager) write(sessionID string, data []byte, user bool) (int, error) {
	sess, err := m.Get(sessionID)
	if err != nil {
		return 0, err
	}
	sess.mu.Lock()
	closed := sess.closed
	dev := sess.ptyDev
	if user && !closed && len(data) != 0 {
		sess.userInput = true
	}
	sess.mu.Unlock()
	if closed {
		return 0, ErrSessionExited
	}
	return dev.Write(data)
}

// Resize updates the terminal window dimensions (cols x rows).
func (m *Manager) Resize(sessionID string, cols, rows int) error {
	if cols <= 0 || rows <= 0 {
		return fmt.Errorf("invalid terminal dimensions: %dx%d", cols, rows)
	}
	sess, err := m.Get(sessionID)
	if err != nil {
		return err
	}
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.closed {
		return ErrSessionExited
	}
	if err := sess.ptyDev.Resize(cols, rows); err != nil {
		return err
	}
	sess.meta.Cols = cols
	sess.meta.Rows = rows
	return nil
}

var killGracePeriod = 2 * time.Second

// Kill terminates a PTY session process with the given signal (SIGTERM/SIGINT/SIGHUP/SIGKILL).
// For graceful signals (default/SIGTERM/SIGINT), SIGHUP is also delivered because interactive
// POSIX shells ignore SIGTERM, and the kill escalates to SIGKILL if the process has not exited
// within killGracePeriod.
func (m *Manager) Kill(sessionID, signal string) error {
	sess, err := m.Get(sessionID)
	if err != nil {
		return err
	}
	sess.mu.RLock()
	closed := sess.closed
	custom := sess.custom
	var proc *os.Process
	if sess.cmd != nil {
		proc = sess.cmd.Process
	}
	sess.mu.RUnlock()
	if closed {
		return nil
	}
	if custom != nil {
		return custom.Close()
	}
	if signal == "" {
		signal = "SIGTERM"
	}
	if err := sendSignal(proc, signal); err != nil {
		sess.cancel()
		return nil
	}

	if signal == "SIGKILL" {
		return nil
	}

	// Interactive shells ignore SIGTERM (and idle SIGINT) by POSIX convention;
	// also deliver SIGHUP so they exit cleanly just as when a terminal tab closes.
	if signal == "SIGTERM" || signal == "SIGINT" {
		_ = sendSignal(proc, "SIGHUP")
	}

	grace := killGracePeriod
	go func() {
		timer := time.NewTimer(grace)
		defer timer.Stop()
		select {
		case <-sess.done:
			return
		case <-timer.C:
			sess.mu.RLock()
			alreadyClosed := sess.closed
			p := sess.cmd.Process
			sess.mu.RUnlock()
			if alreadyClosed {
				return
			}
			if err := sendSignal(p, "SIGKILL"); err != nil {
				sess.cancel()
			}
		}
	}()
	return nil
}

// CloseAll terminates all running PTY sessions during daemon shutdown.
func (m *Manager) CloseAll() {
	m.mu.RLock()
	list := make([]*Session, 0, len(m.sessions))
	for _, s := range m.sessions {
		list = append(list, s)
	}
	m.mu.RUnlock()

	for _, s := range list {
		s.cancel()
		s.closeDev()
	}
	for _, s := range list {
		select {
		case <-s.done:
		case <-time.After(2 * time.Second):
		}
	}
}

func newSessionID() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return "pty_" + hex.EncodeToString(b)
}

func (m *Manager) HasUserTerminal() bool {
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, s := range m.sessions {
		s.mu.RLock()
		active := (!s.internal || s.userInput) && s.meta.Status == "running"
		s.mu.RUnlock()
		if active {
			return true
		}
	}
	return false
}
