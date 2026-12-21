package agent

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"github.com/prism-rover/prover/apps/daemon/internal/platform"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"io"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/pty"
)

const (
	maxAPIToolSteps     = 20
	defaultAPIMaxTokens = 4096
)

const apiSystemPrompt = `You are PrismRover's built-in coding agent operating inside an isolated Git worktree.
Use the sandboxed tools (read_file, edit_file, list_dir, grep_search, run_shell) to inspect code, make precise edits, and verify changes.
Use relative paths in the worktree. For explicitly attached directories in the current turn, use absolute paths with read_file, edit_file, list_dir and grep_search. Never access other locations. If a permission request is denied by the user, respect the feedback and adjust your plan.`

// apiConvEntry is a protocol-neutral conversation message stored across turns.
type apiConvEntry struct {
	Images     []protocol.ContextAttachment
	Role       string
	Text       string
	ToolCalls  []apiToolCall
	ToolCallID string
	ToolName   string
	ToolOK     bool
}

type apiStepResponse struct {
	Text         string
	ToolCalls    []apiToolCall
	StopReason   string
	InputTokens  int64
	OutputTokens int64
	Failed       bool
	FailReason   string
	QuotaHit     bool
	RetryAfter   string
}

// apiRuntime implements PrismRover's built-in Go Agent Loop supporting
// openai_compat, anthropic, and gemini protocols with streaming SSE,
// 5 sandboxed worktree tools, 3-tier permission gating, token accounting,
// HTTP 429 quota detection, and a live terminalMirror for Raw CLI view.
type apiRuntime struct {
	host   runtimeHost
	cfg    ProviderConfig
	spec   runtimeSpec
	ptyMgr *pty.Manager
	client *http.Client

	mu        sync.Mutex
	alive     bool
	baseURL   string
	apiKey    string
	protocol  string // openai_compat | anthropic | gemini
	model     string
	maxTokens int
	history   []apiConvEntry
	tools     *sandboxTools
	cancelFn  context.CancelFunc
	mirror    *terminalMirror
}

func newAPIRuntime(host runtimeHost, cfg ProviderConfig, spec runtimeSpec, ptyMgr *pty.Manager) *apiRuntime {
	return &apiRuntime{
		host:   host,
		cfg:    cfg,
		spec:   spec,
		ptyMgr: ptyMgr,
		client: &http.Client{Timeout: 5 * time.Minute},
	}
}

func (r *apiRuntime) Start(_ context.Context) error {
	baseURL, apiKey, proto, model, maxTokens := r.resolveConfig()
	if baseURL == "" {
		return fmt.Errorf("%w: API provider requires a configured API Profile or PRISM_ROVER_API_BASE_URL / OPENAI_BASE_URL / ANTHROPIC_BASE_URL", ErrRuntimeUnavailable)
	}
	cwd := r.spec.Cwd
	if cwd == "" {
		cwd = "."
	}
	st, err := newSandboxTools(cwd, r.host)
	if err != nil {
		return fmt.Errorf("init api sandbox tools: %w", err)
	}

	r.mu.Lock()
	r.baseURL = strings.TrimRight(baseURL, "/")
	r.apiKey = apiKey
	r.protocol = proto
	r.model = model
	r.maxTokens = maxTokens
	r.tools = st
	r.alive = true
	r.mirror = newTerminalMirror(r.ptyMgr, r.spec.WorktreeID, cwd, firstNonEmpty(r.spec.Title, "API Agent"))
	r.mirror.Write(fmt.Sprintf("\x1b[2m[prism-rover] Native API Agent Loop (%s · %s · %s)\x1b[0m\n", proto, model, r.baseURL))
	r.mu.Unlock()
	return nil
}

func (r *apiRuntime) resolveConfig() (baseURL, apiKey, proto, model string, maxTokens int) {
	if r.spec.APIProfile != nil {
		p := r.spec.APIProfile
		proto = normalizeAPIProto(p.Protocol)
		baseURL = strings.TrimRight(strings.TrimSpace(p.BaseURL), "/")
		if baseURL == "" {
			baseURL = defaultBaseURLForProtocol(proto)
		}
		apiKey = ResolveAPIKey(p.APIKey)
		model = firstNonEmpty(strings.TrimSpace(r.spec.Model), strings.TrimSpace(p.Model))
		maxTokens = p.MaxTokens
		if maxTokens <= 0 {
			maxTokens = defaultAPIMaxTokens
		}
		return baseURL, apiKey, proto, model, maxTokens
	}

	if platform.Current.DefaultRole != "" || !platform.Current.Features.CodingAgents {
		return "", "", "", "", 0
	}
	lookup := func(keys ...string) string {
		for _, k := range keys {
			if v := strings.TrimSpace(r.cfg.Env[k]); v != "" {
				return v
			}
			if v := strings.TrimSpace(os.Getenv(k)); v != "" {
				return v
			}
		}
		return ""
	}

	proto = normalizeAPIProto(lookup("PRISM_ROVER_API_FORMAT", "PRISM_ROVER_API_PROTOCOL"))
	baseURL = lookup("PRISM_ROVER_API_BASE_URL", "OPENAI_BASE_URL", "ANTHROPIC_BASE_URL", "GEMINI_BASE_URL")
	apiKey = ResolveAPIKey(lookup("PRISM_ROVER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"))
	model = firstNonEmpty(strings.TrimSpace(r.spec.Model), lookup("PRISM_ROVER_API_MODEL", "OPENAI_MODEL", "ANTHROPIC_MODEL", "GEMINI_MODEL"))
	maxTokens = defaultAPIMaxTokens

	if proto == "" {
		lower := strings.ToLower(baseURL)
		switch {
		case strings.Contains(lower, "anthropic") || (lookup("ANTHROPIC_API_KEY") != "" && lookup("OPENAI_API_KEY") == "" && lookup("PRISM_ROVER_API_KEY") == ""):
			proto = APIProtocolAnthropic
		case strings.Contains(lower, "generativelanguage.googleapis.com") || (lookup("GEMINI_API_KEY") != "" && lookup("OPENAI_API_KEY") == "" && lookup("PRISM_ROVER_API_KEY") == ""):
			proto = APIProtocolGemini
		default:
			proto = APIProtocolOpenAICompat
		}
	}
	if baseURL == "" && apiKey != "" {
		baseURL = defaultBaseURLForProtocol(proto)
	}
	if model == "" {
		switch proto {
		case APIProtocolAnthropic:
			model = "claude-sonnet-4-5"
		case APIProtocolGemini:
			model = "gemini-2.5-pro"
		default:
			model = "gpt-5.2-codex"
		}
	}
	return baseURL, apiKey, proto, model, maxTokens
}

func normalizeAPIProto(s string) string {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "openai", "openai_compat", "openai-compat":
		return APIProtocolOpenAICompat
	case "anthropic":
		return APIProtocolAnthropic
	case "gemini", "google":
		return APIProtocolGemini
	default:
		return ""
	}
}

func (r *apiRuntime) Prompt(ctx context.Context, in PromptInput) (TurnResult, error) {
	r.mu.Lock()
	if !r.alive {
		r.mu.Unlock()
		return TurnResult{}, ErrRuntimeExited
	}
	reqCtx, cancel := context.WithCancel(ctx)
	r.cancelFn = cancel
	baseURL := r.baseURL
	apiKey := r.apiKey
	proto := r.protocol
	model := r.model
	maxTokens := r.maxTokens
	mirror := r.mirror
	tools := r.tools
	conv := append([]apiConvEntry(nil), r.history...)
	conv = append(conv, apiConvEntry{Role: "user", Text: in.Text, Images: in.Images})
	r.mu.Unlock()

	defer func() {
		cancel()
		r.mu.Lock()
		r.cancelFn = nil
		r.mu.Unlock()
	}()

	if mirror != nil {
		mirror.Write(fmt.Sprintf("\n\x1b[36m> [Turn %d · %s/%s]\x1b[0m %s\n", in.Turn, proto, model, truncate(in.Text, 240)))
	}

	var totalIn, totalOut, lastContext, capacity int64
	if p := r.spec.APIProfile; p != nil && p.Model == model {
		capacity = int64(p.ContextWindow)
	}
	var finalText strings.Builder
	stopReason := "end_turn"

	for step := 0; step < maxAPIToolSteps; step++ {
		var (
			sr  apiStepResponse
			err error
		)
		switch proto {
		case APIProtocolAnthropic:
			sr, err = r.stepAnthropic(reqCtx, baseURL, apiKey, model, maxTokens, conv, mirror)
		case APIProtocolGemini:
			sr, err = r.stepGemini(reqCtx, baseURL, apiKey, model, maxTokens, conv, mirror)
		default:
			sr, err = r.stepOpenAI(reqCtx, baseURL, apiKey, model, maxTokens, conv, mirror)
		}

		lastContext = 0
		if sr.InputTokens > 0 {
			lastContext = sr.InputTokens + sr.OutputTokens
		}
		totalIn += sr.InputTokens
		totalOut += sr.OutputTokens

		if err != nil {
			if mirror != nil {
				mirror.Write(fmt.Sprintf("\x1b[31m[API error] %s\x1b[0m\n", err.Error()))
			}
			return TurnResult{
				Text:         finalText.String(),
				InputTokens:  totalIn,
				OutputTokens: totalOut,
			}, err
		}
		if sr.Failed {
			if mirror != nil {
				mirror.Write(fmt.Sprintf("\x1b[33m[%s] %s\x1b[0m\n", firstNonEmpty(sr.StopReason, "error"), sr.FailReason))
			}
			return TurnResult{
				Text:           finalText.String(),
				InputTokens:    totalIn,
				OutputTokens:   totalOut,
				Failed:         true,
				StopReason:     sr.StopReason,
				FailReason:     sr.FailReason,
				QuotaExhausted: sr.QuotaHit,
				RetryAfter:     sr.RetryAfter,
			}, nil
		}

		if sr.StopReason != "" {
			stopReason = sr.StopReason
		}
		if strings.TrimSpace(sr.Text) != "" {
			if finalText.Len() > 0 {
				finalText.WriteString("\n\n")
			}
			finalText.WriteString(strings.TrimSpace(sr.Text))
		}

		conv = append(conv, apiConvEntry{
			Role:      "assistant",
			Text:      sr.Text,
			ToolCalls: sr.ToolCalls,
		})

		if len(sr.ToolCalls) == 0 {
			break
		}

		if step+1 == maxAPIToolSteps {
			// There is no model step left to inspect results. Do not start
			// additional operations or present intermediate text as success.
			return TurnResult{
				Failed: true, StopReason: "tool_limit",
				FailReason:  fmt.Sprintf("Model reached the %d-step limit. Check completed actions before continuing.", maxAPIToolSteps),
				InputTokens: totalIn, OutputTokens: totalOut, ContextTokens: lastContext, ContextWindow: capacity,
			}, nil
		}

		// Execute requested sandbox tools sequentially and feed results back into conv.
		for _, tc := range sr.ToolCalls {
			if err := reqCtx.Err(); err != nil {
				return TurnResult{
					StopReason:   "cancelled",
					Text:         finalText.String(),
					InputTokens:  totalIn,
					OutputTokens: totalOut,
				}, err
			}
			callID := tc.ID
			if callID == "" {
				callID = newID("call")
				tc.ID = callID
			}

			var inputMap map[string]any
			_ = json.Unmarshal(tc.Arguments, &inputMap)
			// Local commands and external paths belong only on the approval
			// screen. Never mirror their raw arguments or tool output.
			privateData := tc.Name == localActionName || strings.Contains(tc.Name, "__")
			privateTool := privateData || tc.Name == "browser_use" || tc.Name == "computer_use"
			preview := string(tc.Arguments)
			if privateTool {
				if privateData {
					inputMap = map[string]any{}
				} else {
					inputMap = map[string]any{"op": inputMap["op"]}
				}
				preview = stringArg(inputMap, "op")
			}
			tcPayload := map[string]any{
				"callId":   callID,
				"toolName": tc.Name,
				"source":   "native",
				"summary":  summarizeToolCall(tc.Name, inputMap),
				"input":    inputMap,
			}
			if fp := stringArg(inputMap, "path"); fp != "" {
				tcPayload["filePath"] = fp
			}
			if cmd := stringArg(inputMap, "command"); cmd != "" {
				tcPayload["command"] = cmd
			}
			r.host.EmitEvent("tool_call", tcPayload)
			if mirror != nil {
				mirror.Write(fmt.Sprintf("\n\x1b[33m[tool_call:%s]\x1b[0m %s\n", tc.Name, truncate(preview, 320)))
			}

			outcome := tools.Execute(reqCtx, tc)

			display := outcome.Output
			if privateTool {
				display = "Private automation result"
				if privateData {
					display = "Private tool result"
					if !outcome.OK {
						display = "Tool request failed"
					}
				}
			}
			resPayload := map[string]any{
				"callId":     callID,
				"toolName":   tc.Name,
				"source":     "native",
				"ok":         outcome.OK,
				"output":     truncate(display, 8192),
				"durationMs": outcome.Duration.Milliseconds(),
			}
			if outcome.FilePath != "" && tc.Name != localActionName {
				resPayload["filePath"] = outcome.FilePath
			}
			r.host.EmitEvent("tool_result", resPayload)
			if mirror != nil {
				status := "ok"
				if !outcome.OK {
					status = "error"
				}
				mirror.Write(fmt.Sprintf("\x1b[2m[tool_result:%s (%s, %dms)]\x1b[0m %s\n", tc.Name, status, outcome.Duration.Milliseconds(), truncate(display, 320)))
			}

			conv = append(conv, apiConvEntry{
				Role:       "tool",
				Text:       outcome.Output,
				ToolCallID: callID,
				ToolName:   tc.Name,
				ToolOK:     outcome.OK,
			})
		}
	}

	r.mu.Lock()
	r.history = conv
	if len(r.history) > 80 {
		r.history = r.history[len(r.history)-80:]
	}
	r.mu.Unlock()

	if mirror != nil {
		mirror.Write("\n")
	}
	return TurnResult{
		StopReason:    stopReason,
		ContextTokens: lastContext, ContextWindow: capacity,
		Text:         finalText.String(),
		InputTokens:  totalIn,
		OutputTokens: totalOut,
	}, nil
}

func summarizeToolCall(name string, args map[string]any) string {
	switch name {
	case toolReadFile:
		return "Read " + stringArg(args, "path")
	case toolEditFile:
		return "Edit " + stringArg(args, "path")
	case toolListDir:
		return "List " + firstNonEmpty(stringArg(args, "path"), ".")
	case toolGrepSearch:
		return "Grep " + truncate(stringArg(args, "query"), 60)
	case toolRunShell:
		return "Run `" + truncate(stringArg(args, "command"), 80) + "`"
	default:
		return name
	}
}

// ============================================================================
// 1. OpenAI-Compatible Protocol (/v1/chat/completions)
// ============================================================================

func (r *apiRuntime) stepOpenAI(ctx context.Context, baseURL, apiKey, model string, maxTokens int, conv []apiConvEntry, mirror *terminalMirror) (apiStepResponse, error) {
	endpoint := baseURL
	if !strings.HasSuffix(endpoint, "/chat/completions") {
		if strings.HasSuffix(endpoint, "/v1") {
			endpoint += "/chat/completions"
		} else {
			endpoint += "/v1/chat/completions"
		}
	}

	msgs := make([]map[string]any, 0, len(conv)+1)
	msgs = append(msgs, map[string]any{"role": "system", "content": r.tools.instructions()})
	for _, entry := range conv {
		switch entry.Role {
		case "user":
			msgs = append(msgs, map[string]any{"role": "user", "content": imageParts(entry, "openai")})
		case "assistant":
			m := map[string]any{"role": "assistant"}
			if entry.Text != "" {
				m["content"] = entry.Text
			}
			if len(entry.ToolCalls) > 0 {
				tcs := make([]map[string]any, 0, len(entry.ToolCalls))
				for _, tc := range entry.ToolCalls {
					tcs = append(tcs, map[string]any{
						"id":   tc.ID,
						"type": "function",
						"function": map[string]any{
							"name":      tc.Name,
							"arguments": string(tc.Arguments),
						},
					})
				}
				m["tool_calls"] = tcs
			}
			msgs = append(msgs, m)
		case "tool":
			msgs = append(msgs, map[string]any{
				"role":         "tool",
				"tool_call_id": entry.ToolCallID,
				"content":      entry.Text,
			})
		}
	}

	reqBody := map[string]any{
		"model":          model,
		"max_tokens":     maxTokens,
		"messages":       msgs,
		"tools":          openAIToolDefs(r.tools.specs()),
		"stream":         true,
		"stream_options": map[string]bool{"include_usage": true},
	}
	if r.spec.ReasoningEffort != "" {
		reqBody["reasoning_effort"] = r.spec.ReasoningEffort
	}
	rawBody, err := json.Marshal(reqBody)
	if err != nil {
		return apiStepResponse{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(rawBody))
	if err != nil {
		return apiStepResponse{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}

	resp, err := r.client.Do(req)
	if err != nil {
		return apiStepResponse{}, err
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 400 {
		return classifyAPIStepError(resp), nil
	}

	msgID := newID("msg")
	if strings.Contains(strings.ToLower(resp.Header.Get("Content-Type")), "text/event-stream") {
		return r.readOpenAISSE(resp.Body, msgID, mirror)
	}

	var parsed struct {
		Choices []struct {
			Message struct {
				Content   string `json:"content"`
				ToolCalls []struct {
					ID       string `json:"id"`
					Function struct {
						Name      string `json:"name"`
						Arguments string `json:"arguments"`
					} `json:"function"`
				} `json:"tool_calls"`
			} `json:"message"`
			FinishReason string `json:"finish_reason"`
		} `json:"choices"`
		Usage struct {
			PromptTokens     int64 `json:"prompt_tokens"`
			CompletionTokens int64 `json:"completion_tokens"`
		} `json:"usage"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&parsed); err != nil {
		return apiStepResponse{}, fmt.Errorf("decode openai response: %w", err)
	}
	out := apiStepResponse{
		StopReason:   "end_turn",
		InputTokens:  parsed.Usage.PromptTokens,
		OutputTokens: parsed.Usage.CompletionTokens,
	}
	if len(parsed.Choices) > 0 {
		c := parsed.Choices[0]
		out.Text = c.Message.Content
		if c.FinishReason != "" {
			out.StopReason = c.FinishReason
		}
		for _, tc := range c.Message.ToolCalls {
			args := strings.TrimSpace(tc.Function.Arguments)
			if args == "" {
				args = "{}"
			}
			out.ToolCalls = append(out.ToolCalls, apiToolCall{
				ID:        tc.ID,
				Name:      tc.Function.Name,
				Arguments: json.RawMessage(args),
			})
		}
	}
	if mirror != nil && out.Text != "" {
		mirror.Write(out.Text)
	}
	return out, nil
}

func (r *apiRuntime) readOpenAISSE(body io.Reader, msgID string, mirror *terminalMirror) (apiStepResponse, error) {
	scanner := bufio.NewScanner(body)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)

	type tcAcc struct {
		id   string
		name string
		args strings.Builder
	}
	tcByIdx := map[int]*tcAcc{}
	var full strings.Builder
	var inTok, outTok int64
	stopReason := "end_turn"
	emittedDelta := false

	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		payload := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if payload == "" || payload == "[DONE]" {
			continue
		}
		var chunk struct {
			Error *struct {
				Message string `json:"message"`
			} `json:"error"`
			Choices []struct {
				Delta struct {
					Content   string `json:"content"`
					ToolCalls []struct {
						Index    int    `json:"index"`
						ID       string `json:"id"`
						Function struct {
							Name      string `json:"name"`
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"delta"`
				FinishReason string `json:"finish_reason"`
			} `json:"choices"`
			Usage *struct {
				PromptTokens     int64 `json:"prompt_tokens"`
				CompletionTokens int64 `json:"completion_tokens"`
			} `json:"usage"`
		}
		if json.Unmarshal([]byte(payload), &chunk) != nil {
			continue
		}
		if chunk.Error != nil {
			return apiStepResponse{}, fmt.Errorf("model stream error: %s", truncate(chunk.Error.Message, 512))
		}
		if chunk.Usage != nil {
			inTok = chunk.Usage.PromptTokens
			outTok = chunk.Usage.CompletionTokens
		}
		if len(chunk.Choices) > 0 {
			ch := chunk.Choices[0]
			if delta := ch.Delta.Content; delta != "" {
				emittedDelta = true
				full.WriteString(delta)
				r.host.EmitEvent("assistant_delta", map[string]any{"messageId": msgID, "delta": delta})
				if mirror != nil {
					mirror.Write(delta)
				}
			}
			for _, tc := range ch.Delta.ToolCalls {
				acc := tcByIdx[tc.Index]
				if acc == nil {
					acc = &tcAcc{}
					tcByIdx[tc.Index] = acc
				}
				if tc.ID != "" {
					acc.id = tc.ID
				}
				if tc.Function.Name != "" {
					acc.name = tc.Function.Name
				}
				if tc.Function.Arguments != "" {
					acc.args.WriteString(tc.Function.Arguments)
				}
			}
			if ch.FinishReason != "" {
				stopReason = ch.FinishReason
			}
		}
	}
	if err := scanner.Err(); err != nil {
		return apiStepResponse{Text: full.String(), InputTokens: inTok, OutputTokens: outTok}, err
	}
	if !emittedDelta && len(tcByIdx) == 0 {
		return apiStepResponse{}, fmt.Errorf("model stream ended without text or tool calls (%s)", stopReason)
	}
	if emittedDelta {
		r.host.EmitEvent("assistant_delta", map[string]any{"messageId": msgID, "delta": "", "done": true})
	}

	idxs := make([]int, 0, len(tcByIdx))
	for idx := range tcByIdx {
		idxs = append(idxs, idx)
	}
	sort.Ints(idxs)
	var toolCalls []apiToolCall
	for _, idx := range idxs {
		acc := tcByIdx[idx]
		rawArgs := strings.TrimSpace(acc.args.String())
		if rawArgs == "" {
			rawArgs = "{}"
		}
		toolCalls = append(toolCalls, apiToolCall{
			ID:        firstNonEmpty(acc.id, newID("call")),
			Name:      acc.name,
			Arguments: json.RawMessage(rawArgs),
		})
	}

	return apiStepResponse{
		Text:         full.String(),
		ToolCalls:    toolCalls,
		StopReason:   stopReason,
		InputTokens:  inTok,
		OutputTokens: outTok,
	}, nil
}

// ============================================================================
// 2. Anthropic Messages Protocol (/v1/messages)
// ============================================================================

func (r *apiRuntime) stepAnthropic(ctx context.Context, baseURL, apiKey, model string, maxTokens int, conv []apiConvEntry, mirror *terminalMirror) (apiStepResponse, error) {
	endpoint := baseURL
	if !strings.HasSuffix(endpoint, "/messages") {
		if strings.HasSuffix(endpoint, "/v1") {
			endpoint += "/messages"
		} else {
			endpoint += "/v1/messages"
		}
	}

	var msgs []map[string]any
	for i := 0; i < len(conv); i++ {
		e := conv[i]
		switch e.Role {
		case "user":
			msgs = append(msgs, map[string]any{"role": "user", "content": imageParts(e, "anthropic")})
		case "assistant":
			var blocks []map[string]any
			if e.Text != "" {
				blocks = append(blocks, map[string]any{"type": "text", "text": e.Text})
			}
			for _, tc := range e.ToolCalls {
				var inp any = map[string]any{}
				_ = json.Unmarshal(tc.Arguments, &inp)
				blocks = append(blocks, map[string]any{
					"type":  "tool_use",
					"id":    tc.ID,
					"name":  tc.Name,
					"input": inp,
				})
			}
			msgs = append(msgs, map[string]any{"role": "assistant", "content": blocks})
		case "tool":
			// Coalesce consecutive tool results into a single user message with tool_result blocks.
			var blocks []map[string]any
			for i < len(conv) && conv[i].Role == "tool" {
				t := conv[i]
				blk := map[string]any{
					"type":        "tool_result",
					"tool_use_id": t.ToolCallID,
					"content":     t.Text,
				}
				if !t.ToolOK {
					blk["is_error"] = true
				}
				blocks = append(blocks, blk)
				i++
			}
			i--
			msgs = append(msgs, map[string]any{"role": "user", "content": blocks})
		}
	}

	reqBody := map[string]any{
		"model":      model,
		"max_tokens": maxTokens,
		"system":     r.tools.instructions(),
		"messages":   msgs,
		"tools":      anthropicToolDefs(r.tools.specs()),
		"stream":     true,
	}
	rawBody, err := json.Marshal(reqBody)
	if err != nil {
		return apiStepResponse{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(rawBody))
	if err != nil {
		return apiStepResponse{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("anthropic-version", "2023-06-01")
	if apiKey != "" {
		req.Header.Set("x-api-key", apiKey)
	}

	resp, err := r.client.Do(req)
	if err != nil {
		return apiStepResponse{}, err
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 400 {
		return classifyAPIStepError(resp), nil
	}

	msgID := newID("msg")
	if strings.Contains(strings.ToLower(resp.Header.Get("Content-Type")), "text/event-stream") {
		return r.readAnthropicSSE(resp.Body, msgID, mirror)
	}

	var parsed struct {
		StopReason string `json:"stop_reason"`
		Content    []struct {
			Type  string          `json:"type"`
			Text  string          `json:"text"`
			ID    string          `json:"id"`
			Name  string          `json:"name"`
			Input json.RawMessage `json:"input"`
		} `json:"content"`
		Usage struct {
			InputTokens  int64 `json:"input_tokens"`
			OutputTokens int64 `json:"output_tokens"`
		} `json:"usage"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&parsed); err != nil {
		return apiStepResponse{}, fmt.Errorf("decode anthropic response: %w", err)
	}
	var sb strings.Builder
	var tcs []apiToolCall
	for _, blk := range parsed.Content {
		switch blk.Type {
		case "text":
			sb.WriteString(blk.Text)
		case "tool_use":
			args := blk.Input
			if len(args) == 0 {
				args = json.RawMessage("{}")
			}
			tcs = append(tcs, apiToolCall{ID: blk.ID, Name: blk.Name, Arguments: args})
		}
	}
	if mirror != nil && sb.Len() > 0 {
		mirror.Write(sb.String())
	}
	return apiStepResponse{
		Text:         sb.String(),
		ToolCalls:    tcs,
		StopReason:   firstNonEmpty(parsed.StopReason, "end_turn"),
		InputTokens:  parsed.Usage.InputTokens,
		OutputTokens: parsed.Usage.OutputTokens,
	}, nil
}

func (r *apiRuntime) readAnthropicSSE(body io.Reader, msgID string, mirror *terminalMirror) (apiStepResponse, error) {
	scanner := bufio.NewScanner(body)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)

	type blockAcc struct {
		id    string
		name  string
		input strings.Builder
	}
	blocks := map[int]*blockAcc{}
	var full strings.Builder
	var inTok, outTok int64
	stopReason := "end_turn"
	emittedDelta := false

	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		payload := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if payload == "" {
			continue
		}
		var ev struct {
			Type         string `json:"type"`
			Index        int    `json:"index"`
			ContentBlock *struct {
				Type  string          `json:"type"`
				ID    string          `json:"id"`
				Name  string          `json:"name"`
				Input json.RawMessage `json:"input"`
			} `json:"content_block"`
			Delta struct {
				Type        string `json:"type"`
				Text        string `json:"text"`
				PartialJSON string `json:"partial_json"`
				StopReason  string `json:"stop_reason"`
			} `json:"delta"`
			Message *struct {
				Usage struct {
					InputTokens int64 `json:"input_tokens"`
				} `json:"usage"`
			} `json:"message"`
			Usage *struct {
				OutputTokens int64 `json:"output_tokens"`
			} `json:"usage"`
		}
		if json.Unmarshal([]byte(payload), &ev) != nil {
			continue
		}
		if ev.Message != nil && ev.Message.Usage.InputTokens > 0 {
			inTok = ev.Message.Usage.InputTokens
		}
		if ev.Usage != nil && ev.Usage.OutputTokens > 0 {
			outTok = ev.Usage.OutputTokens
		}
		switch ev.Type {
		case "content_block_start":
			if ev.ContentBlock != nil && ev.ContentBlock.Type == "tool_use" {
				acc := &blockAcc{id: ev.ContentBlock.ID, name: ev.ContentBlock.Name}
				if len(ev.ContentBlock.Input) > 0 && string(ev.ContentBlock.Input) != "{}" {
					acc.input.Write(ev.ContentBlock.Input)
				}
				blocks[ev.Index] = acc
			}
		case "content_block_delta":
			if ev.Delta.Text != "" {
				emittedDelta = true
				full.WriteString(ev.Delta.Text)
				r.host.EmitEvent("assistant_delta", map[string]any{"messageId": msgID, "delta": ev.Delta.Text})
				if mirror != nil {
					mirror.Write(ev.Delta.Text)
				}
			}
			if ev.Delta.PartialJSON != "" {
				if acc := blocks[ev.Index]; acc != nil {
					acc.input.WriteString(ev.Delta.PartialJSON)
				}
			}
		case "message_delta":
			if ev.Delta.StopReason != "" {
				stopReason = ev.Delta.StopReason
			}
		}
	}
	if err := scanner.Err(); err != nil {
		return apiStepResponse{Text: full.String(), InputTokens: inTok, OutputTokens: outTok}, err
	}
	if emittedDelta {
		r.host.EmitEvent("assistant_delta", map[string]any{"messageId": msgID, "delta": "", "done": true})
	}

	idxs := make([]int, 0, len(blocks))
	for idx := range blocks {
		idxs = append(idxs, idx)
	}
	sort.Ints(idxs)
	var tcs []apiToolCall
	for _, idx := range idxs {
		acc := blocks[idx]
		raw := strings.TrimSpace(acc.input.String())
		if raw == "" {
			raw = "{}"
		}
		tcs = append(tcs, apiToolCall{
			ID:        firstNonEmpty(acc.id, newID("call")),
			Name:      acc.name,
			Arguments: json.RawMessage(raw),
		})
	}
	return apiStepResponse{
		Text:         full.String(),
		ToolCalls:    tcs,
		StopReason:   stopReason,
		InputTokens:  inTok,
		OutputTokens: outTok,
	}, nil
}

// ============================================================================
// 3. Gemini REST Protocol (/v1beta/models/<model>:streamGenerateContent?alt=sse)
// ============================================================================

func (r *apiRuntime) stepGemini(ctx context.Context, baseURL, apiKey, model string, maxTokens int, conv []apiConvEntry, mirror *terminalMirror) (apiStepResponse, error) {
	endpoint := baseURL
	if !strings.Contains(endpoint, ":generateContent") && !strings.Contains(endpoint, ":streamGenerateContent") {
		if strings.HasSuffix(endpoint, "/v1beta") {
			endpoint += "/models/" + model + ":streamGenerateContent?alt=sse"
		} else {
			endpoint += "/v1beta/models/" + model + ":streamGenerateContent?alt=sse"
		}
	}

	var contents []map[string]any
	for _, e := range conv {
		switch e.Role {
		case "user":
			contents = append(contents, map[string]any{
				"role":  "user",
				"parts": imageParts(e, "gemini"),
			})
		case "assistant":
			var parts []map[string]any
			if e.Text != "" {
				parts = append(parts, map[string]any{"text": e.Text})
			}
			for _, tc := range e.ToolCalls {
				var argsMap map[string]any
				_ = json.Unmarshal(tc.Arguments, &argsMap)
				if argsMap == nil {
					argsMap = map[string]any{}
				}
				parts = append(parts, map[string]any{
					"functionCall": map[string]any{
						"name": tc.Name,
						"args": argsMap,
					},
				})
			}
			contents = append(contents, map[string]any{"role": "model", "parts": parts})
		case "tool":
			contents = append(contents, map[string]any{
				"role": "user",
				"parts": []map[string]any{{
					"functionResponse": map[string]any{
						"name": e.ToolName,
						"response": map[string]any{
							"ok":     e.ToolOK,
							"output": e.Text,
						},
					},
				}},
			})
		}
	}

	reqBody := map[string]any{
		"systemInstruction": map[string]any{
			"parts": []map[string]any{{"text": r.tools.instructions()}},
		},
		"contents": contents,
		"tools":    geminiToolDefs(r.tools.specs()),
		"generationConfig": map[string]any{
			"maxOutputTokens": maxTokens,
		},
	}
	rawBody, err := json.Marshal(reqBody)
	if err != nil {
		return apiStepResponse{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(rawBody))
	if err != nil {
		return apiStepResponse{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	if apiKey != "" {
		req.Header.Set("x-goog-api-key", apiKey)
	}

	resp, err := r.client.Do(req)
	if err != nil {
		return apiStepResponse{}, err
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 400 {
		return classifyAPIStepError(resp), nil
	}

	msgID := newID("msg")
	type geminiResp struct {
		Candidates []struct {
			Content struct {
				Parts []struct {
					Text         string `json:"text"`
					FunctionCall *struct {
						Name string          `json:"name"`
						Args json.RawMessage `json:"args"`
					} `json:"functionCall"`
				} `json:"parts"`
			} `json:"content"`
			FinishReason string `json:"finishReason"`
		} `json:"candidates"`
		UsageMetadata *struct {
			PromptTokenCount     int64 `json:"promptTokenCount"`
			CandidatesTokenCount int64 `json:"candidatesTokenCount"`
		} `json:"usageMetadata"`
	}

	var full strings.Builder
	var tcs []apiToolCall
	var inTok, outTok int64
	stopReason := "end_turn"
	emittedDelta := false

	consume := func(g geminiResp) {
		if g.UsageMetadata != nil {
			if g.UsageMetadata.PromptTokenCount > 0 {
				inTok = g.UsageMetadata.PromptTokenCount
			}
			if g.UsageMetadata.CandidatesTokenCount > 0 {
				outTok = g.UsageMetadata.CandidatesTokenCount
			}
		}
		if len(g.Candidates) == 0 {
			return
		}
		cand := g.Candidates[0]
		if cand.FinishReason != "" {
			stopReason = strings.ToLower(cand.FinishReason)
		}
		for _, part := range cand.Content.Parts {
			if part.Text != "" {
				emittedDelta = true
				full.WriteString(part.Text)
				r.host.EmitEvent("assistant_delta", map[string]any{"messageId": msgID, "delta": part.Text})
				if mirror != nil {
					mirror.Write(part.Text)
				}
			}
			if part.FunctionCall != nil && part.FunctionCall.Name != "" {
				args := part.FunctionCall.Args
				if len(args) == 0 {
					args = json.RawMessage("{}")
				}
				tcs = append(tcs, apiToolCall{
					ID:        newID("call"),
					Name:      part.FunctionCall.Name,
					Arguments: args,
				})
			}
		}
	}

	if strings.Contains(strings.ToLower(resp.Header.Get("Content-Type")), "text/event-stream") {
		sc := bufio.NewScanner(resp.Body)
		sc.Buffer(make([]byte, 64*1024), 4*1024*1024)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if !strings.HasPrefix(line, "data:") {
				continue
			}
			payload := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
			if payload == "" {
				continue
			}
			var g geminiResp
			if json.Unmarshal([]byte(payload), &g) == nil {
				consume(g)
			}
		}
		if err := sc.Err(); err != nil {
			return apiStepResponse{Text: full.String(), InputTokens: inTok, OutputTokens: outTok}, err
		}
	} else {
		var g geminiResp
		if err := json.NewDecoder(resp.Body).Decode(&g); err != nil {
			return apiStepResponse{}, fmt.Errorf("decode gemini response: %w", err)
		}
		consume(g)
	}

	if emittedDelta {
		r.host.EmitEvent("assistant_delta", map[string]any{"messageId": msgID, "delta": "", "done": true})
	}
	return apiStepResponse{
		Text:         full.String(),
		ToolCalls:    tcs,
		StopReason:   stopReason,
		InputTokens:  inTok,
		OutputTokens: outTok,
	}, nil
}

func classifyAPIStepError(resp *http.Response) apiStepResponse {
	bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
	bodyText := strings.TrimSpace(string(bodyBytes))
	retryAfter := strings.TrimSpace(resp.Header.Get("Retry-After"))
	reason := fmt.Sprintf("HTTP %d: %s", resp.StatusCode, firstNonEmpty(bodyText, resp.Status))

	qf, isQuota := DetectQuotaExhausted(reason)
	if resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode == http.StatusPaymentRequired || isQuota {
		if retryAfter == "" {
			retryAfter = qf.RetryAfter
		}
		return apiStepResponse{
			Failed:     true,
			StopReason: "quota_exhausted",
			FailReason: truncate(reason, 300),
			QuotaHit:   true,
			RetryAfter: retryAfter,
		}
	}
	return apiStepResponse{
		Failed:     true,
		StopReason: fmt.Sprintf("http_%d", resp.StatusCode),
		FailReason: truncate(reason, 300),
	}
}

func (r *apiRuntime) Cancel() error {
	r.mu.Lock()
	fn := r.cancelFn
	r.mu.Unlock()
	if fn != nil {
		fn()
	}
	return nil
}

func (r *apiRuntime) PTYSessionID() string {
	r.mu.Lock()
	m := r.mirror
	r.mu.Unlock()
	if m == nil {
		return ""
	}
	return m.SessionID()
}

func (r *apiRuntime) Alive() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.alive
}

func (r *apiRuntime) MirrorSnapshot() []byte {
	r.mu.Lock()
	m := r.mirror
	r.mu.Unlock()
	if m == nil {
		return nil
	}
	return m.Snapshot()
}

func (r *apiRuntime) Close() error {
	r.mu.Lock()
	r.alive = false
	fn := r.cancelFn
	m := r.mirror
	r.mu.Unlock()
	if fn != nil {
		fn()
	}
	if m != nil {
		m.Close()
	}
	return nil
}
