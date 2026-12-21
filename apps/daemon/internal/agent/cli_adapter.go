package agent

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/pty"
)

// ----------------------------------------------------------------------------
// PTY output state machine
// ----------------------------------------------------------------------------

// CLI agent states detected from PTY output.
const (
	StateWorking = "working"
	StateBlocked = "blocked"
	StateIdle    = "idle"
	StateError   = "error"
)

const smTailBytes = 8 * 1024

type smEvent struct {
	Kind    string // "approval" | "error"
	Context string
	Line    string
}

// OutputStateMachine classifies ANSI-stripped PTY output of a CLI agent into
// working / blocked / idle / error and detects interactive approval prompts.
type OutputStateMachine struct {
	mu              sync.Mutex
	tail            string
	lastOutput      time.Time
	state           string
	quiet           time.Duration
	approvalRE      []*regexp.Regexp
	idleRE          []*regexp.Regexp
	busyRE          []*regexp.Regexp
	errorRE         []*regexp.Regexp
	approvalPending bool
	errorLines      []string
	partial         string
}

// NewOutputStateMachine builds a state machine from a provider config.
func NewOutputStateMachine(cfg ProviderConfig) *OutputStateMachine {
	cfg = cfg.withDefaults()
	return &OutputStateMachine{
		state:      StateIdle,
		quiet:      cfg.IdleQuiet,
		approvalRE: compilePatterns(cfg.ApprovalPatterns),
		idleRE:     compilePatterns(cfg.IdlePatterns),
		busyRE:     compilePatterns(cfg.BusyPatterns),
		errorRE:    compilePatterns(cfg.ErrorPatterns),
		lastOutput: time.Now(),
	}
}

func matchAny(res []*regexp.Regexp, s string) bool {
	for _, re := range res {
		if re.MatchString(s) {
			return true
		}
	}
	return false
}

func lastNonEmptyLines(s string, n int) []string {
	lines := strings.Split(s, "\n")
	out := make([]string, 0, n)
	for i := len(lines) - 1; i >= 0 && len(out) < n; i-- {
		if strings.TrimSpace(lines[i]) != "" {
			out = append([]string{lines[i]}, out...)
		}
	}
	return out
}

// Feed ingests ANSI-stripped output text.
func (s *OutputStateMachine) Feed(text string, now time.Time) []smEvent {
	if text == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.tail = tailString(s.tail+text, smTailBytes)
	s.lastOutput = now
	if s.state != StateBlocked {
		s.state = StateWorking
	}

	var events []smEvent
	// Error detection on complete lines.
	buf := s.partial + text
	parts := strings.Split(NormalizeTerminalText(buf), "\n")
	s.partial = parts[len(parts)-1]
	if len(s.partial) > 4096 {
		s.partial = tailString(s.partial, 4096)
	}
	for _, line := range parts[:len(parts)-1] {
		if strings.TrimSpace(line) != "" && matchAny(s.errorRE, line) {
			s.errorLines = append(s.errorLines, strings.TrimSpace(line))
			events = append(events, smEvent{Kind: "error", Line: strings.TrimSpace(line)})
		}
	}

	if !s.approvalPending {
		norm := NormalizeTerminalText(s.tail)
		last := lastNonEmptyLines(norm, 1)
		lastTwo := strings.Join(lastNonEmptyLines(norm, 3), "\n")
		hit := len(last) == 1 && matchAny(s.approvalRE[:min(len(s.approvalRE), 5)], strings.TrimRight(last[0], " \t"))
		if !hit && len(s.approvalRE) > 5 {
			hit = matchAny(s.approvalRE[5:], lastTwo)
		}
		if hit {
			s.approvalPending = true
			s.state = StateBlocked
			events = append(events, smEvent{Kind: "approval", Context: strings.Join(lastNonEmptyLines(norm, 12), "\n")})
		}
	}
	return events
}

// Tick advances quiet-period idle detection. It returns StateIdle or StateError
// when the agent transitions out of working, or "" when nothing changed.
func (s *OutputStateMachine) Tick(now time.Time) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state != StateWorking || now.Sub(s.lastOutput) < s.quiet {
		return ""
	}
	norm := NormalizeTerminalText(s.tail)
	recent := lastNonEmptyLines(norm, 4)
	if matchAny(s.busyRE, strings.Join(recent, "\n")) {
		return ""
	}
	if len(s.idleRE) > 0 {
		if len(recent) == 0 || !matchAny(s.idleRE, strings.TrimRight(recent[len(recent)-1], "\t")) {
			return ""
		}
	}
	if len(s.errorLines) > 0 {
		s.state = StateError
		return StateError
	}
	s.state = StateIdle
	return StateIdle
}

// MarkWorking starts a fresh prompt. A previous turn's prompt must not cause
// a quiet, slow-starting turn to be classified as complete.
func (s *OutputStateMachine) MarkWorking(now time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lastOutput = now
	s.errorLines = nil
	if s.state != StateBlocked {
		s.tail = ""
		s.partial = ""
		s.state = StateWorking
	}
}

// ResolveApproval clears an answered approval prompt.
func (s *OutputStateMachine) ResolveApproval(now time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.approvalPending = false
	s.tail = ""
	s.partial = ""
	s.lastOutput = now
	s.state = StateWorking
}

// State returns the current state.
func (s *OutputStateMachine) State() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.state
}

// ErrorLines returns error lines detected since the last MarkWorking.
func (s *OutputStateMachine) ErrorLines() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.errorLines...)
}

// classifyApproval infers a permission ask from the text around an approval prompt.
func classifyApproval(context string) PermissionAsk {
	lines := lastNonEmptyLines(context, 12)
	prompt := ""
	if len(lines) > 0 {
		prompt = strings.TrimSpace(lines[len(lines)-1])
	}
	lower := strings.ToLower(context)
	command := ""
	for i := len(lines) - 1; i >= 0; i-- {
		l := strings.TrimSpace(lines[i])
		ll := strings.ToLower(l)
		if idx := strings.Index(ll, "command:"); idx >= 0 {
			command = strings.TrimSpace(l[idx+len("command:"):])
			break
		}
		if strings.HasPrefix(l, "$ ") {
			command = strings.TrimSpace(l[2:])
			break
		}
	}
	kind := ActionShell
	switch {
	case gitPushRE.MatchString(lower):
		kind = ActionGitPush
	case strings.Contains(lower, "mcp"):
		kind = ActionMCPTool
	case strings.Contains(lower, "delete") || strings.Contains(lower, "remove file") || strings.Contains(lower, "rm -"):
		kind = ActionFileDelete
	case command == "" && (strings.Contains(lower, "write") || strings.Contains(lower, "edit") || strings.Contains(lower, "patch") || strings.Contains(lower, "create file") || strings.Contains(lower, "modify")):
		kind = ActionFileWrite
	}
	return PermissionAsk{
		ActionKind:  kind,
		Title:       "CLI approval: " + truncate(prompt, 160),
		Description: context,
		Command:     command,
		Source:      SourceNative,
	}
}

// ----------------------------------------------------------------------------
// CLI PTY runtime
// ----------------------------------------------------------------------------

type cliTurn struct {
	screen    strings.Builder
	started   bool
	settled   time.Time
	signal    chan string
	capture   strings.Builder
	submitted bool
}

// cliRuntime hosts a CLI coding agent inside a persistent pty.Manager session.
// Switching Chat UI <-> Raw CLI never touches the process: both views observe
// the same PTY session.
type cliRuntime struct {
	host     runtimeHost
	ptyMgr   *pty.Manager
	cfg      ProviderConfig
	spec     runtimeSpec
	sm       *OutputStateMachine
	stripper ansiStripper
	console  *codexConsole

	mu           sync.Mutex
	sessionID    string
	alive        bool
	closing      bool
	turn         *cliTurn
	detach       func()
	createdFiles []string
	createdDirs  []string

	ctx    context.Context
	cancel context.CancelFunc
	done   chan struct{}
}

func newCLIRuntime(host runtimeHost, cfg ProviderConfig, spec runtimeSpec, ptyMgr *pty.Manager) *cliRuntime {
	ctx, cancel := context.WithCancel(context.Background())
	cfg = cfg.withDefaults()
	r := &cliRuntime{
		host:   host,
		ptyMgr: ptyMgr,
		cfg:    cfg,
		spec:   spec,
		sm:     NewOutputStateMachine(cfg),
		ctx:    ctx,
		cancel: cancel,
		done:   make(chan struct{}),
	}
	if cfg.Name == "codex" && cfg.BracketedPaste {
		r.console = &codexConsole{ready: make(chan struct{})}
	}
	return r
}

// buildLaunch computes argv + env for the CLI, injecting MCP servers, the
// permission hook, the model and policy flags.
func (r *cliRuntime) buildLaunch() ([]string, map[string]string, error) {
	args := append([]string{}, r.cfg.Args...)
	if r.console != nil {
		args = append(args, "--no-alt-screen")
	}
	env := map[string]string{
		"PRISM_ROVER_THREAD_ID":   r.spec.ThreadID,
		"PRISM_ROVER_WORKTREE_ID": r.spec.WorktreeID,
	}
	if r.console != nil {
		env["TERM"] = "xterm-256color"
	}
	for k, v := range r.cfg.Env {
		env[k] = v
	}
	for k, v := range r.spec.ExtraEnv {
		env[k] = v
	}
	if r.spec.Model != "" && r.cfg.ModelFlag != "" {
		args = append(args, r.cfg.ModelFlag, r.spec.Model)
	}

	args = append(args, effortArgs(r.cfg.Name, r.spec.ReasoningEffort)...)
	hookActive := false
	if r.cfg.PermissionHook == HookClaude && r.spec.HookURL != "" {
		path := filepath.Join(r.spec.RuntimeDir, "claude-settings.json")
		if err := writePrivateJSON(path, claudeHookSettings(r.spec.HookURL, r.spec.ThreadID, r.spec.HookToken)); err != nil {
			return nil, nil, fmt.Errorf("write claude hook settings: %w", err)
		}
		r.createdFiles = append(r.createdFiles, path)
		args = append(args, "--settings", path)
		hookActive = true
	}
	if r.spec.HookURL != "" {
		env["PRISM_ROVER_HOOK_URL"] = r.spec.HookURL
		env["PRISM_ROVER_HOOK_TOKEN"] = r.spec.HookToken
	}
	// Without a live hook, map the policy onto the CLI's native permission flags.
	if !hookActive {
		normPol := NormalizePolicy(r.spec.Policy)
		if pa := r.cfg.PolicyArgs[normPol]; len(pa) > 0 {
			args = append(args, pa...)
		} else {
			args = append(args, r.cfg.PolicyArgs[r.spec.Policy]...)
		}
	}

	mcp, err := injectMCP(r.cfg.MCPInjection, r.spec.MCPServers, r.spec.RuntimeDir, r.spec.Cwd)
	if err != nil {
		return nil, nil, err
	}
	args = append(args, mcp.Args...)
	for k, v := range mcp.Env {
		env[k] = v
	}
	r.createdFiles = append(r.createdFiles, mcp.CreatedFiles...)
	r.createdDirs = append(r.createdDirs, mcp.CreatedDirs...)
	return args, env, nil
}

func (r *cliRuntime) Start(ctx context.Context) error {
	if r.ptyMgr == nil {
		return fmt.Errorf("%w: no PTY manager configured", ErrRuntimeUnavailable)
	}
	path, err := exec.LookPath(r.cfg.Command)
	if err != nil {
		return fmt.Errorf("%w: %s CLI %q not found in PATH", ErrRuntimeUnavailable, r.cfg.DisplayName, r.cfg.Command)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	args, env, err := r.buildLaunch()
	if err != nil {
		r.cleanupFiles()
		return err
	}
	sess, err := r.ptyMgr.Create(pty.CreateOptions{Internal: true,
		WorktreeID: r.spec.WorktreeID,
		Title:      r.spec.Title,
		Shell:      path,
		Args:       args,
		Cwd:        r.spec.Cwd,
		Env:        env,
		Cols:       120,
		Rows:       36,
	})
	if err != nil {
		r.cleanupFiles()
		return fmt.Errorf("%w: spawn %s in PTY: %v", ErrRuntimeUnavailable, r.cfg.Command, err)
	}
	meta := sess.Metadata()
	att, err := r.ptyMgr.Attach(meta.ID, "agent-sm-"+r.spec.ThreadID, 0)
	if err != nil {
		_ = r.ptyMgr.Kill(meta.ID, "SIGKILL")
		r.cleanupFiles()
		return fmt.Errorf("attach state machine to PTY: %w", err)
	}
	r.mu.Lock()
	r.sessionID = meta.ID
	r.alive = true
	r.detach = att.Detach
	r.mu.Unlock()

	if len(att.Snapshot) > 0 {
		r.onOutput(att.Snapshot)
	}
	go r.pump(att.Stream, sess)
	go r.ticker()
	return nil
}

func (r *cliRuntime) pump(stream <-chan pty.OutputChunk, sess *pty.Session) {
	for chunk := range stream {
		r.onOutput(chunk.Data)
	}
	// Stream closes on process exit or detach.
	select {
	case <-sess.Done():
	case <-r.ctx.Done():
		select {
		case <-sess.Done():
		case <-time.After(3 * time.Second):
		}
	}
	code := 0
	if ec := sess.Metadata().ExitCode; ec != nil {
		code = *ec
	}
	r.onExit(code)
}

func (r *cliRuntime) onOutput(data []byte) {
	text := r.stripper.Feed(data)
	r.mu.Lock()
	r.observeCodex(data)
	if text == "" {
		r.mu.Unlock()
		return
	}
	events := r.sm.Feed(text, time.Now())
	t := r.turn
	if t != nil {
		t.capture.WriteString(text)
		if t.capture.Len() > 256*1024 {
			trimmed := tailString(t.capture.String(), 128*1024)
			t.capture.Reset()
			t.capture.WriteString(trimmed)
		}
	}
	r.mu.Unlock()
	if t == nil && r.sm.State() == StateWorking {
		r.host.SetStatus("working", "CLI output")
	}
	for _, ev := range events {
		switch ev.Kind {
		case "approval":
			go r.handleApproval(ev.Context)
		case "error":
			r.host.EmitEvent("error", map[string]any{"code": "cli_output", "message": ev.Line, "recoverable": true})
		}
	}
}

func (r *cliRuntime) handleApproval(context string) {
	ask := classifyApproval(context)
	verdict, err := r.host.Authorize(r.ctx, ask)
	if r.ctx.Err() != nil {
		return
	}
	input := r.cfg.ApproveInput
	if err != nil || !verdict.Allowed() {
		input = r.cfg.DenyInput
	}
	r.mu.Lock()
	id := r.sessionID
	alive := r.alive
	r.mu.Unlock()
	// A fast CLI may print its next prompt before Write returns. Reset the
	// answered prompt first so that output cannot be cleared afterwards.
	r.sm.ResolveApproval(time.Now())
	if alive {
		if _, werr := r.ptyMgr.Write(id, []byte(input)); werr != nil {
			r.host.Logf("cli[%s] write approval answer: %v", r.spec.ThreadID, werr)
		}
	}
}

func (r *cliRuntime) ticker() {
	t := time.NewTicker(100 * time.Millisecond)
	defer t.Stop()
	for {
		select {
		case <-r.done:
			return
		case <-r.ctx.Done():
			return
		case now := <-t.C:
			r.mu.Lock()
			turn := r.turn
			if turn != nil && !turn.submitted {
				r.mu.Unlock()
				continue
			}
			var st string
			if turn != nil && r.console != nil && turn.started {
				if !turn.settled.IsZero() && now.Sub(turn.settled) >= 200*time.Millisecond && r.sm.State() != StateBlocked {
					st = StateIdle
					if r.console.state == "error" || len(r.sm.ErrorLines()) > 0 {
						st = StateError
					}
				}
			} else {
				st = r.sm.Tick(now)
			}
			r.mu.Unlock()
			if st == "" {
				continue
			}
			if turn != nil {
				select {
				case turn.signal <- st:
				default:
				}
			} else {
				reason := "CLI agent idle"
				if st == StateError {
					reason = "CLI agent reported an error"
				}
				r.host.SetStatus(st, reason)
			}
		}
	}
}

func (r *cliRuntime) onExit(code int) {
	r.mu.Lock()
	r.alive = false
	closing := r.closing
	turn := r.turn
	r.mu.Unlock()
	select {
	case <-r.done:
	default:
		close(r.done)
	}
	if turn != nil {
		select {
		case turn.signal <- fmt.Sprintf("exit:%d", code):
		default:
		}
	}
	if closing {
		return
	}
	if code != 0 {
		r.host.EmitEvent("error", map[string]any{"code": "cli_exit", "message": fmt.Sprintf("%s exited with code %d", r.cfg.DisplayName, code), "recoverable": true})
		if turn == nil {
			r.host.SetStatus("error", fmt.Sprintf("CLI exited (%d)", code))
		}
	} else {
		r.host.EmitEvent("system", map[string]any{"message": r.cfg.DisplayName + " process exited"})
		if turn == nil {
			r.host.SetStatus("idle", "CLI exited")
		}
	}
}

func (r *cliRuntime) write(data string) error {
	r.mu.Lock()
	id := r.sessionID
	alive := r.alive
	r.mu.Unlock()
	if !alive {
		return ErrRuntimeExited
	}
	_, err := r.ptyMgr.Write(id, []byte(data))
	return err
}

func (r *cliRuntime) Prompt(ctx context.Context, in PromptInput) (TurnResult, error) {
	if err := r.awaitCodex(ctx); err != nil {
		return TurnResult{}, err
	}
	t := &cliTurn{signal: make(chan string, 4)}
	r.mu.Lock()
	if !r.alive {
		r.mu.Unlock()
		return TurnResult{}, ErrRuntimeExited
	}
	if r.turn != nil {
		r.mu.Unlock()
		return TurnResult{}, ErrTurnInProgress
	}
	r.turn = t
	r.sm.MarkWorking(time.Now())
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		if r.turn == t {
			r.turn = nil
		}
		r.mu.Unlock()
	}()

	text := strings.ReplaceAll(in.Text, "\r\n", "\n")
	for _, c := range text {
		if c < 32 && c != '\n' && c != '\t' || c == 127 || c >= 128 && c <= 159 {
			return TurnResult{}, invalidf("unsupported terminal control character")
		}
	}
	if r.cfg.BracketedPaste {
		if err := r.write("\x1b[200~" + text + "\x1b[201~"); err != nil {
			return TurnResult{}, err
		}
		if r.cfg.SubmitDelay > 0 {
			select {
			case <-time.After(r.cfg.SubmitDelay):
			case <-ctx.Done():
				return TurnResult{}, ctx.Err()
			}
		}
		if err := r.write(r.cfg.SubmitInput); err != nil {
			return TurnResult{}, err
		}
	} else {
		flat := strings.Join(strings.Fields(strings.ReplaceAll(text, "\n", " ")), " ")
		if err := r.write(flat + r.cfg.SubmitInput); err != nil {
			return TurnResult{}, err
		}
	}
	// Do not reset state here. The PTY may have already delivered a prompt,
	// approval request, or error while Write was returning.
	r.mu.Lock()
	t.submitted = true
	r.mu.Unlock()

	select {
	case sig := <-t.signal:
		if r.console != nil && sig == StateIdle && !strings.HasPrefix(strings.TrimSpace(text), "/") {
			r.mu.Lock()
			accepted := t.started
			r.mu.Unlock()
			if !accepted {
				return TurnResult{}, errors.New("Codex did not confirm submission. Check Raw CLI before retrying.")
			}
		}
		res := TurnResult{Text: r.turnText(t, text), StopReason: "end_turn"}
		switch {
		case sig == StateError:
			lines := r.sm.ErrorLines()
			res.Failed = true
			res.StopReason = "error"
			if len(lines) > 0 {
				res.FailReason = lines[0]
				for _, line := range lines {
					if qf, ok := DetectQuotaExhausted(line); ok {
						res.QuotaExhausted = true
						res.StopReason = "quota_exhausted"
						res.FailReason = qf.Reason
						res.RetryAfter = qf.RetryAfter
						break
					}
				}
			} else {
				res.FailReason = "CLI agent reported an error"
			}
		case strings.HasPrefix(sig, "exit:"):
			res.StopReason = "exited"
			if sig != "exit:0" {
				return res, fmt.Errorf("%w (%s)", ErrRuntimeExited, sig)
			}
		}
		return res, nil
	case <-ctx.Done():
		_ = r.write(r.cfg.InterruptInput)
		return TurnResult{Text: r.turnText(t, text), StopReason: "cancelled"}, ctx.Err()
	}
}

func (r *cliRuntime) turnText(t *cliTurn, prompt string) string {
	r.mu.Lock()
	raw := t.capture.String()
	screen := t.screen.String()
	r.mu.Unlock()
	if r.cfg.Name == "codex" {
		if msg, ok := codexTranscript(screen); ok {
			return msg
		}
		raw = cleanCodexFrames(dropInputEcho(raw), prompt)
	}
	return cleanCapture(raw, prompt)
}

// cleanCapture converts captured PTY text into a readable transcript, dropping
// the echoed prompt and trailing shell prompt.
func cleanCapture(raw, prompt string) string {
	norm := NormalizeTerminalText(raw)
	lines := strings.Split(norm, "\n")
	flatPrompt := strings.Join(strings.Fields(prompt), " ")
	out := make([]string, 0, len(lines))
	for _, l := range lines {
		tl := strings.TrimSpace(l)
		if flatPrompt != "" && tl != "" && strings.Contains(strings.Join(strings.Fields(tl), " "), flatPrompt) {
			continue
		}
		out = append(out, strings.TrimRight(l, " \t"))
	}
	// Drop trailing blank lines and a trailing bare prompt line.
	for len(out) > 0 && strings.TrimSpace(out[len(out)-1]) == "" {
		out = out[:len(out)-1]
	}
	if len(out) > 0 && matchAny(compilePatterns(DefaultIdlePatterns), out[len(out)-1]) && len(strings.TrimSpace(out[len(out)-1])) <= 32 {
		out = out[:len(out)-1]
	}
	for len(out) > 0 && strings.TrimSpace(out[0]) == "" {
		out = out[1:]
	}
	return tailString(strings.TrimSpace(strings.Join(out, "\n")), 16*1024)
}

func (r *cliRuntime) Cancel() error {
	return r.write(r.cfg.InterruptInput)
}

func (r *cliRuntime) PTYSessionID() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.sessionID
}

func (r *cliRuntime) Alive() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.alive
}

// State exposes the current output state machine state.
func (r *cliRuntime) State() string { return r.sm.State() }

func (r *cliRuntime) cleanupFiles() {
	for _, f := range r.createdFiles {
		_ = os.Remove(f)
	}
	for i := len(r.createdDirs) - 1; i >= 0; i-- {
		_ = os.Remove(r.createdDirs[i]) // only removes when empty
	}
	r.createdFiles, r.createdDirs = nil, nil
}

func (r *cliRuntime) roleChannel() *roleBridge { return r.spec.bridge }
func (r *cliRuntime) Close() error {
	r.spec.bridge.close()
	r.mu.Lock()
	if r.closing {
		r.mu.Unlock()
		return nil
	}
	r.closing = true
	id := r.sessionID
	alive := r.alive
	detach := r.detach
	r.mu.Unlock()
	r.cancel()
	if alive && id != "" {
		_ = r.ptyMgr.Kill(id, "SIGTERM")
		if sess, err := r.ptyMgr.Get(id); err == nil {
			select {
			case <-sess.Done():
			case <-time.After(3 * time.Second):
				_ = r.ptyMgr.Kill(id, "SIGKILL")
			}
		}
	}
	if detach != nil {
		detach()
	}
	r.mu.Lock()
	r.cleanupFiles()
	r.mu.Unlock()
	return nil
}

// ----------------------------------------------------------------------------
// Local HTTP permission hook
// ----------------------------------------------------------------------------

// HookHandler returns the local HTTP permission hook endpoint (mount it at e.g.
// /internal/agent/hook). CLI agents (Claude Code PreToolUse hooks, or any tool
// POSTing the generic JSON shape) call it with ?threadId=<id>&token=<hookToken>;
// the request blocks until the permission is resolved from any client.
//
// Claude Code payload: {"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{...}}
// -> {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow|deny","permissionDecisionReason":"..."}}
//
// Generic payload: {"actionKind","title","description","command","filePath","diffPreview","toolName","source"}
// -> {"decision":"allow_once|allow_always|deny","reason":"...","permissionId":"..."}
func (m *Manager) HookHandler() http.Handler {
	return http.HandlerFunc(m.serveHook)
}

func (m *Manager) serveHook(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	threadID := firstNonEmpty(r.URL.Query().Get("threadId"), r.Header.Get("X-Prover-Thread-Id"))
	token := firstNonEmpty(r.URL.Query().Get("token"), r.Header.Get("X-Prover-Hook-Token"))
	ts, err := m.state(threadID)
	if err != nil {
		http.Error(w, "unknown thread", http.StatusNotFound)
		return
	}
	ts.mu.Lock()
	expected := ts.hookToken
	ts.mu.Unlock()
	if token == "" || subtle.ConstantTimeCompare([]byte(token), []byte(expected)) != 1 {
		http.Error(w, "invalid hook token", http.StatusUnauthorized)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 4<<20))
	if err != nil {
		http.Error(w, "read body: "+err.Error(), http.StatusBadRequest)
		return
	}
	var raw map[string]any
	if err := json.Unmarshal(body, &raw); err != nil {
		http.Error(w, "invalid JSON body", http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Type", "application/json")

	if event, ok := raw["hook_event_name"].(string); ok {
		if event != "PreToolUse" {
			_ = json.NewEncoder(w).Encode(map[string]any{})
			return
		}
		if toolName, _ := raw["tool_name"].(string); toolName == "AskUserQuestion" {
			if qReq, ok := questionFromClaudeHook(raw); ok {
				answered, qErr := m.AskQuestion(r.Context(), ts.thread.ID, qReq)
				if qErr != nil || answered.Status == "cancelled" {
					_ = json.NewEncoder(w).Encode(map[string]any{
						"hookSpecificOutput": map[string]any{
							"hookEventName":            "PreToolUse",
							"permissionDecision":       "deny",
							"permissionDecisionReason": "User dismissed interactive question in PrismRover",
						},
					})
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"hookSpecificOutput": map[string]any{
						"hookEventName":            "PreToolUse",
						"permissionDecision":       "deny",
						"permissionDecisionReason": "User answered via PrismRover:\n" + formatQuestionAnswers(answered, answered.Answers),
					},
				})
				return
			}
		}
		ask := askFromClaudeHook(raw)
		verdict, err := m.authorize(r.Context(), ts, ask)
		decision := "allow"
		if err != nil || !verdict.Allowed() {
			decision = "deny"
		}
		reason := verdict.Reason
		if reason == "" {
			reason = "PrismRover " + verdict.Decision
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"hookSpecificOutput": map[string]any{
				"hookEventName":            "PreToolUse",
				"permissionDecision":       decision,
				"permissionDecisionReason": reason,
			},
		})
		return
	}

	str := func(k string) string { s, _ := raw[k].(string); return s }
	ask := PermissionAsk{
		ActionKind:  str("actionKind"),
		Title:       str("title"),
		Description: str("description"),
		Command:     str("command"),
		FilePath:    str("filePath"),
		DiffPreview: str("diffPreview"),
		ToolName:    str("toolName"),
		Source:      str("source"),
	}
	if ask.ActionKind == "" && ask.Command != "" {
		ask.ActionKind = classifyCommand(ask.Command)
	}
	verdict, err := m.authorize(r.Context(), ts, ask)
	resp := map[string]any{"decision": verdict.Decision, "reason": verdict.Reason, "automatic": verdict.Automatic}
	if verdict.Permission != nil {
		resp["permissionId"] = verdict.Permission.ID
	}
	if err != nil && !errors.Is(err, context.Canceled) {
		resp["error"] = err.Error()
	}
	_ = json.NewEncoder(w).Encode(resp)
}

// askFromClaudeHook maps a Claude Code PreToolUse payload to a permission ask.
func askFromClaudeHook(raw map[string]any) PermissionAsk {
	tool, _ := raw["tool_name"].(string)
	input, _ := raw["tool_input"].(map[string]any)
	ask := PermissionAsk{Source: SourceNative}
	switch {
	case tool == "Bash":
		ask.Command = stringField(input, "command")
		ask.ActionKind = classifyCommand(ask.Command)
		ask.Description = stringField(input, "description")
	case tool == "Write" || tool == "Edit" || tool == "MultiEdit" || tool == "NotebookEdit":
		ask.ActionKind = ActionFileWrite
		ask.FilePath = stringField(input, "file_path", "notebook_path")
		switch tool {
		case "Write":
			ask.DiffPreview = simpleDiff(ask.FilePath, "", stringField(input, "content"))
		case "Edit":
			ask.DiffPreview = simpleDiff(ask.FilePath, stringField(input, "old_string"), stringField(input, "new_string"))
		case "MultiEdit":
			if edits, ok := input["edits"].([]any); ok {
				var sb strings.Builder
				for _, e := range edits {
					if em, ok := e.(map[string]any); ok {
						sb.WriteString(simpleDiff(ask.FilePath, stringField(em, "old_string"), stringField(em, "new_string")))
					}
				}
				ask.DiffPreview = sb.String()
			}
		}
		ask.Title = tool + " " + ask.FilePath
	case strings.HasPrefix(tool, "mcp__"):
		ask.ActionKind = ActionMCPTool
		ask.Source = SourceMCP
		ask.ToolName = tool
		if raw, err := json.Marshal(input); err == nil {
			ask.Description = truncate(string(raw), 4096)
		}
	default:
		ask.ActionKind = ActionOther
		ask.ToolName = tool
		ask.Title = "Use tool " + tool
	}
	return ask
}

func questionFromClaudeHook(raw map[string]any) (protocol.QuestionRequest, bool) {
	input, _ := raw["tool_input"].(map[string]any)
	list, ok := input["questions"].([]any)
	if !ok || len(list) == 0 {
		return protocol.QuestionRequest{}, false
	}
	items := make([]protocol.QuestionItem, 0, len(list))
	for i, entry := range list {
		qm, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		prompt := stringField(qm, "question", "prompt")
		if prompt == "" {
			continue
		}
		multi, _ := qm["multiSelect"].(bool)
		if !multi {
			multi, _ = qm["is_multi_select"].(bool)
		}
		var opts []protocol.QuestionOption
		if rawOpts, ok := qm["options"].([]any); ok {
			for j, ro := range rawOpts {
				switch v := ro.(type) {
				case string:
					rec := strings.HasPrefix(v, "(Recommended)")
					opts = append(opts, protocol.QuestionOption{
						ID:          fmt.Sprintf("opt%d", j+1),
						Label:       strings.TrimSpace(strings.TrimPrefix(v, "(Recommended)")),
						Recommended: rec,
					})
				case map[string]any:
					lbl := stringField(v, "label", "title", "value")
					if lbl == "" {
						continue
					}
					rec := strings.HasPrefix(lbl, "(Recommended)")
					if b, ok := v["recommended"].(bool); ok {
						rec = b
					}
					opts = append(opts, protocol.QuestionOption{
						ID:          fmt.Sprintf("opt%d", j+1),
						Label:       strings.TrimSpace(strings.TrimPrefix(lbl, "(Recommended)")),
						Description: stringField(v, "description"),
						Recommended: rec,
					})
				}
			}
		}
		items = append(items, protocol.QuestionItem{
			ID:          fmt.Sprintf("q%d", i+1),
			Prompt:      prompt,
			Context:     stringField(qm, "header", "context"),
			MultiSelect: multi,
			Options:     opts,
			AllowCustom: true,
		})
	}
	if len(items) == 0 {
		return protocol.QuestionRequest{}, false
	}
	return protocol.QuestionRequest{
		Source:     "claude_code",
		Title:      "Claude Code Question",
		StepIndex:  1,
		TotalSteps: len(items),
		Questions:  items,
	}, true
}

// A full-screen input box can be repainted several times with no intervening
// newline. Filter only the transcript, never the PTY, approvals or raw view.
var codexBorder = regexp.MustCompile(`─{12,}`)
var codexStatus = regexp.MustCompile(`(?i)^[\s·•]*(?:\?\s*for\s*)?shortcuts\s*$|(?i)^[\s·•]*waiting\s*for\s*startup[^\n]*?esc\s*(?:to\s*)?cancel[^\n]*`)

func cleanCodexFrames(raw, prompt string) string {
	if !codexBorder.MatchString(raw) {
		return raw
	}
	compact := func(s string) string { return strings.Join(strings.Fields(s), "") }
	fingerprint := []rune(compact(prompt))
	fingerprint = fingerprint[:min(24, len(fingerprint))]
	parts := codexBorder.Split(raw, -1)
	for i, part := range parts {
		body := strings.TrimSpace(part)
		if strings.HasPrefix(body, "›") && len(fingerprint) > 0 && strings.HasPrefix(compact(strings.TrimPrefix(body, "›")), string(fingerprint)) {
			parts[i] = ""
			continue
		}
		parts[i] = codexStatus.ReplaceAllString(part, "")
	}
	return strings.Join(parts, "\n")
}
