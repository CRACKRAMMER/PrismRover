package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

var (
	ErrQuestionNotFound = errors.New("question not found")
	ErrQuestionResolved = errors.New("question already resolved")
)

type pendingQuestion struct {
	mode string
	turn int
	done chan struct{}
	req  protocol.QuestionRequest
	ts   *threadState
	wait chan questionResolution // nil for turn-based non-blocking !grill-me questions
}

type questionResolution struct {
	req       protocol.QuestionRequest
	cancelled bool
}

// AskQuestion publishes a pending interactive QuestionRequest for threadID and
// blocks until AnswerQuestion is called or ctx is cancelled (used by blocking
// tool hooks such as Claude Code AskUserQuestion).
func (m *Manager) AskQuestion(ctx context.Context, threadID string, req protocol.QuestionRequest) (protocol.QuestionRequest, error) {
	ts, err := m.state(threadID)
	if err != nil {
		return protocol.QuestionRequest{}, err
	}
	pq := m.registerQuestion(ts, req, true)
	select {
	case res := <-pq.wait:
		return res.req, nil
	case <-ctx.Done():
		if q, ok := m.resolveQuestionLocked(pq.req.ID, nil, true); ok {
			return q, ctx.Err()
		}
		res := <-pq.wait
		return res.req, nil
	}
}

// publishTurnQuestion registers a non-blocking interactive question emitted at
// the end of a turn (e.g., !grill-me structured prover-question block). When the
// user answers via question.answer, AnswerQuestion dispatches the formatted
// response as the next user prompt turn automatically.
func (m *Manager) publishTurnQuestion(ts *threadState, req protocol.QuestionRequest) protocol.QuestionRequest {
	pq := m.registerQuestion(ts, req, false)
	return pq.req
}

func (m *Manager) registerQuestion(ts *threadState, req protocol.QuestionRequest, blocking bool) *pendingQuestion {
	ts.mu.Lock()
	th := ts.thread
	mode, done := ts.currentMode, ts.turnDone
	ts.mu.Unlock()

	if req.ID == "" {
		req.ID = newID("q")
	}
	req.ThreadID = th.ID
	req.WorktreeID = th.WorktreeID
	req.NodeID = m.opts.NodeID
	if req.Source == "" {
		req.Source = "grill_me"
	}
	if req.StepIndex <= 0 {
		req.StepIndex = 1
	}
	for i := range req.Questions {
		if req.Questions[i].ID == "" {
			req.Questions[i].ID = fmt.Sprintf("q%d", i+1)
		}
		for j := range req.Questions[i].Options {
			if req.Questions[i].Options[j].ID == "" {
				req.Questions[i].Options[j].ID = fmt.Sprintf("opt%d", j+1)
			}
		}
	}
	req.Status = "pending"
	req.CreatedAt = nowUTC()

	pq := &pendingQuestion{req: req, ts: ts, turn: th.TurnCount, mode: mode, done: done}
	if blocking {
		pq.wait = make(chan questionResolution, 1)
	}

	m.mu.Lock()
	m.questions[req.ID] = pq
	m.mu.Unlock()

	pctx, pcancel := m.storeCtx()
	_, _ = m.opts.Bus.PublishDurable(pctx, "thread:"+th.ID, protocol.EventQuestionRequested, protocol.QuestionNotification{Question: req})
	pcancel()
	m.emit(ts, ts.currentTurn(), "question_requested", map[string]any{"question": req})
	return pq
}

// PendingQuestions returns all active pending interactive questions for threadID.
func (m *Manager) PendingQuestions(threadID string) []protocol.QuestionRequest {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]protocol.QuestionRequest, 0)
	for _, pq := range m.questions {
		if threadID == "" || pq.req.ThreadID == threadID {
			out = append(out, pq.req)
		}
	}
	return out
}

// AnswerQuestion resolves a pending interactive QuestionRequest. For blocking
// tool hooks, it unblocks the waiter; for non-blocking !grill-me turns, it
// formats the selected answers and dispatches the follow-up turn automatically.
func (m *Manager) AnswerQuestion(ctx context.Context, params protocol.QuestionAnswerParams) (protocol.QuestionRequest, error) {
	if strings.TrimSpace(params.QuestionID) == "" {
		return protocol.QuestionRequest{}, invalidf("questionId is required")
	}

	m.mu.Lock()
	pq, ok := m.questions[params.QuestionID]
	if !ok {
		_, done := m.finishedQuestions[params.QuestionID]
		m.mu.Unlock()
		if done {
			return protocol.QuestionRequest{}, fmt.Errorf("%w: %s", ErrQuestionResolved, params.QuestionID)
		}
		return protocol.QuestionRequest{}, fmt.Errorf("%w: %s", ErrQuestionNotFound, params.QuestionID)
	}
	m.mu.Unlock()
	if pq.wait == nil && !params.Cancelled && pq.done != nil {
		select {
		case <-pq.done:
		case <-ctx.Done():
			return protocol.QuestionRequest{}, ctx.Err()
		}
	}
	pq.ts.answerMu.Lock()
	defer pq.ts.answerMu.Unlock()
	m.mu.Lock()
	if m.questions[params.QuestionID] != pq {
		m.mu.Unlock()
		return protocol.QuestionRequest{}, ErrQuestionResolved
	}
	if pq.wait == nil && !params.Cancelled {
		m.mu.Unlock()
		reply := formatQuestionAnswers(pq.req, params.Answers)
		if reply == "" {
			return protocol.QuestionRequest{}, invalidf("answer is empty")
		}
		if pq.ts.currentTurn() != pq.turn {
			return protocol.QuestionRequest{}, invalidf("question belongs to an earlier turn")
		}
		if _, err := m.SendPrompt(ctx, protocol.ThreadPromptParams{ThreadID: pq.req.ThreadID, Text: reply, Mode: pq.mode, Answer: true}); err != nil {
			return protocol.QuestionRequest{}, err
		}
		m.mu.Lock()
	}
	delete(m.questions, params.QuestionID)
	m.finishedQuestions[params.QuestionID] = struct{}{}
	m.mu.Unlock()

	req := pq.req
	if params.Cancelled {
		req.Status = "cancelled"
	} else {
		req.Status = "answered"
		req.Answers = params.Answers
	}
	req.AnsweredAt = nowUTC()

	pctx, pcancel := m.storeCtx()
	_, _ = m.opts.Bus.PublishDurable(pctx, "thread:"+req.ThreadID, protocol.EventQuestionResolved, protocol.QuestionNotification{Question: req})
	pcancel()
	m.emit(pq.ts, pq.turn, "question_resolved", map[string]any{"question": req})

	if pq.wait != nil {
		pq.wait <- questionResolution{req: req, cancelled: params.Cancelled}
		return req, nil
	}

	return req, nil
}

func (m *Manager) resolveQuestionLocked(id string, answers map[string][]string, cancelled bool) (protocol.QuestionRequest, bool) {
	m.mu.Lock()
	pq, ok := m.questions[id]
	if ok {
		delete(m.questions, id)
		m.finishedQuestions[id] = struct{}{}
	}
	m.mu.Unlock()
	if !ok {
		return protocol.QuestionRequest{}, false
	}
	req := pq.req
	if cancelled {
		req.Status = "cancelled"
	} else {
		req.Status = "answered"
		req.Answers = answers
	}
	req.AnsweredAt = nowUTC()
	pctx, pcancel := m.storeCtx()
	_, _ = m.opts.Bus.PublishDurable(pctx, "thread:"+req.ThreadID, protocol.EventQuestionResolved, protocol.QuestionNotification{Question: req})
	pcancel()
	m.emit(pq.ts, pq.turn, "question_resolved", map[string]any{"question": req})
	if pq.wait != nil {
		pq.wait <- questionResolution{req: req, cancelled: cancelled}
	}
	return req, true
}

func (m *Manager) cancelPendingQuestions(ts *threadState) {
	m.mu.Lock()
	var ids []string
	for id, pq := range m.questions {
		if ts == nil || pq.ts == ts {
			ids = append(ids, id)
		}
	}
	m.mu.Unlock()
	for _, id := range ids {
		m.resolveQuestionLocked(id, nil, true)
	}
}

func formatQuestionAnswers(req protocol.QuestionRequest, answers map[string][]string) string {
	var b strings.Builder
	for i, q := range req.Questions {
		vals := answers[q.ID]
		if len(vals) == 0 {
			continue
		}
		if b.Len() > 0 {
			b.WriteString("\n")
		}
		fmt.Fprintf(&b, "Q%d (%s): %s", i+1, q.Prompt, strings.Join(vals, "; "))
	}
	return strings.TrimSpace(b.String())
}

// ParseStructuredQuestion extracts a fenced ```prover-question ... ``` JSON
// block from an assistant response (emitted during !grill-me interviews).
var proverQuestionBlockRE = regexp.MustCompile("(?s)```prover-question\\s*\\n(\\{.*?\\})\\s*```")

func ParseStructuredQuestion(text string) (*protocol.QuestionRequest, bool) {
	m := proverQuestionBlockRE.FindStringSubmatch(text)
	if len(m) != 2 {
		return nil, false
	}
	var raw struct {
		Title      string                  `json:"title"`
		StepIndex  int                     `json:"stepIndex"`
		TotalSteps int                     `json:"totalSteps"`
		Questions  []protocol.QuestionItem `json:"questions"`
		// Single-question shorthand support:
		Prompt      string                    `json:"prompt"`
		Context     string                    `json:"context"`
		MultiSelect bool                      `json:"multiSelect"`
		Options     []protocol.QuestionOption `json:"options"`
		AllowCustom *bool                     `json:"allowCustom"`
	}
	if err := json.Unmarshal([]byte(m[1]), &raw); err != nil {
		return nil, false
	}
	items := raw.Questions
	if len(items) == 0 && strings.TrimSpace(raw.Prompt) != "" && len(raw.Options) > 0 {
		allowCustom := true
		if raw.AllowCustom != nil {
			allowCustom = *raw.AllowCustom
		}
		items = []protocol.QuestionItem{
			{
				ID:          "q1",
				Prompt:      strings.TrimSpace(raw.Prompt),
				Context:     strings.TrimSpace(raw.Context),
				MultiSelect: raw.MultiSelect,
				Options:     raw.Options,
				AllowCustom: allowCustom,
			},
		}
	}
	if len(items) == 0 {
		return nil, false
	}
	return &protocol.QuestionRequest{
		Source:     "grill_me",
		Title:      raw.Title,
		StepIndex:  raw.StepIndex,
		TotalSteps: raw.TotalSteps,
		Questions:  items,
	}, true
}
