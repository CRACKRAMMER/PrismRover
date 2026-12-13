package agent

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/pty"
)

const (
	apiFormatOpenAI    = "openai"
	apiFormatAnthropic = "anthropic"
)

type apiMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

// apiRuntime implements a direct zero-dependency HTTP LLM API provider supporting
// OpenAI-compatible (/v1/chat/completions) and Anthropic Messages (/v1/messages)
// endpoints with streaming SSE, token accounting, HTTP 429 quota detection, and
// a live terminalMirror for lossless Chat UI / Raw CLI inspection.
type apiRuntime struct {
	host   runtimeHost
	cfg    ProviderConfig
	spec   runtimeSpec
	ptyMgr *pty.Manager
	client *http.Client

	mu       sync.Mutex
	alive    bool
	baseURL  string
	apiKey   string
	format   string
	model    string
	history  []apiMessage
	cancelFn context.CancelFunc
	mirror   *terminalMirror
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
	baseURL, apiKey, format, model := r.resolveConfig()
	if baseURL == "" {
		return fmt.Errorf("%w: API provider requires PRISM_ROVER_API_BASE_URL, OPENAI_BASE_URL, or ANTHROPIC_BASE_URL", ErrRuntimeUnavailable)
	}

	r.mu.Lock()
	r.baseURL = strings.TrimRight(baseURL, "/")
	r.apiKey = apiKey
	r.format = format
	r.model = model
	r.alive = true
	r.mirror = newTerminalMirror(r.ptyMgr, r.spec.WorktreeID, r.spec.Cwd, firstNonEmpty(r.spec.Title, "API Agent"))
	r.mirror.Write(fmt.Sprintf("\x1b[2m[prism-rover] API runtime (%s · %s · %s)\x1b[0m\n", format, model, r.baseURL))
	r.mu.Unlock()
	return nil
}

func (r *apiRuntime) resolveConfig() (baseURL, apiKey, format, model string) {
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

	format = strings.ToLower(lookup("PRISM_ROVER_API_FORMAT"))
	baseURL = lookup("PRISM_ROVER_API_BASE_URL", "OPENAI_BASE_URL", "ANTHROPIC_BASE_URL")
	apiKey = lookup("PRISM_ROVER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY")
	model = firstNonEmpty(strings.TrimSpace(r.spec.Model), lookup("PRISM_ROVER_API_MODEL", "OPENAI_MODEL", "ANTHROPIC_MODEL"))

	if format == "" {
		if strings.Contains(strings.ToLower(baseURL), "anthropic") ||
			(lookup("ANTHROPIC_API_KEY") != "" && lookup("OPENAI_API_KEY") == "" && lookup("PRISM_ROVER_API_KEY") == "") {
			format = apiFormatAnthropic
		} else {
			format = apiFormatOpenAI
		}
	}
	if baseURL == "" {
		if format == apiFormatAnthropic && apiKey != "" {
			baseURL = "https://api.anthropic.com"
		} else if apiKey != "" {
			baseURL = "https://api.openai.com"
		}
	}
	if model == "" {
		if format == apiFormatAnthropic {
			model = "claude-sonnet-4-5"
		} else {
			model = "gpt-5.2-codex"
		}
	}
	return baseURL, apiKey, format, model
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
	format := r.format
	model := r.model
	mirror := r.mirror
	messages := append([]apiMessage(nil), r.history...)
	messages = append(messages, apiMessage{Role: "user", Content: in.Text})
	r.mu.Unlock()

	defer func() {
		cancel()
		r.mu.Lock()
		r.cancelFn = nil
		r.mu.Unlock()
	}()

	if mirror != nil {
		mirror.Write(fmt.Sprintf("\n\x1b[36m> [Turn %d]\x1b[0m %s\n", in.Turn, truncate(in.Text, 200)))
	}

	var (
		res TurnResult
		err error
	)
	if format == apiFormatAnthropic {
		res, err = r.callAnthropic(reqCtx, baseURL, apiKey, model, messages, mirror)
	} else {
		res, err = r.callOpenAI(reqCtx, baseURL, apiKey, model, messages, mirror)
	}
	if err != nil {
		if mirror != nil {
			mirror.Write(fmt.Sprintf("\x1b[31m[API error] %s\x1b[0m\n", err.Error()))
		}
		return res, err
	}
	if res.Failed {
		if mirror != nil {
			mirror.Write(fmt.Sprintf("\x1b[33m[%s] %s\x1b[0m\n", firstNonEmpty(res.StopReason, "error"), res.FailReason))
		}
		return res, nil
	}

	r.mu.Lock()
	r.history = append(r.history,
		apiMessage{Role: "user", Content: in.Text},
		apiMessage{Role: "assistant", Content: res.Text},
	)
	if len(r.history) > 40 {
		r.history = r.history[len(r.history)-40:]
	}
	r.mu.Unlock()

	if mirror != nil {
		mirror.Write("\n")
	}
	return res, nil
}

func (r *apiRuntime) callOpenAI(ctx context.Context, baseURL, apiKey, model string, messages []apiMessage, mirror *terminalMirror) (TurnResult, error) {
	endpoint := baseURL
	if !strings.HasSuffix(endpoint, "/chat/completions") {
		if strings.HasSuffix(endpoint, "/v1") {
			endpoint += "/chat/completions"
		} else {
			endpoint += "/v1/chat/completions"
		}
	}

	reqBody := map[string]any{
		"model":    model,
		"messages": messages,
		"stream":   true,
	}
	rawBody, err := json.Marshal(reqBody)
	if err != nil {
		return TurnResult{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(rawBody))
	if err != nil {
		return TurnResult{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}

	resp, err := r.client.Do(req)
	if err != nil {
		return TurnResult{}, err
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 400 {
		return classifyAPIHTTPError(resp), nil
	}

	msgID := newID("msg")
	ct := strings.ToLower(resp.Header.Get("Content-Type"))
	if strings.Contains(ct, "text/event-stream") {
		return r.readOpenAISSE(resp.Body, msgID, mirror)
	}

	// Non-streaming JSON response fallback
	var parsed struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
			FinishReason string `json:"finish_reason"`
		} `json:"choices"`
		Usage struct {
			PromptTokens     int64 `json:"prompt_tokens"`
			CompletionTokens int64 `json:"completion_tokens"`
		} `json:"usage"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&parsed); err != nil {
		return TurnResult{}, fmt.Errorf("decode openai response: %w", err)
	}
	text := ""
	stopReason := "end_turn"
	if len(parsed.Choices) > 0 {
		text = parsed.Choices[0].Message.Content
		if parsed.Choices[0].FinishReason != "" {
			stopReason = parsed.Choices[0].FinishReason
		}
	}
	if mirror != nil && text != "" {
		mirror.Write(text)
	}
	return TurnResult{
		StopReason:   stopReason,
		Text:         text,
		InputTokens:  parsed.Usage.PromptTokens,
		OutputTokens: parsed.Usage.CompletionTokens,
	}, nil
}

func (r *apiRuntime) readOpenAISSE(body io.Reader, msgID string, mirror *terminalMirror) (TurnResult, error) {
	scanner := bufio.NewScanner(body)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)

	var full strings.Builder
	var inTok, outTok int64
	stopReason := "end_turn"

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
			Choices []struct {
				Delta struct {
					Content string `json:"content"`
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
		if chunk.Usage != nil {
			inTok = chunk.Usage.PromptTokens
			outTok = chunk.Usage.CompletionTokens
		}
		if len(chunk.Choices) > 0 {
			if delta := chunk.Choices[0].Delta.Content; delta != "" {
				full.WriteString(delta)
				r.host.EmitEvent("assistant_delta", map[string]any{
					"messageId": msgID,
					"delta":     delta,
				})
				if mirror != nil {
					mirror.Write(delta)
				}
			}
			if chunk.Choices[0].FinishReason != "" {
				stopReason = chunk.Choices[0].FinishReason
			}
		}
	}
	if err := scanner.Err(); err != nil {
		return TurnResult{Text: full.String()}, err
	}
	r.host.EmitEvent("assistant_delta", map[string]any{
		"messageId": msgID,
		"delta":     "",
		"done":      true,
	})
	return TurnResult{
		StopReason:   stopReason,
		Text:         full.String(),
		InputTokens:  inTok,
		OutputTokens: outTok,
	}, nil
}

func (r *apiRuntime) callAnthropic(ctx context.Context, baseURL, apiKey, model string, messages []apiMessage, mirror *terminalMirror) (TurnResult, error) {
	endpoint := baseURL
	if !strings.HasSuffix(endpoint, "/messages") {
		if strings.HasSuffix(endpoint, "/v1") {
			endpoint += "/messages"
		} else {
			endpoint += "/v1/messages"
		}
	}

	reqBody := map[string]any{
		"model":      model,
		"max_tokens": 4096,
		"messages":   messages,
		"stream":     true,
	}
	rawBody, err := json.Marshal(reqBody)
	if err != nil {
		return TurnResult{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(rawBody))
	if err != nil {
		return TurnResult{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("anthropic-version", "2023-06-01")
	if apiKey != "" {
		req.Header.Set("x-api-key", apiKey)
	}

	resp, err := r.client.Do(req)
	if err != nil {
		return TurnResult{}, err
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 400 {
		return classifyAPIHTTPError(resp), nil
	}

	msgID := newID("msg")
	ct := strings.ToLower(resp.Header.Get("Content-Type"))
	if strings.Contains(ct, "text/event-stream") {
		scanner := bufio.NewScanner(resp.Body)
		scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
		var full strings.Builder
		var inTok, outTok int64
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
				Type  string `json:"type"`
				Delta struct {
					Type string `json:"type"`
					Text string `json:"text"`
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
			if ev.Type == "content_block_delta" && ev.Delta.Text != "" {
				full.WriteString(ev.Delta.Text)
				r.host.EmitEvent("assistant_delta", map[string]any{
					"messageId": msgID,
					"delta":     ev.Delta.Text,
				})
				if mirror != nil {
					mirror.Write(ev.Delta.Text)
				}
			}
		}
		if err := scanner.Err(); err != nil {
			return TurnResult{Text: full.String()}, err
		}
		r.host.EmitEvent("assistant_delta", map[string]any{
			"messageId": msgID,
			"delta":     "",
			"done":      true,
		})
		return TurnResult{
			StopReason:   "end_turn",
			Text:         full.String(),
			InputTokens:  inTok,
			OutputTokens: outTok,
		}, nil
	}

	var parsed struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		Usage struct {
			InputTokens  int64 `json:"input_tokens"`
			OutputTokens int64 `json:"output_tokens"`
		} `json:"usage"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&parsed); err != nil {
		return TurnResult{}, fmt.Errorf("decode anthropic response: %w", err)
	}
	var sb strings.Builder
	for _, blk := range parsed.Content {
		if blk.Type == "text" {
			sb.WriteString(blk.Text)
		}
	}
	if mirror != nil && sb.Len() > 0 {
		mirror.Write(sb.String())
	}
	return TurnResult{
		StopReason:   "end_turn",
		Text:         sb.String(),
		InputTokens:  parsed.Usage.InputTokens,
		OutputTokens: parsed.Usage.OutputTokens,
	}, nil
}

func classifyAPIHTTPError(resp *http.Response) TurnResult {
	bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
	bodyText := strings.TrimSpace(string(bodyBytes))
	retryAfter := strings.TrimSpace(resp.Header.Get("Retry-After"))
	reason := fmt.Sprintf("HTTP %d: %s", resp.StatusCode, firstNonEmpty(bodyText, resp.Status))

	qf, isQuota := DetectQuotaExhausted(reason)
	if resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode == http.StatusPaymentRequired || isQuota {
		if retryAfter == "" {
			retryAfter = qf.RetryAfter
		}
		return TurnResult{
			Failed:         true,
			StopReason:     "quota_exhausted",
			FailReason:     truncate(reason, 300),
			QuotaExhausted: true,
			RetryAfter:     retryAfter,
		}
	}
	return TurnResult{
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
