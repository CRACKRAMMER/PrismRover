package agent

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/prism-rover/prover/apps/daemon/internal/platform"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/store"
)

// Keep user metadata independent of frequently rewritten runtime snapshots.
const deskKey = "workbench.sessions.v1"

type queued struct {
	Role     string                      `json:"role,omitempty"`
	ID       string                      `json:"id"`
	Prompt   protocol.ThreadPromptParams `json:"prompt"`
	Provider string                      `json:"provider"`
	Model    string                      `json:"model"`
	Profile  string                      `json:"profile"`
}
type sessionInfo struct {
	Title   string   `json:"title,omitempty"`
	State   string   `json:"state,omitempty"`
	Removed int64    `json:"removed,omitempty"`
	Queue   []queued `json:"queue,omitempty"`
	Paused  bool     `json:"paused,omitempty"`
	Claim   string   `json:"claim,omitempty"`
}
type deskData struct {
	Sessions  map[string]*sessionInfo `json:"sessions"`
	Retention int                     `json:"retention"`
	Jobs      map[string]*Schedule    `json:"jobs"`
	Power     string                  `json:"power"`
	Version   int64                   `json:"version"`
}
type desk struct {
	sync.Mutex
	deskData
	stopping    bool
	snapshot    []byte
	dirty       bool
	heartbeat   int64
	awake       bool
	powerFailed bool
	retryPower  time.Time
	release     func()
}
type DeskEdit struct {
	Action   string                      `json:"action"`
	ThreadID string                      `json:"threadId"`
	ID       string                      `json:"id"`
	Text     string                      `json:"text"`
	Days     int                         `json:"days"`
	Confirm  bool                        `json:"confirm"`
	Prompt   protocol.ThreadPromptParams `json:"prompt"`
	Job      Schedule                    `json:"job"`
}

func (m *Manager) initDesk(ctx context.Context) error {
	d := &m.desk
	d.Sessions = map[string]*sessionInfo{}
	d.Jobs = map[string]*Schedule{}
	v, err := m.opts.Store.GetMeta(ctx, deskKey)
	if errors.Is(err, store.ErrNotFound) {
		d.snapshot, err = json.Marshal(d.deskData)
		return err
	}
	if err != nil {
		return err
	}
	if err = json.Unmarshal([]byte(v), &d.deskData); err != nil {
		return err
	}
	for _, s := range d.Sessions {
		// Dispatch may already have succeeded before a crash. Never replay blindly.
		if len(s.Queue) > 0 {
			s.Paused = true
			s.Claim = ""
		}
		if s.State == "removing" {
			s.State = ""
		}
	}
	for _, j := range d.Jobs {
		for i, h := range j.History {
			if h.Result == "started" || h.Result == "claimed" {
				j.History[i].Result = "review"
				j.Enabled = false
			}
		}
		if j.Running {
			j.Running = false
			j.Enabled = false
		}
	}
	d.snapshot, err = json.Marshal(d.deskData)
	return err
}
func (m *Manager) deskSnapshot(local, control bool) map[string]any {
	d := &m.desk
	d.Lock()
	defer d.Unlock()
	items := map[string]any{}
	for id, s := range d.Sessions {
		queue := []map[string]any{}
		for _, q := range s.Queue {
			label := ""
			if control {
				label = truncate(q.Prompt.Text, 80)
			}
			queue = append(queue, map[string]any{"id": q.ID, "text": label, "sending": q.ID == s.Claim})
		}
		items[id] = map[string]any{"title": s.Title, "state": s.State, "removed": s.Removed, "queue": queue, "paused": s.Paused}
	}
	jobs := []Schedule{}
	for _, j := range d.Jobs {
		item := *j
		item.History = append([]Execution{}, j.History...)
		if !local {
			item.Text = ""
		}
		jobs = append(jobs, item)
	}
	return map[string]any{"sessions": items, "jobs": jobs, "awake": d.awake, "powerFailed": d.powerFailed, "power": d.Power, "retention": d.Retention, "version": d.Version}
}
func (m *Manager) DeskSnapshot(local, control bool) map[string]any {
	return m.deskSnapshot(local, control)
}

// Called with desk locked. Roll back in-memory edits on storage failure.
func (m *Manager) persistDesk(ctx context.Context, purge string) error {
	return m.writeDesk(ctx, purge, false)
}

// Dispatch and completion already happened. Never roll them back on a transient
// write failure. Keep them as the baseline for edits and retry on the next tick.
func (m *Manager) saveExecution() {
	ctx, cancel := m.storeCtx()
	defer cancel()
	_ = m.writeDesk(ctx, "", true)
}

func (m *Manager) writeDesk(ctx context.Context, purge string, execution bool) error {
	d := &m.desk
	d.Version++
	raw, err := json.Marshal(d.deskData)
	if err == nil {
		err = m.opts.Store.SaveDesk(ctx, deskKey, string(raw), purge)
	}
	if err != nil {
		if execution && raw != nil {
			d.snapshot, d.dirty = raw, true
		} else {
			// Replaying startup recovery here would also clear live claims.
			var previous deskData
			if reload := json.Unmarshal(d.snapshot, &previous); reload != nil {
				return reload
			}
			d.deskData = previous
		}
		return err
	}
	d.snapshot, d.dirty = raw, false
	_, _ = m.opts.Bus.PublishDurable(ctx, "desk", "desk.changed", map[string]any{"version": d.Version})
	return nil
}
func (m *Manager) EditDesk(ctx context.Context, p DeskEdit, local bool) error {
	d := &m.desk
	if local && p.Action == "heartbeat" {
		d.Lock()
		d.heartbeat = time.Now().Unix()
		d.Unlock()
		return nil
	}
	if p.Action == "retention" || p.Action == "power" || strings.HasPrefix(p.Action, "job.") {
		if !local {
			return invalidf("local owner only")
		}
		d.Lock()
		defer d.Unlock()
		switch p.Action {
		case "retention":
			if p.Days != 0 && p.Days != 7 && p.Days != 30 && p.Days != 90 {
				return invalidf("invalid retention")
			}
			d.Retention = p.Days
		case "power":
			switch p.Text {
			case "system", "app", "tasks", "engine":
				d.Power = p.Text
			default:
				return invalidf("invalid power mode")
			}
		default:
			if err := m.editJob(p); err != nil {
				return err
			}
		}
		return m.persistDesk(ctx, "")
	}
	ts, err := m.state(p.ThreadID)
	if err != nil {
		return err
	}
	// Same lock order as question.answer and SendPrompt.
	ts.answerMu.Lock()
	ts.launchMu.Lock()
	d.Lock()
	stop := false
	defer func() {
		d.Unlock()
		ts.launchMu.Unlock()
		ts.answerMu.Unlock()
		if stop {
			_, _ = m.cancelThread(context.Background(), p.ThreadID, p.Action == "interrupt")
		}
	}()
	ts.mu.Lock()
	th := ts.thread
	busy := ts.turnActive || ts.pendingCount > 0
	rt := ts.runtime
	ts.mu.Unlock()
	m.mu.Lock()
	present := m.threads[th.ID] == ts
	m.mu.Unlock()
	if !present {
		return ErrThreadNotFound
	}
	busy = busy || len(m.PendingQuestions(th.ID)) > 0
	s := d.Sessions[th.ID]
	if s == nil {
		s = &sessionInfo{}
	}
	purge := ""
	switch p.Action {
	case "revoke":
		ts.mu.Lock()
		ts.grants = nil
		ts.mu.Unlock()
		return nil
	case "rename":
		name := strings.TrimSpace(p.Text)
		if name == "" || utf8.RuneCountInString(name) > 150 || strings.ContainsAny(name, "\r\n\x00") {
			return invalidf("invalid title")
		}
		s.Title = name
	case "restore":
		if s.State == "removing" {
			return invalidf("waiting for cancellation")
		}
		s.State = ""
		s.Removed = 0
	case "archive", "trash", "purge", "expire", "finish":
		if len(s.Queue) != 0 {
			return invalidf("withdraw or finish queued messages first")
		}
		if th.ViewMode == "raw_cli" && rt != nil && rt.Alive() {
			return invalidf("switch to chat before managing a live terminal")
		}
		switch p.Action {
		case "archive":
			if s.State != "" {
				return invalidf("session state changed")
			}
			s.State = "archived"
			if busy {
				s.State = "archiving"
			}
		case "finish":
			if busy {
				return nil
			}
			if s.State == "archiving" {
				s.State = "archived"
			} else if s.State == "removing" {
				s.State = "trash"
				s.Removed = time.Now().Unix()
			} else {
				return nil
			}
		case "trash":
			if s.State == "trash" || s.State == "removing" {
				return invalidf("session state changed")
			}
			if busy && !p.Confirm {
				return invalidf("confirm stopping active work")
			}
			for _, j := range d.Jobs {
				if j.ThreadID == th.ID && (j.Running || j.Enabled && (!p.Confirm || !local)) {
					return invalidf("pause linked schedules on the host first")
				}
			}
			for _, j := range d.Jobs {
				if j.ThreadID == th.ID {
					j.pause()
				}
			}
			if busy {
				s.State = "removing"
			} else {
				s.State = "trash"
				s.Removed = time.Now().Unix()
			}
		default:
			if s.State != "trash" || busy || s.Removed <= 0 {
				return invalidf("not in trash")
			}
			if p.Action == "expire" {
				if d.Retention == 0 || time.Now().Unix() < s.Removed+int64(d.Retention)*86400 {
					return nil
				}
			} else if !p.Confirm {
				return invalidf("confirm permanent deletion")
			}
			for _, j := range d.Jobs {
				if j.ThreadID == th.ID && j.Running {
					return invalidf("schedule is running")
				}
			}
			for id, j := range d.Jobs {
				if j.ThreadID == th.ID {
					delete(d.Jobs, id)
				}
			}
			if rt != nil {
				_ = rt.Close()
			}
			purge = th.ID
		}
	case "queue", "interrupt", "steer":
		if len(p.Prompt.Text) > 256000 || len(p.Prompt.Attachments) > 40 {
			return invalidf("message too large")
		}
		if err := platform.Current.Validate(p.Prompt.Context, th.WorktreeID, th.ID, roleOf(th)); err != nil {
			return invalidf("%s", err)
		}
		if err := validateSize(p.Prompt); err != nil {
			return err
		}
		if p.Action == "steer" && busy && s.State == "" && s.Claim == "" && len(s.Queue) == 0 && th.ViewMode != "raw_cli" && len(p.Prompt.Attachments) == 0 && p.Prompt.Mode != "plan" && !p.Prompt.GrillMe && strings.TrimSpace(p.Prompt.Text) != "" {
			if pi, ok := rt.(*piRuntime); ok {
				d.Unlock()
				accepted, err := pi.steer(ctx, p.Prompt.Text)
				d.Lock()
				if err != nil {
					return err
				}
				if accepted {
					m.emit(ts, th.TurnCount, "user_message", map[string]any{"text": p.Prompt.Text, "delivery": "steer"})
					return nil
				}
				s = d.Sessions[th.ID]
				if s == nil {
					s = &sessionInfo{}
				}
			}
		}
		if s.State != "" || th.ViewMode == "raw_cli" {
			return invalidf("session not available")
		}
		if strings.TrimSpace(p.Prompt.Text) == "" || len(s.Queue) >= 20 || p.ID == "" || len(p.ID) > 100 {
			return invalidf("invalid or full queue")
		}
		for _, q := range s.Queue {
			if q.ID == p.ID {
				return nil
			}
		}
		p.Prompt.ThreadID = th.ID
		q := queued{th.RoleID, p.ID, p.Prompt, th.Provider, th.Model, th.ProfileID}
		if p.Action == "interrupt" {
			if s.Claim != "" {
				return invalidf("dispatch in progress")
			}
			s.Queue = append([]queued{q}, s.Queue...)
			s.Paused = false
		} else {
			s.Queue = append(s.Queue, q)
		}
	case "withdraw":
		if s.Claim != "" && s.Claim == p.ID {
			return invalidf("already sending")
		}
		for i, q := range s.Queue {
			if q.ID == p.ID {
				s.Queue = append(s.Queue[:i], s.Queue[i+1:]...)
				break
			}
		}
		if len(s.Queue) == 0 {
			s.Paused = false
		}
	case "resume":
		if th.Status == "working" || busy {
			return ErrTurnInProgress
		}
		s.Paused = false
		for i := range s.Queue {
			s.Queue[i].Provider = th.Provider
			s.Queue[i].Model = th.Model
			s.Queue[i].Profile = th.ProfileID
			s.Queue[i].Role = th.RoleID
		}
	default:
		return invalidf("unknown session operation")
	}
	if purge != "" {
		delete(d.Sessions, purge)
	} else {
		d.Sessions[th.ID] = s
	}
	if err = m.persistDesk(ctx, purge); err != nil {
		return err
	}
	if purge != "" {
		m.mu.Lock()
		delete(m.threads, purge)
		m.mu.Unlock()
	}
	stop = busy && (p.Action == "trash" || p.Action == "interrupt")
	return nil
}
func validateSize(p protocol.ThreadPromptParams) error {
	raw, err := json.Marshal(p)
	if err != nil || len(raw) > 1000000 {
		return invalidf("message too large")
	}
	return nil
}
func (m *Manager) checkSession(id string, params protocol.ThreadPromptParams) error {
	m.desk.Lock()
	defer m.desk.Unlock()
	m.mu.Lock()
	exists := m.threads[id] != nil
	m.mu.Unlock()
	if !exists {
		return ErrThreadNotFound
	}
	if s := m.desk.Sessions[id]; s != nil {
		if s.State == "trash" || s.State == "removing" || s.State == "archived" && !params.Scheduled || s.State == "archiving" && !params.Answer {
			return invalidf("session unavailable")
		}
		if len(s.Queue) > 0 && !params.Answer && (s.Paused || params.Claim == "" || params.Claim != s.Claim) {
			return invalidf("queued messages have priority")
		}
	}
	return nil
}
func (m *Manager) drain(ctx context.Context, id string) {
	ts, err := m.state(id)
	if err != nil {
		return
	}
	ts.mu.Lock()
	busy := ts.turnActive || ts.pendingCount > 0
	th := ts.thread
	ts.mu.Unlock()
	if busy || len(m.PendingQuestions(id)) > 0 {
		return
	}
	d := &m.desk
	d.Lock()
	s := d.Sessions[id]
	if s == nil || len(s.Queue) == 0 || s.Paused || s.Claim != "" || s.State != "" {
		d.Unlock()
		return
	}
	q := s.Queue[0]
	if th.ViewMode == "raw_cli" || th.RoleID != q.Role || th.Provider != q.Provider || th.Model != q.Model || th.ProfileID != q.Profile {
		s.Paused = true
		_ = m.persistDesk(ctx, "")
		d.Unlock()
		return
	}
	s.Claim = q.ID
	if m.persistDesk(ctx, "") != nil {
		d.Unlock()
		return
	}
	d.Unlock()
	q.Prompt.Claim = q.ID
	_, err = m.SendPrompt(ctx, q.Prompt)
	d.Lock()
	defer d.Unlock()
	s = d.Sessions[id]
	if s == nil || s.Claim != q.ID {
		return
	}
	s.Claim = ""
	if err == nil {
		s.Queue = s.Queue[1:]
	} else {
		s.Paused = true
	}
	_ = m.persistDesk(ctx, "")
}
func (m *Manager) DeskActive() (queued, planned bool) {
	d := &m.desk
	d.Lock()
	defer d.Unlock()
	return d.active()
}

func (d *desk) active() (queued, planned bool) {
	queued = d.dirty
	for _, s := range d.Sessions {
		if len(s.Queue) > 0 && !s.Paused || s.State == "removing" || s.State == "archiving" {
			queued = true
		}
	}
	for _, j := range d.Jobs {
		if j.Enabled {
			planned = true
		}
		for _, h := range j.History {
			if h.Result == "retry" {
				queued = true
			}
		}
		if j.Running {
			queued = true
		}
	}
	return
}

// PrepareDeskShutdown runs inside the RPC admission barrier. Serialize with
// background claims. Only a replacement host may take over future schedules.
func (m *Manager) PrepareDeskShutdown(upgrade bool, now int64) bool {
	d := &m.desk
	d.Lock()
	defer d.Unlock()
	queued, planned := d.active()
	if queued || planned && !upgrade {
		return false
	}
	for _, j := range d.Jobs {
		if j.Enabled && j.Next <= now+60 {
			return false
		}
	}
	d.stopping = true
	return true
}

func (m *Manager) deskTick(ctx context.Context, now int64) {
	d := &m.desk
	d.Lock()
	if d.stopping {
		d.Unlock()
		return
	}
	if d.dirty {
		m.saveExecution()
	}
	var edits []DeskEdit
	var queues, jobs []string
	for id, s := range d.Sessions {
		if s.State == "trash" && d.Retention > 0 && s.Removed+int64(d.Retention)*86400 <= now {
			edits = append(edits, DeskEdit{Action: "expire", ThreadID: id})
		}
		if s.State == "archiving" || s.State == "removing" {
			edits = append(edits, DeskEdit{Action: "finish", ThreadID: id})
		}
		if len(s.Queue) > 0 && !s.Paused {
			queues = append(queues, id)
		}
	}
	for id, j := range d.Jobs {
		if j.Running {
			continue
		}
		due := j.Enabled && j.Next <= now
		for _, h := range j.History {
			if h.Result == "retry" {
				due = true
			}
		}
		if due {
			jobs = append(jobs, id)
		}
	}
	d.Unlock()
	for _, p := range edits {
		_ = m.EditDesk(ctx, p, true)
	}
	for _, id := range queues {
		m.drain(ctx, id)
	}
	for _, id := range jobs {
		m.launchJob(ctx, id, now)
	}
}
func (m *Manager) RunDesk(ctx context.Context) {
	defer func() {
		if m.desk.release != nil {
			m.desk.release()
		}
	}()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case t := <-ticker.C:
			m.deskTick(ctx, t.Unix())
			m.powerTick(ctx)
		}
	}
}
