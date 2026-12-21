package agent

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/pty"
)

// Pi speaks line-delimited JSON. A successful prompt response means accepted,
// not finished. Keep one child per thread to preserve its in-memory context.
type piRuntime struct {
	sessionCommands
	host       runtimeHost
	cfg        ProviderConfig
	spec       runtimeSpec
	ptyMgr     *pty.Manager
	mirror     *terminalMirror
	cmd        *exec.Cmd
	stdin      io.WriteCloser
	writeMu    sync.Mutex
	turnMu     sync.Mutex
	cancelTurn context.CancelFunc
	steerID    string
	steerAck   chan bool
	streaming  bool
	events     chan piEvent
	stop       chan struct{}
	done       chan struct{}
	closeOnce  sync.Once
}
type piEvent struct {
	Type, ID, Command, Error, ToolCallID, ToolName, Method, Title string
	Success, IsError, Aborted                                     bool
	DurationMs                                                    int64
	Data                                                          struct {
		Commands     []runtimeCommand
		Disposition  string
		AgentInvoked *bool
	}
	AssistantMessageEvent struct{ Type, Delta string }
	Args                  map[string]any
	Result                json.RawMessage
	Message               struct {
		Role, StopReason, ErrorMessage string
		Usage                          struct{ Input, Output, TotalTokens int64 }
		Content                        json.RawMessage
	}
}

func newPiRuntime(h runtimeHost, c ProviderConfig, s runtimeSpec, p *pty.Manager) *piRuntime {
	return &piRuntime{host: h, cfg: c, spec: s, ptyMgr: p, events: make(chan piEvent, 64), done: make(chan struct{}), stop: make(chan struct{})}
}
func (r *piRuntime) Start(ctx context.Context) error {
	args := append([]string{}, r.cfg.Args...)
	if r.cfg.ModelFlag != "" && r.spec.Model != "" {
		args = append(args, r.cfg.ModelFlag, r.spec.Model)
	}
	args = append(args, effortArgs(r.cfg.Name, r.spec.ReasoningEffort)...)
	cmd := exec.Command(r.cfg.Command, args...)
	cmd.Dir = r.spec.Cwd
	cmd.Env = mergeEnv(os.Environ(), r.cfg.Env, r.spec.ExtraEnv, map[string]string{"PRISM_ROVER_THREAD_ID": r.spec.ThreadID, "PRISM_ROVER_WORKTREE_ID": r.spec.WorktreeID})
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		stdin.Close()
		return err
	}
	cmd.Stderr = io.Discard
	cmd.WaitDelay = time.Second
	if err = cmd.Start(); err != nil {
		return fmt.Errorf("%w: Pi: %v", ErrRuntimeUnavailable, err)
	}
	r.cmd, r.stdin = cmd, stdin
	r.mirror = newTerminalMirror(r.ptyMgr, r.spec.WorktreeID, r.spec.Cwd, r.spec.Title+" · Pi RPC")
	go func() {
		defer close(r.done)
		defer r.mirror.Close()
		defer cmd.Wait()
		defer close(r.events)
		sc := bufio.NewScanner(stdout)
		sc.Buffer(make([]byte, 65536), 16<<20)
		for sc.Scan() {
			var e piEvent
			if err := json.Unmarshal(sc.Bytes(), &e); err != nil && e.Type != "extension_ui_request" {
				continue
			}
			if e.Type == "response" && strings.HasPrefix(e.ID, "steer_") {
				r.turnMu.Lock()
				if e.ID == r.steerID {
					select {
					case r.steerAck <- e.Success:
					default:
					}
				}
				r.turnMu.Unlock()
				continue
			}
			if e.Type == "agent_settled" || e.Type == "agent_end" || e.Type == "response" && e.Command == "prompt" && e.Success {
				r.turnMu.Lock()
				r.streaming = e.Type == "response"
				r.turnMu.Unlock()
			}
			if e.Type == "response" && e.ID == "commands" {
				if e.Success {
					r.updateCommands(e.Data.Commands, r.spec)
				}
				continue
			}
			if e.Type == "extension_ui_request" {
				// Never grant a prompt from an extension implicitly. A terminal can be
				// used for extensions that require interactive custom UI.
				switch e.Method {
				case "confirm", "input", "editor", "select":
					r.host.EmitEvent("system", map[string]any{"message": "Pi extension UI cancelled: " + e.Title})
					_ = r.send(map[string]any{"type": "extension_ui_response", "id": e.ID, "cancelled": true})
				case "notify":
					var note struct{ Message string }
					_ = json.Unmarshal(sc.Bytes(), &note)
					r.host.EmitEvent("system", map[string]any{"message": firstNonEmpty(note.Message, e.Title)})
				}
				continue
			}
			select {
			case r.events <- e:
			case <-r.stop:
				return
			}
		}
		if sc.Err() != nil {
			_ = cmd.Process.Kill()
		}
	}()
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if err = r.send(map[string]any{"type": "get_state", "id": "init"}); err == nil {
		for err == nil {
			select {
			case <-ctx.Done():
				err = ctx.Err()
			case e, ok := <-r.events:
				if !ok {
					err = ErrRuntimeExited
					break
				}
				if e.Type == "response" && e.ID == "init" {
					if e.Success {
						_ = r.send(map[string]string{"type": "get_commands", "id": "commands"})
						return nil
					}
					err = fmt.Errorf("get_state: %s", e.Error)
				}
			}
		}
	}
	_ = r.Close()
	return fmt.Errorf("%w: Pi RPC startup: %v", ErrRuntimeUnavailable, err)
}
func (r *piRuntime) send(v any) error {
	r.writeMu.Lock()
	defer r.writeMu.Unlock()
	return json.NewEncoder(r.stdin).Encode(v)
}
func (r *piRuntime) Prompt(ctx context.Context, in PromptInput) (out TurnResult, err error) {
	// The manager cancels both the context and the runtime. Coalesce
	// them into one abort, otherwise a second settlement can end the next turn.
	ctx, cancel := context.WithCancel(ctx)
	r.turnMu.Lock()
	r.cancelTurn = cancel
	r.turnMu.Unlock()
	defer func() {
		cancel()
		r.turnMu.Lock()
		r.cancelTurn = nil
		r.streaming = false
		r.turnMu.Unlock()
	}()
	id := newID("pi")
	if err = ctx.Err(); err != nil {
		return
	}
	if err = r.send(map[string]any{"type": "prompt", "message": in.Text, "id": id}); err != nil {
		return
	}
	r.mirror.Write("\n❯ " + in.Text + "\n")
	var text strings.Builder
	var current strings.Builder
	var modern, accepted, ended bool
	defer func() {
		out.Text = text.String()
		if text.Len() > 0 {
			r.host.EmitEvent("assistant_delta", map[string]any{"messageId": id, "delta": "", "done": true})
		}
	}()
	emit := func(s string) {
		if s == "" {
			return
		}
		text.WriteString(s)
		current.WriteString(s)
		r.mirror.Write(s)
		r.host.EmitEvent("assistant_delta", map[string]any{"messageId": id, "delta": s})
	}
	// Drain cancellation events before allowing the next prompt. On timeout
	// discard the child so stale events can never be attached to a later turn.
	cancelled := ctx.Done()
	var timeout <-chan time.Time
	for {
		select {
		case <-cancelled:
			cancelled = nil
			timeout = time.After(3 * time.Second)
			_ = r.send(map[string]string{"type": "abort", "id": newID("abort")})
		case <-timeout:
			_ = r.Close()
			return out, ctx.Err()
		case e, ok := <-r.events:
			if !ok {
				if ctx.Err() != nil {
					return out, ctx.Err()
				}
				return out, ErrRuntimeExited
			}
			switch e.Type {
			case "response":
				if e.ID != id {
					continue
				}
				if !e.Success {
					return out, fmt.Errorf("Pi prompt: %s", e.Error)
				}
				accepted = true
				modern = e.Data.Disposition != ""
				if e.Data.Disposition == "handled" || (e.Data.AgentInvoked != nil && !*e.Data.AgentInvoked) || (!modern && ended) {
					return out, ctx.Err()
				}
			case "message_start":
				current.Reset()
			case "message_update":
				if e.AssistantMessageEvent.Type == "text_delta" {
					emit(e.AssistantMessageEvent.Delta)
				}
			case "message_end":
				msg := e.Message
				if msg.Role != "assistant" {
					continue
				}
				if current.Len() == 0 {
					var blocks []struct{ Type, Text string }
					_ = json.Unmarshal(msg.Content, &blocks)
					for _, b := range blocks {
						if b.Type == "text" {
							emit(b.Text)
						}
					}
				}
				current.Reset()
				out.ContextTokens = msg.Usage.TotalTokens
				out.InputTokens += msg.Usage.Input
				out.OutputTokens += msg.Usage.Output
				out.Failed = msg.StopReason == "error"
				out.FailReason = msg.ErrorMessage
				if msg.StopReason == "aborted" {
					out.StopReason = "cancelled"
				}
			case "tool_execution_start":
				if r.spec.bridge != nil {
					continue
				}
				r.mirror.Write("\n" + e.ToolName + "\n")
				r.host.EmitEvent("tool_call", map[string]any{"callId": e.ToolCallID, "toolName": e.ToolName, "source": SourceNative, "summary": e.ToolName, "input": e.Args, "command": stringField(e.Args, "command"), "filePath": stringField(e.Args, "path")})
			case "tool_execution_end":
				if r.spec.bridge != nil {
					continue
				}
				var result struct{ Content []struct{ Type, Text string } }
				_ = json.Unmarshal(e.Result, &result)
				var parts []string
				for _, block := range result.Content {
					if block.Type == "text" {
						parts = append(parts, block.Text)
					}
				}
				output := truncate(firstNonEmpty(strings.Join(parts, "\n"), string(e.Result)), 64*1024)
				r.mirror.Write(output + "\n")
				r.host.EmitEvent("tool_result", map[string]any{"callId": e.ToolCallID, "toolName": e.ToolName, "source": SourceNative, "ok": !e.IsError, "output": output, "durationMs": e.DurationMs})
			case "agent_end":
				ended = true
				if accepted && !modern {
					return out, ctx.Err()
				}
			case "agent_settled":
				if e.Aborted {
					out.StopReason = "cancelled"
				}
				return out, ctx.Err()
			}
		}
	}
}
func (r *piRuntime) Cancel() error {
	r.turnMu.Lock()
	defer r.turnMu.Unlock()
	if r.cancelTurn != nil {
		r.cancelTurn()
	}
	return nil
}
func (r *piRuntime) Alive() bool {
	select {
	case <-r.done:
		return false
	case <-r.stop:
		return false
	default:
		return true
	}
}
func (r *piRuntime) PTYSessionID() string     { return r.mirror.SessionID() }
func (r *piRuntime) MirrorSnapshot() []byte   { return r.mirror.Snapshot() }
func (r *piRuntime) roleChannel() *roleBridge { return r.spec.bridge }
func (r *piRuntime) Close() error {
	r.spec.bridge.close()
	r.closeOnce.Do(func() {
		close(r.stop)
		_ = r.stdin.Close()
		select {
		case <-r.done:
		case <-time.After(time.Second):
			_ = r.cmd.Process.Kill()
			<-r.done
		}
	})
	return nil
}

// An explicit negative response permits queue fallback. A lost response is
// ambiguous and must never cause a second dispatch.
func (r *piRuntime) steer(ctx context.Context, text string) (bool, error) {
	id := "steer_" + newID("request")
	ack := make(chan bool, 1)
	r.turnMu.Lock()
	if !r.streaming || r.cancelTurn == nil || r.steerID != "" {
		r.turnMu.Unlock()
		return false, nil
	}
	r.steerID, r.steerAck = id, ack
	r.turnMu.Unlock()
	defer func() { r.turnMu.Lock(); r.steerID = ""; r.steerAck = nil; r.turnMu.Unlock() }()
	if err := r.send(map[string]string{"type": "steer", "message": text, "id": id}); err != nil {
		return false, err
	}
	select {
	case ok := <-ack:
		return ok, nil
	case <-ctx.Done():
		return false, ctx.Err()
	case <-r.done:
	case <-time.After(3 * time.Second):
	}
	return false, fmt.Errorf("Pi steering acknowledgement unavailable; check the conversation before resending")
}
