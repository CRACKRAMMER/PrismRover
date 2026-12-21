package agent

import (
	"context"
	"strings"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

type Execution struct {
	At       int64  `json:"at"`
	Result   string `json:"result"`
	ThreadID string `json:"threadId,omitempty"`
}
type Schedule struct {
	ID       string      `json:"id"`
	Name     string      `json:"name"`
	ThreadID string      `json:"threadId"`
	Text     string      `json:"text"`
	Every    string      `json:"every"`
	Mode     string      `json:"mode"`
	Next     int64       `json:"next"`
	CatchUp  bool        `json:"catchUp"`
	Enabled  bool        `json:"enabled"`
	Running  bool        `json:"running"`
	History  []Execution `json:"history"`
}

func (j *Schedule) record(at int64, result, id string) {
	j.History = append([]Execution{{at, result, id}}, j.History...)
	if len(j.History) > 60 {
		j.History = j.History[:60]
	}
}
func (j *Schedule) pause() {
	j.Enabled = false
	for i, h := range j.History {
		if h.Result == "retry" {
			j.History[i].Result = "missed"
		}
	}
}
func (j *Schedule) advance() {
	if j.Every == "once" {
		j.Enabled = false
		return
	}
	days := 1
	if j.Every == "weekly" {
		days = 7
	}
	j.Next = time.Unix(j.Next, 0).AddDate(0, 0, days).Unix()
}
func (m *Manager) validateScheduleSource(id string) error {
	ts, err := m.state(id)
	if err != nil {
		return err
	}
	ts.mu.Lock()
	defer ts.mu.Unlock()
	if ts.thread.Provider == "agy" || ts.thread.Policy == PolicyTurbo {
		return invalidf("scheduled runs do not allow agy or turbo mode")
	}
	return nil
}

func (m *Manager) editJob(p DeskEdit) error {
	d := &m.desk
	old := d.Jobs[p.ID]
	if old != nil && old.Running {
		return invalidf("schedule is running")
	}
	if p.Action == "job.save" {
		j := p.Job
		if j.Next <= time.Now().Unix() || j.Next > 4102444800 || strings.TrimSpace(j.Text) == "" || len(j.Text) > 48000 || strings.TrimSpace(j.Name) == "" || len(j.Name) > 240 {
			return invalidf("enter a name, prompt and future date")
		}
		if j.Every != "daily" && j.Every != "weekly" && j.Every != "once" {
			return invalidf("invalid recurrence")
		}
		if j.Mode != "session" && j.Mode != "reuse" && j.Mode != "tree" {
			return invalidf("invalid schedule mode")
		}
		if err := m.validateScheduleSource(j.ThreadID); err != nil {
			return err
		}
		if s := d.Sessions[j.ThreadID]; s != nil && s.State != "" {
			return invalidf("restore session first")
		}
		j.ID = newID("job")
		j.Enabled = true
		j.Running = false
		j.History = nil
		if p.ID != "" {
			if old == nil {
				return invalidf("schedule missing")
			}
			j.ID = p.ID
			j.History = append([]Execution(nil), old.History...)
			for i, h := range j.History {
				if h.Result == "retry" {
					return invalidf("pause pending retries before editing")
				}
				if h.Result == "missed" && (old.Text != j.Text || old.ThreadID != j.ThreadID || old.Mode != j.Mode) {
					j.History[i].Result = "superseded"
				}
			}
		} else if len(d.Jobs) >= 100 {
			return invalidf("schedule limit reached")
		}
		d.Jobs[j.ID] = &j
		return nil
	}
	if old == nil {
		return invalidf("schedule missing")
	}
	if s := d.Sessions[old.ThreadID]; s != nil && (s.State == "trash" || s.State == "removing") && p.Action != "job.delete" {
		return invalidf("restore session first")
	}
	if p.Action == "job.resume" || p.Action == "job.retry" {
		if err := m.validateScheduleSource(old.ThreadID); err != nil {
			return err
		}
	}
	switch p.Action {
	case "job.delete":
		delete(d.Jobs, p.ID)
	case "job.pause":
		old.pause()
	case "job.resume":
		if old.Next <= time.Now().Unix() {
			return invalidf("set a future start time")
		}
		old.Enabled = true
	case "job.retry":
		for i, h := range old.History {
			if h.At == p.Job.Next && h.Result == "missed" {
				old.History[i].Result = "retry"
				return nil
			}
		}
		return invalidf("execution already handled")
	default:
		return invalidf("unknown schedule operation")
	}
	return nil
}

// Persist a claim before any side effect. Do not replay ambiguous claims.
func (m *Manager) launchJob(ctx context.Context, id string, now int64) {
	d := &m.desk
	d.Lock()
	j := d.Jobs[id]
	if d.stopping || j == nil || j.Running {
		d.Unlock()
		return
	}
	if s := d.Sessions[j.ThreadID]; s != nil && (s.State == "removing" || s.State == "trash") {
		d.Unlock()
		return
	}
	retry := false
	at := int64(0)
	for i, h := range j.History {
		if h.Result == "retry" {
			at = h.At
			retry = true
			j.History[i].Result = "claimed"
			break
		}
	}
	if at == 0 {
		if !j.Enabled || j.Next > now {
			d.Unlock()
			return
		}
		for j.Enabled && j.Next <= now {
			at = j.Next
			j.advance()
			if at < now-60 && (!j.CatchUp || j.Enabled && j.Next <= now) {
				j.record(at, "missed", "")
				at = 0
			}
		}
	}
	j.Running = at != 0
	if j.Running && !retry {
		j.record(at, "claimed", "")
	}
	if m.persistDesk(ctx, "") != nil || at == 0 {
		d.Unlock()
		return
	}
	job := *j
	d.Unlock()
	result, tid := m.runJob(ctx, job, at)
	d.Lock()
	defer d.Unlock()
	j = d.Jobs[id]
	if j != nil {
		// A fast turn may already have finished before runJob returned.
		for i, h := range j.History {
			if h.At == at && h.Result == "claimed" {
				j.Running = result == "started"
				j.History[i] = Execution{at, result, tid}
				m.saveExecution()
				return
			}
		}
	}
}
func (m *Manager) runJob(ctx context.Context, j Schedule, at int64) (string, string) {
	ts, err := m.state(j.ThreadID)
	if err != nil {
		return "unavailable", ""
	}
	ts.mu.Lock()
	th := ts.thread
	ts.mu.Unlock()
	if th.Provider == "agy" || th.Policy == PolicyTurbo {
		return "policy", ""
	}
	if j.Mode != "tree" {
		m.mu.Lock()
		states := make([]*threadState, 0, len(m.threads))
		for _, s := range m.threads {
			states = append(states, s)
		}
		m.mu.Unlock()
		for _, s := range states {
			s.mu.Lock()
			t := s.thread
			busy := s.turnActive || s.pendingCount > 0 || t.ViewMode == "raw_cli"
			s.mu.Unlock()
			if t.WorktreeID == th.WorktreeID && (busy || len(m.PendingQuestions(t.ID)) > 0) {
				return "busy", ""
			}
		}
	}
	target := th.ID
	if j.Mode != "reuse" {
		tree := th.WorktreeID
		if j.Mode == "tree" {
			creator, ok := m.opts.Checkpoints.(interface {
				CreateWorktree(context.Context, protocol.WorktreeCreateParams) (protocol.WorktreeCreateResult, error)
			})
			if !ok {
				return "unavailable", ""
			}
			info, err := m.resolveWorktree(ctx, tree)
			if err != nil {
				return "unavailable", ""
			}
			no := false
			created, err := creator.CreateWorktree(ctx, protocol.WorktreeCreateParams{RepoID: th.RepoID, Branch: "rover/" + newID("job"), BaseBranch: info.Worktree.Branch, RunSetupCommands: &no, Isolated: true})
			if err != nil {
				return "tree_error", ""
			}
			tree = created.Worktree.ID
		}
		created, err := m.CreateThread(ctx, protocol.ThreadCreateParams{WorktreeID: tree, Title: j.Name, Provider: th.Provider, RoleID: th.RoleID, Model: th.Model, Policy: th.Policy, ReasoningEffort: th.ReasoningEffort, ProfileID: th.ProfileID})
		if err != nil {
			return "unavailable", ""
		}
		target = created.ID
	}
	if _, err = m.SendPrompt(ctx, protocol.ThreadPromptParams{ThreadID: target, Text: j.Text, Scheduled: true, ScheduleID: j.ID, ScheduleAt: at}); err != nil {
		return "rejected", target
	}
	return "started", target
}

func (m *Manager) finishSchedule(id string, at int64, result, thread string) {
	m.desk.Lock()
	defer m.desk.Unlock()
	j := m.desk.Jobs[id]
	if j == nil {
		return
	}
	for i, h := range j.History {
		if h.At == at && (h.Result == "started" || h.Result == "claimed") {
			j.Running = false
			j.History[i] = Execution{at, result, thread}
			m.saveExecution()
			return
		}
	}
}
