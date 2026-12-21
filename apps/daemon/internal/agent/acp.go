package agent

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/agy"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/pty"
)

// ACPProtocolVersion is the Agent Client Protocol major version spoken by proverd.
const ACPProtocolVersion = 1

// rpcMessage is a generic inbound JSON-RPC 2.0 message (request, notification or response).
type rpcMessage struct {
	JSONRPC string             `json:"jsonrpc"`
	ID      json.RawMessage    `json:"id,omitempty"`
	Method  string             `json:"method,omitempty"`
	Params  json.RawMessage    `json:"params,omitempty"`
	Result  json.RawMessage    `json:"result,omitempty"`
	Error   *protocol.RPCError `json:"error,omitempty"`
}

type rpcOutRequest struct {
	JSONRPC string `json:"jsonrpc"`
	ID      int64  `json:"id"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

type rpcOutNotification struct {
	JSONRPC string `json:"jsonrpc"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

type rpcOutResult struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result"`
}

type rpcOutError struct {
	JSONRPC string             `json:"jsonrpc"`
	ID      json.RawMessage    `json:"id"`
	Error   *protocol.RPCError `json:"error"`
}

// ACP wire types (subset of https://agentclientprotocol.com).

type acpContentBlock struct {
	Type string `json:"type"`
	Text string `json:"text,omitempty"`
}

type acpToolContent struct {
	Type       string           `json:"type"` // content | diff | terminal
	Content    *acpContentBlock `json:"content,omitempty"`
	Path       string           `json:"path,omitempty"`
	OldText    *string          `json:"oldText,omitempty"`
	NewText    string           `json:"newText,omitempty"`
	TerminalID string           `json:"terminalId,omitempty"`
}

type acpLocation struct {
	Path string `json:"path"`
	Line *int   `json:"line,omitempty"`
}

type acpToolCall struct {
	ToolCallID string           `json:"toolCallId"`
	Title      string           `json:"title,omitempty"`
	Kind       string           `json:"kind,omitempty"`
	Status     string           `json:"status,omitempty"`
	RawInput   json.RawMessage  `json:"rawInput,omitempty"`
	RawOutput  json.RawMessage  `json:"rawOutput,omitempty"`
	Content    []acpToolContent `json:"content,omitempty"`
	Locations  []acpLocation    `json:"locations,omitempty"`
}

type acpPermissionOption struct {
	OptionID string `json:"optionId"`
	Name     string `json:"name"`
	Kind     string `json:"kind"` // allow_once | allow_always | reject_once | reject_always
}

type acpToolState struct {
	name     string
	source   string
	filePath string
	started  time.Time
	done     bool
}

type acpTurn struct {
	contextTokens, contextWindow int64
	ctx                          context.Context
	messageID                    string
	text                         strings.Builder
	thought                      strings.Builder
	thoughtStart                 time.Time
	tools                        map[string]*acpToolState
	approvedPaths                map[string]bool
}

// acpRuntime drives a native Agent Client Protocol agent over stdio.
type acpChoice struct {
	Value   string
	Options []struct{ Value string }
}

type acpRuntime struct {
	guard *agy.Guard
	sessionCommands
	host   runtimeHost
	cfg    ProviderConfig
	spec   runtimeSpec
	ptyMgr *pty.Manager
	mirror *terminalMirror

	cmd     *exec.Cmd
	stdin   io.WriteCloser
	writeMu sync.Mutex
	nextID  atomic.Int64

	mu            sync.Mutex
	pending       map[string]chan *rpcMessage
	sessionModels []string
	sessionID     string
	alive         bool
	closing       bool
	turn          *acpTurn

	ctx    context.Context
	cancel context.CancelFunc
	done   chan struct{}
}

func newACPRuntime(host runtimeHost, cfg ProviderConfig, spec runtimeSpec, ptyMgr *pty.Manager) *acpRuntime {
	ctx, cancel := context.WithCancel(context.Background())
	return &acpRuntime{
		host:    host,
		cfg:     cfg,
		spec:    spec,
		ptyMgr:  ptyMgr,
		pending: make(map[string]chan *rpcMessage),
		ctx:     ctx,
		cancel:  cancel,
		done:    make(chan struct{}),
	}
}

func (r *acpRuntime) Start(ctx context.Context) error {
	args := append([]string{}, r.cfg.Args...)
	if r.spec.Model != "" && r.cfg.ModelFlag != "" {
		args = append(args, r.cfg.ModelFlag, r.spec.Model)
	}
	cmd := exec.Command(r.cfg.Command, args...)
	cmd.Dir = r.spec.Cwd
	cmd.Env = mergeEnv(os.Environ(), r.cfg.Env, r.spec.ExtraEnv, map[string]string{
		"PRISM_ROVER_THREAD_ID":   r.spec.ThreadID,
		"PRISM_ROVER_WORKTREE_ID": r.spec.WorktreeID,
	})
	if r.guard != nil {
		cmd.Env = agy.Environment()
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return fmt.Errorf("acp stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return fmt.Errorf("acp stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return fmt.Errorf("acp stderr pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("%w: start ACP agent %q: %v", ErrRuntimeUnavailable, r.cfg.Command, err)
	}
	r.cmd = cmd
	r.stdin = stdin
	r.mirror = newTerminalMirror(r.ptyMgr, r.spec.WorktreeID, r.spec.Cwd, r.spec.Title+" · ACP")
	if r.guard != nil {
		r.mirror.Write("Antigravity ACP · read-only · raw transcript disabled\n")
		r.mirror.muted = true
	}
	r.mirror.Write(fmt.Sprintf("\x1b[1m%s\x1b[0m \x1b[2m(ACP · pid %d · %s)\x1b[0m\n", r.cfg.DisplayName, cmd.Process.Pid, r.spec.Cwd))

	r.mu.Lock()
	r.alive = true
	r.mu.Unlock()

	var stderrWG sync.WaitGroup
	stderrWG.Add(1)
	go func() {
		defer stderrWG.Done()
		if r.guard != nil {
			_, _ = io.Copy(io.Discard, stderr)
			return
		}
		sc := bufio.NewScanner(stderr)
		sc.Buffer(make([]byte, 64*1024), 1024*1024)
		for sc.Scan() {
			line := sc.Text()
			r.mirror.Write("\x1b[2;31m" + line + "\x1b[0m\n")
			r.host.Logf("acp[%s] stderr: %s", r.spec.ThreadID, line)
		}
	}()
	go func() {
		r.readLoop(stdout)
		stderrWG.Wait()
		waitErr := cmd.Wait()
		r.mu.Lock()
		r.alive = false
		closing := r.closing
		pending := r.pending
		r.pending = make(map[string]chan *rpcMessage)
		r.mu.Unlock()
		for _, ch := range pending {
			close(ch)
		}
		code := 0
		if cmd.ProcessState != nil {
			code = cmd.ProcessState.ExitCode()
		}
		if r.guard != nil {
			r.guard.Exit(code)
		}
		r.mirror.Write(fmt.Sprintf("\n\x1b[2m[ACP agent exited with code %d]\x1b[0m\n", code))
		if !closing {
			if waitErr != nil || code != 0 {
				r.host.EmitEvent("error", map[string]any{"code": "acp_exit", "message": fmt.Sprintf("ACP agent exited unexpectedly (code %d)", code), "recoverable": true})
				if !r.host.TurnActive() {
					r.host.SetStatus("error", "ACP agent exited")
				}
			} else {
				r.host.EmitEvent("system", map[string]any{"message": "ACP agent process exited"})
			}
		}
		close(r.done)
	}()

	hctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	initRes, err := r.call(hctx, "initialize", map[string]any{
		"protocolVersion": ACPProtocolVersion,
		"clientCapabilities": map[string]any{
			"fs":       map[string]any{"readTextFile": true, "writeTextFile": r.guard == nil},
			"terminal": false,
		},
		"clientInfo": map[string]any{"name": "proverd", "title": "PrismRover", "version": protocol.ProtocolVersion},
	})
	if err != nil {
		_ = r.Close()
		if r.guard != nil {
			return err
		}
		return fmt.Errorf("%w: ACP initialize: %v", ErrRuntimeUnavailable, err)
	}
	var initInfo struct {
		ProtocolVersion int `json:"protocolVersion"`
	}
	if json.Unmarshal(initRes, &initInfo) != nil || initInfo.ProtocolVersion != ACPProtocolVersion {
		_ = r.Close()
		return fmt.Errorf("%w: unsupported ACP protocol version %d", ErrRuntimeUnavailable, initInfo.ProtocolVersion)
	}

	newRes, err := r.call(hctx, "session/new", map[string]any{
		"cwd":        r.spec.Cwd,
		"mcpServers": acpMCPServers(r.spec.MCPServers),
	})
	if err != nil {
		_ = r.Close()
		if r.guard != nil {
			return err
		}
		return fmt.Errorf("%w: ACP session/new: %v", ErrRuntimeUnavailable, err)
	}
	var sess struct {
		Models        struct{ AvailableModels []struct{ ModelID string } }
		ConfigOptions []struct {
			ID, Category string
			Options      []acpChoice
		} `json:"configOptions"`
		SessionID string `json:"sessionId"`
	}
	if err := json.Unmarshal(newRes, &sess); err != nil || sess.SessionID == "" {
		_ = r.Close()
		return fmt.Errorf("%w: ACP session/new returned no sessionId", ErrRuntimeUnavailable)
	}
	r.mu.Lock()
	r.sessionID = sess.SessionID
	for _, opt := range sess.ConfigOptions {
		if opt.Category == "model" {
			for _, choice := range opt.Options {
				r.sessionModels = append(r.sessionModels, choice.Value)
				for _, sub := range choice.Options {
					r.sessionModels = append(r.sessionModels, sub.Value)
				}
			}
		}
	}
	for _, model := range sess.Models.AvailableModels {
		r.sessionModels = append(r.sessionModels, model.ModelID)
	}
	r.mu.Unlock()

	if r.spec.Model != "" && r.cfg.ModelFlag == "" {
		mctx, mcancel := context.WithTimeout(ctx, 5*time.Second)
		method := "session/set_model"
		params := map[string]any{"sessionId": sess.SessionID, "modelId": r.spec.Model}
		for _, option := range sess.ConfigOptions {
			if option.Category == "model" && option.ID != "" {
				method = "session/set_config_option"
				params = map[string]any{"sessionId": sess.SessionID, "configId": option.ID, "value": r.spec.Model}
				break
			}
		}
		_, err := r.call(mctx, method, params)
		mcancel()
		if err != nil {
			_ = r.Close()
			return fmt.Errorf("%w: cannot select model %q: %v", ErrRuntimeUnavailable, r.spec.Model, err)
		}
	}
	r.mirror.Write(fmt.Sprintf("\x1b[2m[ACP v%d session %s ready]\x1b[0m\n", initInfo.ProtocolVersion, sess.SessionID))
	return nil
}

func mergeEnv(base []string, layers ...map[string]string) []string {
	out := append([]string{}, base...)
	for _, layer := range layers {
		for k, v := range layer {
			out = append(out, k+"="+v)
		}
	}
	return out
}

func (r *acpRuntime) send(v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	r.writeMu.Lock()
	defer r.writeMu.Unlock()
	if r.stdin == nil {
		return ErrRuntimeExited
	}
	_, err = r.stdin.Write(raw)
	return err
}

func (r *acpRuntime) call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	id := r.nextID.Add(1)
	key := strconv.FormatInt(id, 10)
	ch := make(chan *rpcMessage, 1)
	r.mu.Lock()
	if !r.alive {
		r.mu.Unlock()
		return nil, ErrRuntimeExited
	}
	r.pending[key] = ch
	r.mu.Unlock()

	r.mirrorJSON(">>>", method, params)
	if err := r.send(rpcOutRequest{JSONRPC: protocol.JSONRPCVersion, ID: id, Method: method, Params: params}); err != nil {
		r.mu.Lock()
		delete(r.pending, key)
		r.mu.Unlock()
		return nil, fmt.Errorf("send %s: %w", method, err)
	}
	select {
	case resp, ok := <-ch:
		if !ok || resp == nil {
			return nil, ErrRuntimeExited
		}
		if resp.Error != nil {
			return nil, resp.Error
		}
		return resp.Result, nil
	case <-ctx.Done():
		r.mu.Lock()
		delete(r.pending, key)
		r.mu.Unlock()
		return nil, ctx.Err()
	}
}

func (r *acpRuntime) notify(method string, params any) error {
	r.mirrorJSON(">>>", method, params)
	return r.send(rpcOutNotification{JSONRPC: protocol.JSONRPCVersion, Method: method, Params: params})
}

func (r *acpRuntime) respond(id json.RawMessage, result any) {
	if err := r.send(rpcOutResult{JSONRPC: protocol.JSONRPCVersion, ID: id, Result: result}); err != nil {
		r.host.Logf("acp[%s] respond: %v", r.spec.ThreadID, err)
	}
}

func (r *acpRuntime) respondError(id json.RawMessage, code int, msg string) {
	r.mirror.Write("\x1b[2;31m<<< error " + msg + "\x1b[0m\n")
	if err := r.send(rpcOutError{JSONRPC: protocol.JSONRPCVersion, ID: id, Error: protocol.NewRPCError(code, msg)}); err != nil {
		r.host.Logf("acp[%s] respond error: %v", r.spec.ThreadID, err)
	}
}

func (r *acpRuntime) mirrorJSON(dir, method string, params any) {
	raw, _ := json.Marshal(params)
	r.mirror.Write(fmt.Sprintf("\x1b[2m%s %s %s\x1b[0m\n", dir, method, truncate(string(raw), 240)))
}

func (r *acpRuntime) readLoop(stdout io.Reader) {
	br := bufio.NewReaderSize(stdout, 256*1024)
	for {
		line, err := br.ReadBytes('\n')
		if len(strings.TrimSpace(string(line))) > 0 {
			r.dispatch(line)
		}
		if err != nil {
			return
		}
	}
}

func (r *acpRuntime) dispatch(line []byte) {
	var msg rpcMessage
	if err := json.Unmarshal(line, &msg); err != nil {
		// Non-JSON stdout noise: show it in the mirror only.
		r.mirror.Write("\x1b[2m" + strings.TrimRight(string(line), "\r\n") + "\x1b[0m\n")
		return
	}
	hasID := len(msg.ID) > 0 && string(msg.ID) != "null"
	switch {
	case msg.Method != "" && hasID:
		go r.handleRequest(&msg)
	case msg.Method != "":
		r.handleNotification(&msg)
	case hasID:
		key := strings.Trim(strings.TrimSpace(string(msg.ID)), `"`)
		r.mu.Lock()
		ch, ok := r.pending[key]
		delete(r.pending, key)
		r.mu.Unlock()
		if msg.Error != nil {
			r.mirror.Write(fmt.Sprintf("\x1b[2;31m<<< #%s error %d %s\x1b[0m\n", key, msg.Error.Code, msg.Error.Message))
		} else {
			r.mirror.Write(fmt.Sprintf("\x1b[2m<<< #%s %s\x1b[0m\n", key, truncate(string(msg.Result), 240)))
		}
		if ok {
			ch <- &msg
		}
	}
}

func (r *acpRuntime) currentTurn() *acpTurn {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.turn
}

func (r *acpRuntime) handleNotification(msg *rpcMessage) {
	if msg.Method != "session/update" {
		r.mirrorJSON("<<<", msg.Method, msg.Params)
		return
	}
	var p struct {
		SessionID string          `json:"sessionId"`
		Update    json.RawMessage `json:"update"`
	}
	if err := json.Unmarshal(msg.Params, &p); err != nil {
		return
	}
	var head struct {
		SessionUpdate string `json:"sessionUpdate"`
	}
	_ = json.Unmarshal(p.Update, &head)
	turn := r.currentTurn()

	switch head.SessionUpdate {
	case "available_commands_update":
		var u struct{ AvailableCommands []runtimeCommand }
		if json.Unmarshal(p.Update, &u) == nil {
			r.updateCommands(u.AvailableCommands, r.spec)
		}
	case "agent_message_chunk":
		var u struct {
			Content acpContentBlock `json:"content"`
		}
		_ = json.Unmarshal(p.Update, &u)
		if u.Content.Text == "" {
			return
		}
		r.mirror.Write(u.Content.Text)
		if turn == nil {
			return
		}
		r.flushReasoning(turn)
		r.mu.Lock()
		if turn.messageID == "" {
			turn.messageID = newID("msg")
		}
		turn.text.WriteString(u.Content.Text)
		mid := turn.messageID
		r.mu.Unlock()
		r.host.EmitEvent("assistant_delta", map[string]any{"messageId": mid, "delta": u.Content.Text})
	case "agent_thought_chunk":
		var u struct {
			Content acpContentBlock `json:"content"`
		}
		_ = json.Unmarshal(p.Update, &u)
		r.mirror.Write("\x1b[2;3m" + u.Content.Text + "\x1b[0m")
		if turn == nil {
			return
		}
		r.mu.Lock()
		if turn.thought.Len() == 0 {
			turn.thoughtStart = time.Now()
		}
		turn.thought.WriteString(u.Content.Text)
		r.mu.Unlock()
	case "usage_update":
		var u struct {
			Used *int64
			Size int64
		}
		if turn != nil && json.Unmarshal(p.Update, &u) == nil && u.Used != nil && *u.Used >= 0 && u.Size > 0 {
			r.mu.Lock()
			turn.contextTokens, turn.contextWindow = *u.Used, u.Size
			r.mu.Unlock()
		}
	case "plan":
		var u struct {
			Entries []struct {
				Content  string `json:"content"`
				Priority string `json:"priority"`
				Status   string `json:"status"`
			} `json:"entries"`
		}
		_ = json.Unmarshal(p.Update, &u)
		steps := make([]protocol.PlanStep, 0, len(u.Entries))
		var sb strings.Builder
		sb.WriteString("\n\x1b[1mPlan\x1b[0m\n")
		for i, e := range u.Entries {
			status := "pending"
			mark := "☐"
			switch e.Status {
			case "in_progress":
				status, mark = "in_progress", "◐"
			case "completed":
				status, mark = "done", "☑"
			}
			steps = append(steps, protocol.PlanStep{ID: fmt.Sprintf("step-%d", i+1), Title: e.Content, Status: status})
			sb.WriteString("  " + mark + " " + e.Content + "\n")
		}
		r.mirror.Write(sb.String())
		if turn == nil {
			return
		}
		r.flushReasoning(turn)
		r.host.EmitEvent("plan", map[string]any{"title": "Plan", "steps": steps})
	case "tool_call":
		var tc acpToolCall
		_ = json.Unmarshal(p.Update, &tc)
		r.onToolCall(turn, tc, true)
	case "tool_call_update":
		var tc acpToolCall
		_ = json.Unmarshal(p.Update, &tc)
		r.onToolCall(turn, tc, false)
	default:
		r.mirror.Write(fmt.Sprintf("\x1b[2m<<< session/update %s\x1b[0m\n", head.SessionUpdate))
	}
}

func (r *acpRuntime) flushReasoning(turn *acpTurn) {
	r.mu.Lock()
	content := turn.thought.String()
	start := turn.thoughtStart
	turn.thought.Reset()
	r.mu.Unlock()
	if strings.TrimSpace(content) == "" {
		return
	}
	summary := strings.TrimSpace(strings.SplitN(strings.TrimSpace(content), "\n", 2)[0])
	r.host.EmitEvent("reasoning", map[string]any{
		"summary":    truncate(summary, 160),
		"content":    content,
		"durationMs": time.Since(start).Milliseconds(),
	})
}

func acpToolSource(tc acpToolCall) string {
	if strings.HasPrefix(tc.Title, "mcp__") || strings.HasPrefix(strings.ToLower(tc.Title), "mcp:") {
		return SourceMCP
	}
	var in map[string]any
	if json.Unmarshal(tc.RawInput, &in) == nil {
		if _, ok := in["server"]; ok {
			if _, ok := in["tool"]; ok {
				return SourceMCP
			}
		}
	}
	return SourceACP
}

func rawInputMap(raw json.RawMessage) map[string]any {
	var m map[string]any
	if len(raw) > 0 && json.Unmarshal(raw, &m) == nil {
		return m
	}
	return nil
}

func stringField(m map[string]any, keys ...string) string {
	for _, k := range keys {
		switch v := m[k].(type) {
		case string:
			if v != "" {
				return v
			}
		case []any:
			parts := make([]string, 0, len(v))
			for _, p := range v {
				if s, ok := p.(string); ok {
					parts = append(parts, s)
				}
			}
			if len(parts) > 0 {
				return strings.Join(parts, " ")
			}
		}
	}
	return ""
}

func toolContentText(items []acpToolContent) string {
	var sb strings.Builder
	for _, c := range items {
		switch c.Type {
		case "content":
			if c.Content != nil && c.Content.Text != "" {
				sb.WriteString(c.Content.Text)
				sb.WriteString("\n")
			}
		case "diff":
			sb.WriteString(simpleDiff(c.Path, derefString(c.OldText), c.NewText))
		}
	}
	return strings.TrimRight(sb.String(), "\n")
}

func toolDiffPreview(items []acpToolContent) string {
	var sb strings.Builder
	for _, c := range items {
		if c.Type == "diff" {
			sb.WriteString(simpleDiff(c.Path, derefString(c.OldText), c.NewText))
		}
	}
	return sb.String()
}

func derefString(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// simpleDiff renders a compact unified-style preview of old -> new.
func simpleDiff(path, oldText, newText string) string {
	var sb strings.Builder
	if oldText == "" {
		sb.WriteString("--- /dev/null\n")
	} else {
		sb.WriteString("--- a/" + path + "\n")
	}
	sb.WriteString("+++ b/" + path + "\n")
	oldLines := splitLines(oldText)
	newLines := splitLines(newText)
	// Trim common prefix/suffix for a focused preview.
	pre := 0
	for pre < len(oldLines) && pre < len(newLines) && oldLines[pre] == newLines[pre] {
		pre++
	}
	suf := 0
	for suf < len(oldLines)-pre && suf < len(newLines)-pre && oldLines[len(oldLines)-1-suf] == newLines[len(newLines)-1-suf] {
		suf++
	}
	fmt.Fprintf(&sb, "@@ -%d,%d +%d,%d @@\n", pre+1, len(oldLines)-pre-suf, pre+1, len(newLines)-pre-suf)
	for _, l := range oldLines[pre : len(oldLines)-suf] {
		sb.WriteString("-" + l + "\n")
	}
	for _, l := range newLines[pre : len(newLines)-suf] {
		sb.WriteString("+" + l + "\n")
	}
	return sb.String()
}

func splitLines(s string) []string {
	if s == "" {
		return nil
	}
	return strings.Split(strings.TrimSuffix(s, "\n"), "\n")
}

func (r *acpRuntime) onToolCall(turn *acpTurn, tc acpToolCall, initial bool) {
	if r.spec.bridge != nil && acpToolSource(tc) == SourceMCP {
		return
	}
	if turn == nil {
		r.mirror.Write(fmt.Sprintf("\x1b[33m⏺ %s\x1b[0m %s\n", tc.Title, tc.Status))
		return
	}
	r.flushReasoning(turn)
	in := rawInputMap(tc.RawInput)

	r.mu.Lock()
	st, known := turn.tools[tc.ToolCallID]
	if !known {
		st = &acpToolState{name: tc.Title, source: acpToolSource(tc), started: time.Now()}
		if st.name == "" {
			st.name = tc.Kind
		}
		turn.tools[tc.ToolCallID] = st
	}
	if tc.Title != "" && initial {
		st.name = tc.Title
	}
	if len(tc.Locations) > 0 && tc.Locations[0].Path != "" {
		st.filePath = tc.Locations[0].Path
	} else if fp := stringField(in, "file_path", "filePath", "path"); fp != "" && st.filePath == "" {
		st.filePath = fp
	}
	name, source, filePath := st.name, st.source, st.filePath
	alreadyDone := st.done
	r.mu.Unlock()

	if initial || !known {
		payload := map[string]any{
			"callId":   tc.ToolCallID,
			"toolName": name,
			"source":   source,
			"summary":  firstNonEmpty(tc.Title, name, tc.Kind),
		}
		if in != nil {
			payload["input"] = in
		}
		if filePath != "" {
			payload["filePath"] = filePath
		}
		if len(tc.Locations) > 0 && tc.Locations[0].Line != nil {
			payload["line"] = *tc.Locations[0].Line
		}
		if cmd := stringField(in, "command", "cmd"); cmd != "" {
			payload["command"] = cmd
		}
		r.mirror.Write(fmt.Sprintf("\n\x1b[33m⏺ %s\x1b[0m\n", firstNonEmpty(tc.Title, name)))
		r.host.EmitEvent("tool_call", payload)
	}

	if (tc.Status == "completed" || tc.Status == "failed") && !alreadyDone {
		r.mu.Lock()
		st.done = true
		dur := time.Since(st.started).Milliseconds()
		r.mu.Unlock()
		output := toolContentText(tc.Content)
		if output == "" && len(tc.RawOutput) > 0 {
			var s string
			if json.Unmarshal(tc.RawOutput, &s) == nil {
				output = s
			} else {
				output = string(tc.RawOutput)
			}
		}
		ok := tc.Status == "completed"
		mark := "\x1b[32m⎿ ok\x1b[0m"
		if !ok {
			mark = "\x1b[31m⎿ failed\x1b[0m"
		}
		r.mirror.Write("  " + mark + " " + indentLines(truncate(output, 2000), "    ") + "\n")
		payload := map[string]any{
			"callId":     tc.ToolCallID,
			"toolName":   name,
			"source":     source,
			"ok":         ok,
			"output":     truncate(output, 64*1024),
			"durationMs": dur,
		}
		if filePath != "" {
			payload["filePath"] = filePath
		}
		r.host.EmitEvent("tool_result", payload)
	}
}

func indentLines(s, prefix string) string {
	return strings.ReplaceAll(s, "\n", "\n"+prefix)
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func (r *acpRuntime) turnContext() (context.Context, *acpTurn) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.turn != nil {
		return r.turn.ctx, r.turn
	}
	return r.ctx, nil
}

func (r *acpRuntime) handleRequest(msg *rpcMessage) {
	r.mirrorJSON("<<<", msg.Method, msg.Params)
	switch msg.Method {
	case "session/request_permission":
		if r.guard != nil {
			r.respond(msg.ID, map[string]any{"outcome": map[string]any{"outcome": "cancelled"}})
			return
		}
		r.handlePermission(msg)
	case "fs/read_text_file":
		r.handleReadFile(msg)
	case "fs/write_text_file":
		if r.guard != nil {
			r.respondError(msg.ID, protocol.ErrCodePermissionDenied, "agy is read-only")
			return
		}
		r.handleWriteFile(msg)
	default:
		r.respondError(msg.ID, protocol.ErrCodeMethodNotFound, "method not supported by proverd: "+msg.Method)
	}
}

// askFromACPToolCall maps an ACP tool call onto a permission ask.
func askFromACPToolCall(tc acpToolCall) PermissionAsk {
	in := rawInputMap(tc.RawInput)
	ask := PermissionAsk{
		Title:       tc.Title,
		ToolName:    tc.Title,
		Source:      acpToolSource(tc),
		Command:     stringField(in, "command", "cmd"),
		DiffPreview: toolDiffPreview(tc.Content),
	}
	if len(tc.Locations) > 0 {
		ask.FilePath = tc.Locations[0].Path
	}
	if ask.FilePath == "" {
		ask.FilePath = stringField(in, "file_path", "filePath", "path", "notebook_path")
	}
	switch tc.Kind {
	case "edit", "move":
		ask.ActionKind = ActionFileWrite
	case "delete":
		ask.ActionKind = ActionFileDelete
	case "execute":
		ask.ActionKind = classifyCommand(ask.Command)
	default:
		ask.ActionKind = ActionOther
	}
	if ask.Source == SourceMCP {
		ask.ActionKind = ActionMCPTool
	}
	// Shell actions are keyed by command (allow_always "same kind"), not by title.
	if ask.ActionKind == ActionShell || ask.ActionKind == ActionGitPush || ask.ActionKind == ActionFileWrite || ask.ActionKind == ActionFileDelete {
		ask.ToolName = ""
	}
	if tc.Kind != "" {
		ask.Description = "ACP tool kind: " + tc.Kind
	}
	return ask
}

func pickOption(opts []acpPermissionOption, decision string) string {
	var prefs []string
	switch decision {
	case DecisionAllowAlways:
		prefs = []string{"allow_always", "allow_once"}
	case DecisionAllowOnce:
		prefs = []string{"allow_once", "allow_always"}
	default:
		prefs = []string{"reject_once", "reject_always"}
	}
	for _, kind := range prefs {
		for _, o := range opts {
			if o.Kind == kind {
				return o.OptionID
			}
		}
	}
	return ""
}

func (r *acpRuntime) handlePermission(msg *rpcMessage) {
	var p struct {
		SessionID string                `json:"sessionId"`
		ToolCall  acpToolCall           `json:"toolCall"`
		Options   []acpPermissionOption `json:"options"`
	}
	if err := json.Unmarshal(msg.Params, &p); err != nil {
		r.respondError(msg.ID, protocol.ErrCodeInvalidParams, "invalid session/request_permission params")
		return
	}
	ctx, turn := r.turnContext()
	ask := askFromACPToolCall(p.ToolCall)
	if turn != nil && ask.Title == "" {
		r.mu.Lock()
		if st, ok := turn.tools[p.ToolCall.ToolCallID]; ok {
			ask.Title = st.name
		}
		r.mu.Unlock()
	}
	r.mirror.Write("\x1b[43;30m PERMISSION \x1b[0m " + firstNonEmpty(ask.Title, ask.Command, ask.FilePath) + "\n")
	verdict, err := r.host.Authorize(ctx, ask)
	if err != nil {
		r.mirror.Write("\x1b[2m→ cancelled (" + err.Error() + ")\x1b[0m\n")
		r.respond(msg.ID, map[string]any{"outcome": map[string]any{"outcome": "cancelled"}})
		return
	}
	r.mirror.Write("\x1b[2m→ " + verdict.Decision + "\x1b[0m\n")
	optionID := pickOption(p.Options, verdict.Decision)
	if optionID == "" {
		if len(p.Options) == 0 {
			optionID = verdict.Decision
		} else {
			r.respond(msg.ID, map[string]any{"outcome": map[string]any{"outcome": "cancelled"}})
			return
		}
	}
	if verdict.Allowed() && ask.FilePath != "" && turn != nil {
		r.mu.Lock()
		turn.approvedPaths[r.absPath(ask.FilePath)] = true
		r.mu.Unlock()
	}
	r.respond(msg.ID, map[string]any{"outcome": map[string]any{"outcome": "selected", "optionId": optionID}})
}

func (r *acpRuntime) absPath(p string) string {
	if !filepath.IsAbs(p) {
		p = filepath.Join(r.spec.Cwd, p)
	}
	return filepath.Clean(p)
}

// containedPath resolves p and verifies it stays within the worktree root.
func (r *acpRuntime) containedPath(p string) (string, error) {
	if p == "" {
		return "", errors.New("path is required")
	}
	abs := r.absPath(p)
	root := filepath.Clean(r.spec.Cwd)
	if rootReal, err := filepath.EvalSymlinks(root); err == nil {
		root = rootReal
	}
	check := abs
	// Resolve symlinks on the deepest existing ancestor.
	dir := abs
	var suffix []string
	for {
		if real, err := filepath.EvalSymlinks(dir); err == nil {
			check = filepath.Join(append([]string{real}, suffix...)...)
			break
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		suffix = append([]string{filepath.Base(dir)}, suffix...)
		dir = parent
	}
	rel, err := filepath.Rel(root, check)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", fmt.Errorf("path %q is outside the worktree", p)
	}
	return abs, nil
}

func (r *acpRuntime) handleReadFile(msg *rpcMessage) {
	var p struct {
		SessionID string `json:"sessionId"`
		Path      string `json:"path"`
		Line      *int   `json:"line"`
		Limit     *int   `json:"limit"`
	}
	if err := json.Unmarshal(msg.Params, &p); err != nil {
		r.respondError(msg.ID, protocol.ErrCodeInvalidParams, "invalid fs/read_text_file params")
		return
	}
	path, err := r.containedPath(p.Path)
	if err != nil {
		r.respondError(msg.ID, protocol.ErrCodePermissionDenied, err.Error())
		return
	}
	var raw []byte
	if r.guard != nil {
		rel, e := filepath.Rel(r.spec.Cwd, path)
		if e != nil || !filepath.IsLocal(rel) {
			r.respondError(msg.ID, protocol.ErrCodePermissionDenied, "outside worktree")
			return
		}
		root, e := os.OpenRoot(r.spec.Cwd)
		if e != nil {
			r.respondError(msg.ID, protocol.ErrCodeFilesystemError, "worktree unavailable")
			return
		}
		defer root.Close()
		raw, err = root.ReadFile(rel)
	} else {
		raw, err = os.ReadFile(path)
	}
	if err != nil {
		r.respondError(msg.ID, protocol.ErrCodeFilesystemError, err.Error())
		return
	}
	content := string(raw)
	if p.Line != nil || p.Limit != nil {
		lines := strings.SplitAfter(content, "\n")
		start := 0
		if p.Line != nil && *p.Line > 1 {
			start = *p.Line - 1
		}
		if start > len(lines) {
			start = len(lines)
		}
		end := len(lines)
		if p.Limit != nil && *p.Limit >= 0 && start+*p.Limit < end {
			end = start + *p.Limit
		}
		content = strings.Join(lines[start:end], "")
	}
	r.respond(msg.ID, map[string]any{"content": content})
}

func (r *acpRuntime) handleWriteFile(msg *rpcMessage) {
	var p struct {
		SessionID string `json:"sessionId"`
		Path      string `json:"path"`
		Content   string `json:"content"`
	}
	if err := json.Unmarshal(msg.Params, &p); err != nil {
		r.respondError(msg.ID, protocol.ErrCodeInvalidParams, "invalid fs/write_text_file params")
		return
	}
	path, err := r.containedPath(p.Path)
	if err != nil {
		r.respondError(msg.ID, protocol.ErrCodePermissionDenied, err.Error())
		return
	}
	ctx, turn := r.turnContext()
	approved := false
	if turn != nil {
		r.mu.Lock()
		approved = turn.approvedPaths[path]
		r.mu.Unlock()
	}
	if !approved {
		old, _ := os.ReadFile(path)
		rel, _ := filepath.Rel(r.spec.Cwd, path)
		verdict, err := r.host.Authorize(ctx, PermissionAsk{
			ActionKind:  ActionFileWrite,
			Title:       "Write file " + rel,
			FilePath:    rel,
			DiffPreview: simpleDiff(rel, string(old), p.Content),
			Source:      SourceACP,
		})
		if err != nil || !verdict.Allowed() {
			reason := verdict.Reason
			if err != nil {
				reason = err.Error()
			}
			r.respondError(msg.ID, protocol.ErrCodePermissionDenied, "write denied: "+reason)
			return
		}
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		r.respondError(msg.ID, protocol.ErrCodeFilesystemError, err.Error())
		return
	}
	if err := os.WriteFile(path, []byte(p.Content), 0o644); err != nil {
		r.respondError(msg.ID, protocol.ErrCodeFilesystemError, err.Error())
		return
	}
	r.mirror.Write(fmt.Sprintf("\x1b[2m[wrote %d bytes to %s]\x1b[0m\n", len(p.Content), path))
	r.respond(msg.ID, nil)
}

func (r *acpRuntime) Prompt(ctx context.Context, in PromptInput) (TurnResult, error) {
	if r.guard != nil {
		// A blocked pipe must not outlive the host deadline.
		stop := context.AfterFunc(ctx, func() { _ = r.cmd.Process.Kill() })
		defer stop()
	}
	r.mu.Lock()
	if !r.alive {
		r.mu.Unlock()
		return TurnResult{}, ErrRuntimeExited
	}
	turn := &acpTurn{ctx: ctx, tools: map[string]*acpToolState{}, approvedPaths: map[string]bool{}}
	r.turn = turn
	sid := r.sessionID
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		if r.turn == turn {
			r.turn = nil
		}
		r.mu.Unlock()
	}()

	r.mirror.Write(fmt.Sprintf("\n\x1b[1;36m❯ [turn %d]\x1b[0m %s\n", in.Turn, truncate(in.Text, 2000)))
	res, err := r.call(ctx, "session/prompt", map[string]any{
		"sessionId": sid,
		"prompt":    []acpContentBlock{{Type: "text", Text: in.Text}},
	})
	r.flushReasoning(turn)
	r.mu.Lock()
	result := TurnResult{Text: turn.text.String(), ContextTokens: turn.contextTokens, ContextWindow: turn.contextWindow}
	mid := turn.messageID
	r.mu.Unlock()
	if mid != "" {
		r.host.EmitEvent("assistant_delta", map[string]any{"messageId": mid, "delta": "", "done": true})
	}
	if err != nil {
		if ctx.Err() != nil {
			_ = r.notify("session/cancel", map[string]any{"sessionId": sid})
			result.StopReason = "cancelled"
			return result, ctx.Err()
		}
		return result, err
	}
	var pr struct {
		StopReason string `json:"stopReason"`
		Usage      *struct {
			InputTokens  int64 `json:"inputTokens"`
			OutputTokens int64 `json:"outputTokens"`
		} `json:"usage"`
		Meta *struct {
			Usage *struct {
				InputTokens  int64 `json:"inputTokens"`
				OutputTokens int64 `json:"outputTokens"`
			} `json:"usage"`
		} `json:"_meta"`
	}
	_ = json.Unmarshal(res, &pr)
	result.StopReason = pr.StopReason
	if pr.Usage != nil {
		result.InputTokens, result.OutputTokens = pr.Usage.InputTokens, pr.Usage.OutputTokens
	} else if pr.Meta != nil && pr.Meta.Usage != nil {
		result.InputTokens, result.OutputTokens = pr.Meta.Usage.InputTokens, pr.Meta.Usage.OutputTokens
	}
	switch pr.StopReason {
	case "refusal":
		result.Failed, result.FailReason = true, "agent refused the request"
	case "max_tokens", "max_turn_requests":
		result.Failed, result.FailReason = true, "agent stopped: "+pr.StopReason
	}
	r.mirror.Write(fmt.Sprintf("\n\x1b[2m[turn %d finished: %s]\x1b[0m\n", in.Turn, firstNonEmpty(pr.StopReason, "end_turn")))
	return result, nil
}

func (r *acpRuntime) Cancel() error {
	r.mu.Lock()
	sid := r.sessionID
	alive := r.alive
	r.mu.Unlock()
	if !alive || sid == "" {
		return nil
	}
	return r.notify("session/cancel", map[string]any{"sessionId": sid})
}

func (r *acpRuntime) PTYSessionID() string {
	if r.mirror == nil {
		return ""
	}
	return r.mirror.SessionID()
}

// MirrorSnapshot returns the in-memory protocol transcript.
func (r *acpRuntime) MirrorSnapshot() []byte {
	if r.mirror == nil {
		return nil
	}
	return r.mirror.Snapshot()
}

func (r *acpRuntime) Alive() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.alive
}

func (r *acpRuntime) roleChannel() *roleBridge { return r.spec.bridge }
func (r *acpRuntime) Close() error {
	r.spec.bridge.close()
	r.mu.Lock()
	if r.closing {
		r.mu.Unlock()
		return nil
	}
	r.closing = true
	r.mu.Unlock()
	r.cancel()

	if r.cmd != nil && r.cmd.Process != nil {
		r.writeMu.Lock()
		if r.stdin != nil {
			_ = r.stdin.Close()
		}
		r.writeMu.Unlock()
		select {
		case <-r.done:
		case <-time.After(2 * time.Second):
			_ = r.cmd.Process.Kill()
			select {
			case <-r.done:
			case <-time.After(3 * time.Second):
			}
		}
	}
	if r.mirror != nil {
		r.mirror.Close()
	}
	return nil
}
