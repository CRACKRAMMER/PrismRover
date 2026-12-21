package agent

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"github.com/prism-rover/prover/apps/daemon/internal/pty"
)

// Each Rover session owns a private Codex app-server. The terminal is a second
// client of the same thread. Never interpret terminal redraws as chat messages.
type codexServer struct {
	hadFolders            bool
	host                  runtimeHost
	cfg                   ProviderConfig
	spec                  runtimeSpec
	manager               *pty.Manager
	cmd                   *exec.Cmd
	dir, endpoint, thread string
	resumeID, rollout     string
	resumed               bool
	ws                    *websocket.Conn
	input                 io.WriteCloser
	output                *bufio.Scanner
	writeMu               sync.Mutex
	done                  chan struct{}
	closed                atomic.Bool
	prompt                sync.Mutex
	mu                    sync.Mutex
	session               *pty.Session
	turn                  string
	interrupted           bool
	seq                   atomic.Int64
}

type codexFrame struct {
	ID     json.RawMessage
	Method string
	Result json.RawMessage
	Error  *struct{ Message string }
	Params struct {
		ThreadID, TurnID, ItemID, Delta, Command, Reason string
		Tool, Namespace                                  string
		Arguments                                        json.RawMessage
		Turn                                             struct {
			ID, Status string
			Error      *struct{ Message string }
		}
		Item       codexItem
		Plan       []struct{ Step, Status string }
		TokenUsage struct {
			Last, Total        struct{ InputTokens, OutputTokens, TotalTokens int64 }
			ModelContextWindow int64
		}
	}
}
type codexItem struct {
	ID, Type, Phase, Text, Command, Tool, Server, Status, AggregatedOutput string
	Summary                                                                []string
	DurationMs                                                             int64
	CommandActions                                                         []struct{ Type, Name, Path, Query string }
	Changes                                                                []struct{ Path, Diff string }
}

func (r *codexServer) Start(ctx context.Context) (err error) {
	mcp, err := injectMCP(MCPInjectCodex, r.spec.MCPServers, r.spec.RuntimeDir, r.spec.Cwd)
	if err != nil {
		return err
	}
	r.dir, err = os.MkdirTemp("", "rover-codex-")
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			if errors.Is(ctx.Err(), context.DeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) {
				err = fmt.Errorf("Codex startup timed out before the message was submitted: %w", context.DeadlineExceeded)
			}
			_ = r.Close()
		}
	}()
	socket := filepath.Join(r.dir, "rpc.sock")
	r.endpoint = "unix://" + socket
	if r.spec.RoleID != "" {
		r.endpoint = "stdio://"
	}
	args := append([]string{"app-server", "--listen", r.endpoint}, mcp.Args...)
	r.cmd = exec.Command(r.cfg.Command, args...)
	r.cmd.Dir = r.spec.Cwd
	if r.spec.RoleID != "" {
		// A role has no raw TUI. Keep the CLI out of the project and use
		// private pipes on every OS, including Windows.
		r.cmd.Dir = r.dir
		r.input, err = r.cmd.StdinPipe()
		if err != nil {
			return err
		}
		output, e := r.cmd.StdoutPipe()
		if e != nil {
			return e
		}
		r.output = bufio.NewScanner(output)
		r.output.Buffer(nil, 32<<20)
	}
	r.cmd.Env = mergeEnv(os.Environ(), r.cfg.Env, r.spec.ExtraEnv, mcp.Env, map[string]string{"PRISM_ROVER_THREAD_ID": r.spec.ThreadID, "PRISM_ROVER_WORKTREE_ID": r.spec.WorktreeID})
	if err = r.cmd.Start(); err != nil {
		return err
	}
	r.done = make(chan struct{})
	go func() { _ = r.cmd.Wait(); close(r.done) }()
	// Cold starts include local socket setup, initialization and thread creation.
	// Bound the whole handshake below the client RPC deadline. Never replay a turn.
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	if r.output == nil {
		client := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		}}}
		for {
			r.ws, _, err = websocket.Dial(ctx, "ws://localhost/", &websocket.DialOptions{HTTPClient: client})
			if err == nil {
				break
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-r.done:
				return errors.New("Codex app-server exited during startup. Check the CLI version and configuration")
			case <-time.After(45 * time.Millisecond):
			}
		}
		r.ws.SetReadLimit(32 << 20)
	}
	init := map[string]any{"clientInfo": map[string]string{"name": "prismrover", "version": "0.2.0"}}
	h, ok := r.host.(*threadHost)
	dynamic := ok && (h.mgr.opts.Automation != nil || r.spec.RoleID != "")
	if dynamic {
		init["capabilities"] = map[string]bool{"experimentalApi": true}
	}
	if err = r.call(ctx, "initialize", init, nil); err != nil {
		return err
	}
	if err = r.write(ctx, map[string]any{"method": "initialized"}); err != nil {
		return err
	}
	params := map[string]any{"cwd": r.spec.Cwd, "sandbox": "workspace-write", "approvalPolicy": "untrusted"}
	switch NormalizePolicy(r.spec.Policy) {
	case PolicyAuto:
		params["approvalPolicy"] = "on-request"
	case PolicyTurbo:
		params["approvalPolicy"] = "never"
		params["sandbox"] = "danger-full-access"
	}
	if r.spec.Model != "" {
		params["model"] = r.spec.Model
	}
	var started struct {
		IsolatedDynamicTools bool
		Thread               struct {
			ID, Path  string
			Ephemeral bool
		}
	}
	if r.spec.RoleID != "" {
		st, e := newSandboxTools(r.spec.Cwd, r.host)
		if e != nil {
			return e
		}
		tools := roleDefinitions(st)
		if len(tools) == 0 {
			return errors.New("role has no available tools")
		}
		for _, t := range tools {
			t["type"] = "function"
		}
		params = map[string]any{"ephemeral": true, "isolatedDynamicTools": true, "environments": []string{}, "selectedCapabilityRoots": []string{}, "baseInstructions": "You are a business assistant. Use only the supplied tools to inspect or change real data. Do not invent tool results.", "developerInstructions": st.instructions(), "dynamicTools": tools}
		if r.spec.Model != "" {
			params["model"] = r.spec.Model
		}
	} else if r.resumeID != "" {
		params["threadId"] = r.resumeID
		err = r.call(ctx, "thread/resume", params, &started)
		if err == nil {
			if started.Thread.ID != r.resumeID {
				return errors.New("Codex returned a different thread")
			}
			r.thread, r.rollout, r.resumed = started.Thread.ID, started.Thread.Path, true
			return nil
		}
		// Only a missing local rollout allows a fresh conversation. Never guess
		// another session by cwd or retry a failed transport or permission check.
		if !strings.Contains(err.Error(), "no rollout found") && !strings.Contains(err.Error(), "thread not found") {
			return err
		}
		delete(params, "threadId")
	}
	if dynamic && r.spec.RoleID == "" {
		var tools []map[string]any
		for _, name := range []string{"browser_use", "computer_use"} {
			spec := automationSpec(name)
			tools = append(tools, map[string]any{"type": "function", "name": name, "description": spec.Description, "inputSchema": spec.Parameters})
		}
		params["dynamicTools"] = tools
	}
	if err = r.call(ctx, "thread/start", params, &started); err != nil {
		return err
	}
	if r.spec.RoleID != "" && (!started.IsolatedDynamicTools || !started.Thread.Ephemeral || started.Thread.Path != "") {
		return errors.New("Codex requires isolated dynamic tools support for this role")
	}
	if started.Thread.ID == "" {
		return errors.New("Codex returned no thread ID")
	}
	r.thread, r.rollout = started.Thread.ID, started.Thread.Path
	return nil
}

func (r *codexServer) openTerminal() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.session != nil {
		select {
		case <-r.session.Done():
		default:
			return nil
		}
	}
	if r.manager == nil || !r.Alive() {
		return ErrRuntimeUnavailable
	}
	// thread/start returns a future rollout path. The CLI cannot resume it
	// until Codex has persisted the first user turn.
	if info, err := os.Stat(r.rollout); err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
		return errors.New("Codex has no saved session yet. Send a message in Chat first.")
	}
	session, err := r.manager.Create(pty.CreateOptions{Internal: true, WorktreeID: r.spec.WorktreeID, Title: r.spec.Title, Shell: r.cfg.Command, Args: []string{"resume", "--remote", r.endpoint, "--no-alt-screen", r.thread}, Cwd: r.spec.Cwd, Env: map[string]string{"TERM": "xterm-256color"}, Cols: 120, Rows: 36})
	if err == nil {
		r.session = session
	}
	return err
}
func (r *codexServer) PTYSessionID() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.session != nil {
		return r.session.Metadata().ID
	}
	return ""
}
func (r *codexServer) Alive() bool {
	if r.closed.Load() || r.done == nil {
		return false
	}
	select {
	case <-r.done:
		return false
	default:
		return true
	}
}
func (r *codexServer) Close() error {
	if r.closed.Swap(true) {
		return nil
	}
	if id := r.PTYSessionID(); id != "" {
		_ = r.manager.Kill(id, "SIGTERM")
	}
	if r.input != nil {
		_ = r.input.Close()
	}
	if r.ws != nil {
		_ = r.ws.CloseNow()
	}
	if r.done != nil {
		_ = r.cmd.Process.Signal(os.Interrupt)
		select {
		case <-r.done:
		case <-time.After(time.Second):
			_ = r.cmd.Process.Kill()
			<-r.done
		}
	}
	if r.dir != "" {
		_ = os.RemoveAll(r.dir)
	}
	return nil
}
func (r *codexServer) write(ctx context.Context, data any) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if r.input == nil {
		return wsjson.Write(ctx, r.ws, data)
	}
	r.writeMu.Lock()
	defer r.writeMu.Unlock()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	// A cancelled pipe operation invalidates the transport, just like a cancelled websocket read.
	defer context.AfterFunc(ctx, func() { _ = r.cmd.Process.Kill() })()
	return json.NewEncoder(r.input).Encode(data)
}
func (r *codexServer) read(ctx context.Context, f *codexFrame) error {
	if r.output == nil {
		return wsjson.Read(ctx, r.ws, f)
	}
	defer context.AfterFunc(ctx, func() { _ = r.cmd.Process.Kill() })()
	if !r.output.Scan() {
		if err := r.output.Err(); err != nil {
			return err
		}
		return io.EOF
	}
	return json.Unmarshal(r.output.Bytes(), f)
}
func (r *codexServer) call(ctx context.Context, method string, params, out any) error {
	id := fmt.Sprint(r.seq.Add(1))
	if err := r.write(ctx, map[string]any{"method": method, "id": json.RawMessage(id), "params": params}); err != nil {
		return err
	}
	for {
		var f codexFrame
		if err := r.read(ctx, &f); err != nil {
			return err
		}
		if f.Method != "" {
			if len(f.ID) > 0 {
				if err := r.authorize(ctx, f); err != nil {
					return err
				}
			}
			continue
		}
		if string(f.ID) != id {
			continue
		}
		if f.Error != nil {
			return fmt.Errorf("Codex %s: %s", method, f.Error.Message)
		}
		if out != nil {
			return json.Unmarshal(f.Result, out)
		}
		return nil
	}
}
func (r *codexServer) authorize(ctx context.Context, f codexFrame) error {
	reply := map[string]any{"id": f.ID}
	switch f.Method {
	case "item/tool/call":
		r.mu.Lock()
		valid := r.turn != "" && r.turn == f.Params.TurnID && !r.interrupted && r.thread != "" && r.thread == f.Params.ThreadID
		r.mu.Unlock()
		result := apiToolOutcome{Output: "Automation unavailable for this turn"}
		var args map[string]any
		name := f.Params.Tool
		if r.spec.RoleID != "" {
			if valid && ctx.Err() == nil && f.Params.Namespace == "" {
				result = runRoleTool(ctx, r.host, r.spec.Cwd, name, f.Params.Arguments)
			}
		} else if valid && ctx.Err() == nil && f.Params.Namespace == "" && (name == "browser_use" || name == "computer_use") && len(f.Params.Arguments) <= 8192 && json.Unmarshal(f.Params.Arguments, &args) == nil {
			result = runAutomationTool(ctx, r.host, name, args)
		}
		reply["result"] = map[string]any{"success": result.OK, "contentItems": []map[string]string{{"type": "inputText", "text": result.Output}}}
	case "item/commandExecution/requestApproval", "item/fileChange/requestApproval":
		decision := "decline"
		r.mu.Lock()
		current := r.turn
		r.mu.Unlock()
		if r.spec.RoleID == "" && current != "" && current == f.Params.TurnID && f.Params.ThreadID == r.thread && r.thread != "" && ctx.Err() == nil {
			ask := PermissionAsk{ActionKind: ActionShell, Command: f.Params.Command, Description: f.Params.Reason, Source: SourceNative}
			if f.Method == "item/fileChange/requestApproval" {
				ask.ActionKind = ActionFileWrite
				ask.Title = "Codex requests permission to edit files"
			}
			if v, err := r.host.Authorize(ctx, ask); err == nil && v.Allowed() {
				decision = "accept"
			}
		}
		reply["result"] = map[string]string{"decision": decision}
	default:
		reply["error"] = map[string]any{"code": -32601, "message": "Unsupported Codex request"}
	}
	return r.write(context.Background(), reply)
}
func (r *codexServer) Cancel() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.turn == "" || r.interrupted {
		return nil
	}
	r.interrupted = true
	return r.write(context.Background(), map[string]any{"id": r.seq.Add(1), "method": "turn/interrupt", "params": map[string]string{"threadId": r.thread, "turnId": r.turn}})
}

func (r *codexServer) Prompt(ctx context.Context, in PromptInput) (res TurnResult, err error) {
	if !r.prompt.TryLock() {
		return res, ErrTurnInProgress
	}
	defer r.prompt.Unlock()
	if ctx.Err() != nil {
		return res, ctx.Err()
	}
	params := map[string]any{"threadId": r.thread, "input": []map[string]any{{"type": "text", "text": in.Text, "text_elements": []any{}}}}
	if NormalizePolicy(r.spec.Policy) != PolicyTurbo && r.spec.RoleID == "" && (len(in.Folders) > 0 || r.hadFolders) {
		params["sandboxPolicy"] = map[string]any{"type": "workspaceWrite", "writableRoots": append([]string{}, in.Folders...)}
	}
	if s := r.spec.ReasoningEffort; s != "" {
		params["effort"] = s
	}
	var start struct{ Turn struct{ ID string } }
	begin, finish := context.WithTimeout(context.Background(), 20*time.Second)
	err = r.call(begin, "turn/start", params, &start)
	if err == nil {
		r.hadFolders = len(in.Folders) > 0
	}
	finish()
	if err != nil || start.Turn.ID == "" {
		if err == nil {
			err = errors.New("Codex returned no turn ID")
		}
		_ = r.Close()
		return res, err
	}
	id := start.Turn.ID
	r.mu.Lock()
	r.turn = id
	r.interrupted = false
	r.mu.Unlock()
	readCtx, stop := context.WithCancel(context.Background())
	exited := make(chan struct{})
	go func() {
		defer close(exited)
		select {
		case <-ctx.Done():
			_ = r.Cancel()
			select {
			case <-time.After(6 * time.Second):
				stop()
			case <-readCtx.Done():
			}
		case <-readCtx.Done():
		}
	}()
	defer func() { stop(); <-exited; r.mu.Lock(); r.turn = ""; r.mu.Unlock() }()
	progress := codexProgress{role: r.spec.RoleID != "", host: r.host, turn: id, started: map[string]time.Time{}, streams: map[string]bool{}}
	defer progress.finish()
	for {
		var f codexFrame
		if err = r.read(readCtx, &f); err != nil {
			_ = r.Close()
			if ctx.Err() != nil {
				return res, ctx.Err()
			}
			return res, err
		}
		if f.Method == "" {
			continue
		}
		if len(f.ID) > 0 {
			if err = r.authorize(ctx, f); err != nil {
				_ = r.Close()
				return res, err
			}
			continue
		}
		p := f.Params
		if p.ThreadID != r.thread {
			continue
		}
		if f.Method == "turn/completed" && p.Turn.ID == id {
			if ctx.Err() != nil || p.Turn.Status == "interrupted" {
				return res, context.Canceled
			}
			if p.Turn.Error != nil {
				return res, errors.New(p.Turn.Error.Message)
			}
			if p.Turn.Status != "completed" {
				return res, errors.New("Codex turn " + p.Turn.Status)
			}
			return res, nil
		}
		if p.TurnID == id {
			progress.apply(f, &res)
		}
	}
}

// Only public summaries and commentary are shown. Raw reasoning, user input,
// terminal redraws and tool payloads never become the final answer.
type codexProgress struct {
	role    bool
	host    runtimeHost
	turn    string
	started map[string]time.Time
	streams map[string]bool
}

func (p *codexProgress) delta(id, text string, done bool) {
	p.host.EmitEvent("assistant_delta", map[string]any{"messageId": p.turn + "-" + id, "delta": text, "done": done})
}
func (p *codexProgress) finish() {
	for id := range p.streams {
		p.delta(id, "", true)
	}
}
func (p *codexProgress) apply(f codexFrame, res *TurnResult) {
	a := f.Params
	switch f.Method {
	case "turn/plan/updated":
		steps := make([]map[string]string, 0, len(a.Plan))
		for n, entry := range a.Plan {
			if strings.TrimSpace(entry.Step) == "" {
				continue
			}
			status := "pending"
			switch entry.Status {
			case "completed":
				status = "done"
			case "inProgress", "in_progress":
				status = "in_progress"
			}
			steps = append(steps, map[string]string{"id": fmt.Sprintf("step-%d", n+1), "title": entry.Step, "status": status})
		}
		if len(steps) > 0 {
			p.host.EmitEvent("plan", map[string]any{"title": "Plan", "steps": steps})
		}
	case "thread/tokenUsage/updated":
		u := a.TokenUsage
		res.ContextWindow = u.ModelContextWindow
		res.ContextTokens = u.Last.TotalTokens
		res.InputTokens = u.Last.InputTokens
		res.OutputTokens = u.Last.OutputTokens
	case "item/agentMessage/delta":
		if p.streams[a.ItemID] {
			p.delta(a.ItemID, a.Delta, false)
		}
	case "item/started", "item/completed":
		i := a.Item
		done := f.Method == "item/completed"
		start, seen := p.started[i.ID]
		if !seen {
			p.started[i.ID] = time.Now()
		}
		if i.Type == "agentMessage" {
			if !done {
				if i.Phase == "final_answer" {
					p.streams[i.ID] = true
				}
				return
			}
			if p.streams[i.ID] {
				p.delta(i.ID, "", true)
				delete(p.streams, i.ID)
			}
			if i.Phase == "final_answer" || i.Phase == "" {
				res.Text = i.Text
				return
			}

		}
		if i.Type == "reasoning" || i.Type == "agentMessage" || i.Type == "plan" {
			if !done {
				return
			}
			body := i.Text
			if i.Type == "reasoning" {
				body = strings.Join(i.Summary, "\n")
			}
			if strings.TrimSpace(body) == "" {
				return
			}
			ms := int64(0)
			if seen {
				ms = time.Since(start).Milliseconds()
			}
			p.host.EmitEvent("reasoning", map[string]any{"summary": truncate(strings.Split(body, "\n")[0], 140), "content": body, "durationMs": ms, "phase": i.Type})
			return
		}
		name, summary, source := "", "", SourceNative
		switch i.Type {
		case "commandExecution":
			name = "exec"
			summary = i.Command
			if len(i.CommandActions) == 1 {
				act := i.CommandActions[0]
				switch act.Type {
				case "read":
					name = "read"
					summary = act.Name
				case "listFiles":
					name = "list"
					summary = firstNonEmpty(act.Path, ".")
				case "search":
					name = "search"
					summary = act.Query
				}
			}
		case "fileChange":
			name = "patch"
			paths := []string{}
			for _, c := range i.Changes {
				paths = append(paths, filepath.Base(c.Path))
				if done && len(i.AggregatedOutput) < 8192 && c.Diff != "" {
					i.AggregatedOutput += filepath.Base(c.Path) + "\n" + truncate(c.Diff, 8192) + "\n"
				}
			}
			summary = strings.Join(paths, ", ")
		case "mcpToolCall":
			name = i.Tool
			source = SourceMCP
			summary = i.Server
		case "dynamicToolCall":
			if p.role {
				return
			}
			name = i.Tool
		case "webSearch", "imageView", "imageGeneration", "collabAgentToolCall":
			name = i.Type
		default:
			return
		}
		call := p.turn + "-" + i.ID
		if !seen {
			p.host.EmitEvent("tool_call", map[string]any{"callId": call, "toolName": name, "summary": truncate(summary, 250), "command": i.Command, "source": source})
		}
		if done {
			if seen && i.DurationMs == 0 {
				i.DurationMs = time.Since(start).Milliseconds()
			}
			p.host.EmitEvent("tool_result", map[string]any{"callId": call, "toolName": name, "source": source, "durationMs": i.DurationMs, "ok": i.Status == "completed" || i.Status == "", "output": truncate(i.AggregatedOutput, 8192)})
		}
	}
}
