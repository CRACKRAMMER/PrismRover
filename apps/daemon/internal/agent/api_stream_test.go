package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

type streamEventSink struct {
	runtimeHost
	events []string
}

func (s *streamEventSink) EmitEvent(kind string, payload any) {
	b, _ := json.Marshal(payload)
	s.events = append(s.events, kind+" "+string(b))
}

func TestAPIStreamBoundaries(t *testing.T) {
	for _, loop := range []bool{false, true} {
		var calls atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var body struct {
				Options struct {
					Include bool `json:"include_usage"`
				} `json:"stream_options"`
			}
			if json.NewDecoder(r.Body).Decode(&body) != nil || !body.Options.Include {
				t.Error("missing usage request")
			}
			w.Header().Set("Content-Type", "text/event-stream")
			i := calls.Add(1)
			if loop || i == 1 {
				// No local_action grant in this profile. Even rejected parameters must remain private.
				fmt.Fprintln(w, `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call","function":{"name":"local_action","arguments":"{\"action\":\"read\",\"path\":\"/private/input.csv\"}"}}]},"finish_reason":"tool_calls"}]}`)
			} else {
				fmt.Fprintln(w, `data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}`)
			}
			fmt.Fprintln(w, `data: {"choices":[],"usage":{"prompt_tokens":15,"completion_tokens":3}}`)
			fmt.Fprintln(w, "data: [DONE]")
		}))
		sink := &streamEventSink{}
		r := &apiRuntime{host: sink, alive: true, baseURL: srv.URL, model: "fixture", client: srv.Client(), tools: &sandboxTools{root: t.TempDir(), host: sink}}
		got, err := r.Prompt(context.Background(), PromptInput{Text: "check"})
		srv.Close()
		if err != nil {
			t.Fatal(err)
		}
		if loop {
			if !got.Failed || got.StopReason != "tool_limit" || calls.Load() != maxAPIToolSteps {
				t.Fatalf("expected explicit step limit: %+v", got)
			}
		} else if got.Failed || got.InputTokens != 30 || got.OutputTokens != 6 || got.ContextTokens != 18 || got.Text != "done" {
			t.Fatalf("incorrect usage: %+v", got)
		}
		events := strings.Join(sink.events, "\n")
		if !strings.Contains(events, "tool_result") || strings.Contains(events, "/private/") || strings.Contains(events, "tool not available") {
			t.Fatalf("unexpected public events: %s", events)
		}
	}
}

func TestStreamFailureNotReportedAsSuccess(t *testing.T) {
	for _, data := range []string{`data: {"error":{"message":"inference failed"}}`, "data: [DONE]"} {
		if _, err := (&apiRuntime{}).readOpenAISSE(strings.NewReader(data), "", nil); err == nil {
			t.Errorf("expected failure for %s", data)
		}
	}
}
