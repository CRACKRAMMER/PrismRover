package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

func TestDetectQuotaExhaustedPatterns(t *testing.T) {
	cases := []struct {
		name       string
		input      string
		wantMatch  bool
		wantStatus int
		wantRetry  string
	}{
		{
			name:       "http 429 with retry after",
			input:      "API Error: status 429 Too Many Requests; retry-after: 45s",
			wantMatch:  true,
			wantStatus: 429,
			wantRetry:  "45s",
		},
		{
			name:       "resource exhausted resets in",
			input:      "RESOURCE_EXHAUSTED (code 429): quota reached. Resets in 15m",
			wantMatch:  true,
			wantStatus: 429,
			wantRetry:  "15m",
		},
		{
			name:      "anthropic credit balance",
			input:     `{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the API."}}`,
			wantMatch: true,
		},
		{
			name:      "openai insufficient quota",
			input:     `{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}`,
			wantMatch: true,
		},
		{
			name:      "normal compiler output",
			input:     "go test ./... passed in 1.429s with 0 warnings",
			wantMatch: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			qf, ok := DetectQuotaExhausted(tc.input)
			if ok != tc.wantMatch {
				t.Fatalf("DetectQuotaExhausted(%q) = %v, want %v", tc.input, ok, tc.wantMatch)
			}
			if !ok {
				return
			}
			if tc.wantStatus != 0 && qf.HTTPStatus != tc.wantStatus {
				t.Fatalf("HTTPStatus = %d, want %d", qf.HTTPStatus, tc.wantStatus)
			}
			if tc.wantRetry != "" && qf.RetryAfter != tc.wantRetry {
				t.Fatalf("RetryAfter = %q, want %q", qf.RetryAfter, tc.wantRetry)
			}
		})
	}
}

func TestAPIProviderOpenAIStreamingAnd429PortableHandoff(t *testing.T) {
	var callNum atomic.Int32
	var secondReqBody string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := callNum.Add(1)
		switch n {
		case 1:
			w.Header().Set("Content-Type", "text/event-stream")
			flusher, _ := w.(http.Flusher)
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"Hello \"}}]}\n\n")
			if flusher != nil {
				flusher.Flush()
			}
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"from API!\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":12,\"completion_tokens\":5}}\n\n")
			fmt.Fprint(w, "data: [DONE]\n\n")
		case 2:
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Retry-After", "60s")
			w.WriteHeader(http.StatusTooManyRequests)
			fmt.Fprint(w, `{"error":{"code":"rate_limit_exceeded","message":"Rate limit exceeded, try again in 60s"}}`)
		default:
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			raw, _ := json.Marshal(body)
			secondReqBody = string(raw)

			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":30}}}\n\n")
			fmt.Fprint(w, "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"Resumed cleanly after handoff!\"}}\n\n")
			fmt.Fprint(w, "data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":9}}\n\n")
		}
	}))
	defer srv.Close()

	cp := newFakeCheckpoints()
	mgr, st, _, _, _ := newTestHarness(t, map[string]ProviderConfig{
		"api": {
			Name:        "api",
			DisplayName: "OpenAI API",
			Protocol:    ProtocolAPI,
			Env: map[string]string{
				"PRISM_ROVER_API_FORMAT":   "openai",
				"PRISM_ROVER_API_BASE_URL": srv.URL,
				"PRISM_ROVER_API_KEY":      "sk-test-openai",
				"PRISM_ROVER_API_MODEL":    "gpt-5.2-codex",
			},
		},
		"codex": {
			Name:        "codex",
			DisplayName: "Fallback Anthropic API",
			Protocol:    ProtocolAPI,
			Env: map[string]string{
				"PRISM_ROVER_API_FORMAT":   "anthropic",
				"PRISM_ROVER_API_BASE_URL": srv.URL,
				"PRISM_ROVER_API_KEY":      "sk-test-anthropic",
				"PRISM_ROVER_API_MODEL":    "claude-sonnet-4-5",
			},
		},
	}, cp)

	ctx := context.Background()
	th, err := mgr.CreateThread(ctx, protocol.ThreadCreateParams{
		WorktreeID: "wt_1",
		Title:      "API Streaming & Quota Handoff",
		Provider:   "api",
		Model:      "gpt-5.2-codex",
	})
	if err != nil {
		t.Fatalf("CreateThread: %v", err)
	}

	// Turn 1: streaming success + checkpoint
	if _, err := mgr.SendPrompt(ctx, protocol.ThreadPromptParams{ThreadID: th.ID, Text: "Say hello"}); err != nil {
		t.Fatalf("SendPrompt 1: %v", err)
	}
	wctx1, cancel1 := context.WithTimeout(ctx, 5*time.Second)
	defer cancel1()
	if err := mgr.WaitForTurn(wctx1, th.ID); err != nil {
		t.Fatalf("WaitForTurn 1: %v", err)
	}

	got1, err := mgr.GetThread(ctx, th.ID)
	if err != nil {
		t.Fatalf("GetThread 1: %v", err)
	}
	if got1.Thread.InputTokens != 12 || got1.Thread.OutputTokens != 5 {
		t.Fatalf("unexpected token accounting: in=%d out=%d", got1.Thread.InputTokens, got1.Thread.OutputTokens)
	}
	if snap := StripANSI(string(mgr.MirrorSnapshot(th.ID))); !strings.Contains(snap, "Hello from API!") {
		t.Fatalf("expected API mirror snapshot to include streamed reply, got %q", snap)
	}

	// Wait for post-turn checkpoint
	select {
	case <-cp.ch:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for turn-1 checkpoint")
	}

	// Turn 2: hits HTTP 429 quota exhaustion
	if _, err := mgr.SendPrompt(ctx, protocol.ThreadPromptParams{ThreadID: th.ID, Text: "Refactor websocket reconnect"}); err != nil {
		t.Fatalf("SendPrompt 2: %v", err)
	}
	wctx2, cancel2 := context.WithTimeout(ctx, 5*time.Second)
	defer cancel2()
	if err := mgr.WaitForTurn(wctx2, th.ID); err != nil {
		t.Fatalf("WaitForTurn 2: %v", err)
	}

	events, err := mgr.ListThreadEvents(ctx, protocol.ThreadEventsParams{ThreadID: th.ID})
	if err != nil {
		t.Fatalf("ListThreadEvents: %v", err)
	}
	sawQuotaEv := false
	for _, ev := range events {
		if ev.Kind == "error" {
			var p struct {
				Code               string   `json:"code"`
				QuotaExhausted     bool     `json:"quotaExhausted"`
				RetryAfter         string   `json:"retryAfter"`
				SuggestedProviders []string `json:"suggestedProviders"`
			}
			if json.Unmarshal(ev.Payload, &p) == nil && p.Code == "quota_exhausted" && p.QuotaExhausted {
				sawQuotaEv = true
				if p.RetryAfter != "60s" {
					t.Fatalf("expected retryAfter=60s, got %q", p.RetryAfter)
				}
				if len(p.SuggestedProviders) == 0 {
					t.Fatalf("expected suggestedProviders in quota_exhausted event")
				}
			}
		}
	}
	if !sawQuotaEv {
		t.Fatalf("expected quota_exhausted error event after 429")
	}

	storedEvs, _, err := st.ListEventsAfter(ctx, 0, 200)
	if err != nil {
		t.Fatalf("ListEventsAfter: %v", err)
	}
	sawAlert := false
	for _, se := range storedEvs {
		if se.Method == protocol.EventNodeAlert && strings.Contains(string(se.Payload), "429") {
			sawAlert = true
			break
		}
	}
	if !sawAlert {
		t.Fatalf("expected durable node.alert on 429 quota exhaustion")
	}

	bundle, err := mgr.ExportHandoffBundle(ctx, th.ID)
	if err != nil {
		t.Fatalf("ExportHandoffBundle: %v", err)
	}
	if !bundle.QuotaExhausted || bundle.FailedPrompt != "Refactor websocket reconnect" {
		t.Fatalf("unexpected portable handoff bundle: %+v", bundle)
	}
	if bundle.LatestCheckpoint == nil || bundle.LatestCheckpoint.Turn != 1 {
		t.Fatalf("expected latest checkpoint turn 1 in bundle, got %+v", bundle.LatestCheckpoint)
	}

	// Execute portable handoff to codex (Anthropic SSE mock) and resume seamlessly!
	ho, err := mgr.Handoff(ctx, protocol.ThreadHandoffParams{
		ThreadID:   th.ID,
		ToProvider: "codex",
		ToModel:    "claude-sonnet-4-5",
	})
	if err != nil {
		t.Fatalf("Handoff: %v", err)
	}
	if !strings.Contains(ho.HandoffSummary, "quota/rate limit (429)") || !strings.Contains(ho.HandoffSummary, "Refactor websocket reconnect") {
		t.Fatalf("expected handoff summary to carry 429 trigger and interrupted prompt, got:\n%s", ho.HandoffSummary)
	}

	if _, err := mgr.SendPrompt(ctx, protocol.ThreadPromptParams{ThreadID: th.ID, Text: "Continue the refactor"}); err != nil {
		t.Fatalf("SendPrompt 3: %v", err)
	}
	wctx3, cancel3 := context.WithTimeout(ctx, 5*time.Second)
	defer cancel3()
	if err := mgr.WaitForTurn(wctx3, th.ID); err != nil {
		t.Fatalf("WaitForTurn 3: %v", err)
	}

	if !strings.Contains(secondReqBody, "[Handoff Context]") || !strings.Contains(secondReqBody, "Refactor websocket reconnect") {
		t.Fatalf("expected fallback provider to receive portable handoff context, got %s", secondReqBody)
	}
	got3, err := mgr.GetThread(ctx, th.ID)
	if err != nil {
		t.Fatalf("GetThread 3: %v", err)
	}
	if got3.Thread.Status != "idle" {
		t.Fatalf("expected thread idle after resumed turn, got %q", got3.Thread.Status)
	}
	if got3.Thread.InputTokens != 42 || got3.Thread.OutputTokens != 14 {
		t.Fatalf("expected cumulative tokens in=42 out=14, got in=%d out=%d", got3.Thread.InputTokens, got3.Thread.OutputTokens)
	}
}

func TestCLIPTYQuotaExhaustedDetection(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell test")
	}

	// Fake CLI shell that outputs a 429 rate-limit error on prompt
	cliCfg := ProviderConfig{
		Name:          "claude_code",
		DisplayName:   "Mock Claude CLI",
		Protocol:      ProtocolCLI,
		Command:       "/bin/sh",
		Args:          []string{"-c", `while IFS= read -r line; do echo "Error 429: rate limit exceeded, try again in 30s"; printf '$ '; done`},
		SubmitInput:   "\n",
		IdleQuiet:     150 * time.Millisecond,
		IdlePatterns:  DefaultIdlePatterns,
		ErrorPatterns: DefaultErrorPatterns,
	}

	mgr, _, _, _, _ := newTestHarness(t, map[string]ProviderConfig{
		"claude_code": cliCfg,
	}, nil)

	ctx := context.Background()
	th, err := mgr.CreateThread(ctx, protocol.ThreadCreateParams{
		WorktreeID: "wt_1",
		Title:      "CLI 429 Test",
		Provider:   "claude_code",
	})
	if err != nil {
		t.Fatalf("CreateThread: %v", err)
	}
	if _, err := mgr.SendPrompt(ctx, protocol.ThreadPromptParams{ThreadID: th.ID, Text: "Fix bug"}); err != nil {
		t.Fatalf("SendPrompt: %v", err)
	}
	wctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := mgr.WaitForTurn(wctx, th.ID); err != nil {
		t.Fatalf("WaitForTurn: %v", err)
	}

	bundle, err := mgr.ExportHandoffBundle(ctx, th.ID)
	if err != nil {
		t.Fatalf("ExportHandoffBundle: %v", err)
	}
	if !bundle.QuotaExhausted || bundle.FailedPrompt != "Fix bug" {
		t.Fatalf("expected CLI 429 detected in handoff bundle, got %+v", bundle)
	}
}
