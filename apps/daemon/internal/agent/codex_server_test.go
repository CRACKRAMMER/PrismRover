package agent

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

type codexEventSink struct {
	runtimeHost
	lines []string
}

func (s *codexEventSink) EmitEvent(kind string, payload any) {
	b, _ := json.Marshal(payload)
	s.lines = append(s.lines, kind+" "+string(b))
}

func TestCodexOutputBoundaries(t *testing.T) {
	sink := &codexEventSink{}
	p := codexProgress{host: sink, turn: "turn", started: map[string]time.Time{}, streams: map[string]bool{}}
	var res TurnResult
	for _, item := range []string{
		`{"type":"userMessage","id":"u","text":"Handoff Context"}`,
		`{"type":"reasoning","id":"r","summary":["Checking project"],"content":["PRIVATE"]}`,
		`{"type":"agentMessage","id":"p","phase":"commentary","text":"Looking at the README"}`,
		`{"type":"commandExecution","id":"c","command":"cat README.md","status":"completed","aggregatedOutput":"# Demo"}`,
		`{"type":"fileChange","id":"d","changes":[{"path":"README.md","diff":"+OK"}],"status":"completed"}`,
	} {
		var f codexFrame
		if err := json.Unmarshal([]byte(item), &f.Params.Item); err != nil {
			t.Fatal(err)
		}
		for _, method := range []string{"item/started", "item/completed"} {
			f.Method = method
			p.apply(f, &res)
		}
	}
	if res.Text != "" {
		t.Fatalf("non-answer promoted to reply: %q", res.Text)
	}
	var f codexFrame
	f.Method = "item/completed"
	f.Params.Item = codexItem{ID: "a", Type: "agentMessage", Phase: "final_answer", Text: "**Done.**"}
	p.apply(f, &res)
	log := strings.Join(sink.lines, "\n")
	if strings.Contains(log, "PRIVATE") || strings.Contains(log, "Handoff") || !strings.Contains(log, "Checking project") || !strings.Contains(log, "Looking at the README") || !strings.Contains(log, "+OK") || strings.Count(log, "tool_call ") != 2 || strings.Count(log, "tool_result ") != 2 || res.Text != "**Done.**" {
		t.Fatal(log, res.Text)
	}
}

func TestCodexStartupDeadlineDoesNotSubmit(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix socket adapter")
	}
	dir := t.TempDir()
	stub := filepath.Join(dir, "slow-start")
	if err := os.WriteFile(stub, []byte("#!/bin/sh\nexec sleep 10\n"), 0700); err != nil {
		t.Fatal(err)
	}
	r := codexServer{cfg: ProviderConfig{Command: stub}, spec: runtimeSpec{Cwd: dir}}
	ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()
	err := r.Start(ctx)
	if !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "before the message was submitted") || r.thread != "" {
		t.Fatal(err)
	}
	if _, err = os.Stat(r.dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("startup left a socket directory")
	}
}

func TestExplicitPlanBoundaries(t *testing.T) {
	for _, text := range []string{"[Mode: Plan only] Working...", "What should we build?", "<proposed_plan>partial", "<proposed_plan> </proposed_plan>", "<proposed_plan>prover-question</proposed_plan>", "Example: <proposed_plan>demo</proposed_plan>"} {
		if _, ok := explicitPlan(text); ok {
			t.Errorf("unexpected plan: %q", text)
		}
	}
	if text, ok := explicitPlan(" <proposed_plan>\n## Steps\n- Verify\n</proposed_plan>\n"); !ok || text != "## Steps\n- Verify" {
		t.Errorf("missing plan body: %q", text)
	}
}

func TestCodexPlanEvents(t *testing.T) {
	sink := &codexEventSink{}
	p := codexProgress{host: sink}
	var res TurnResult
	var f codexFrame
	f.Method = "turn/plan/updated"
	p.apply(f, &res)
	if len(sink.lines) > 0 {
		t.Fatal("empty plan was published")
	}
	if err := json.Unmarshal([]byte(`{"plan":[{"step":"Read","status":"completed"},{"step":"Write","status":"inProgress"},{"step":"Verify","status":"pending"},{"step":" "}]}`), &f.Params); err != nil {
		t.Fatal(err)
	}
	p.apply(f, &res)
	if len(sink.lines) != 1 || !strings.HasPrefix(sink.lines[0], "plan ") || res.Text != "" {
		t.Fatalf("plan isolation: %+v %+v", sink.lines, res)
	}
	var event struct {
		Steps []struct{ Title, Status string }
	}
	if err := json.Unmarshal([]byte(strings.TrimPrefix(sink.lines[0], "plan ")), &event); err != nil || len(event.Steps) != 3 || event.Steps[0].Status != "done" || event.Steps[1].Status != "in_progress" || event.Steps[2].Status != "pending" || event.Steps[2].Title != "Verify" {
		t.Fatalf("unexpected steps: %+v %v", event, err)
	}
}
