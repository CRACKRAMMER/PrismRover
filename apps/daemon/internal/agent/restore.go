package agent

import (
	"context"
	"fmt"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

// Restore forks a fresh conversation at the selected checkpoint. A provider
// session may still remember later turns, so it must never back the fork.
func (m *Manager) Restore(ctx context.Context, cp protocol.Checkpoint, fork bool, apply func() (protocol.CheckpointRollbackResult, error)) (protocol.CheckpointRollbackResult, error) {
	m.restoreMu.Lock()
	defer m.restoreMu.Unlock()
	var empty protocol.CheckpointRollbackResult
	m.mu.Lock()
	var threads []*threadState
	for _, ts := range m.threads {
		threads = append(threads, ts)
	}
	m.mu.Unlock()
	for _, ts := range threads {
		ts.mu.Lock()
		same := ts.thread.WorktreeID == cp.WorktreeID
		active := ts.turnActive || ts.pendingCount != 0
		id := ts.thread.ID
		ts.mu.Unlock()
		if same && (active || len(m.PendingQuestions(id)) != 0) {
			return empty, ErrTurnInProgress
		}
	}
	if !fork {
		return apply()
	}
	ts, err := m.state(cp.ThreadID)
	if err != nil {
		return empty, err
	}
	ts.mu.Lock()
	th := ts.thread
	ts.mu.Unlock()
	if th.WorktreeID != cp.WorktreeID {
		return empty, invalidf("checkpoint worktree mismatch")
	}
	var events []protocol.ThreadEvent
	var cursor int64
	for {
		page, err := m.opts.Store.ListThreadEvents(ctx, th.ID, cursor, 500)
		if err != nil {
			return empty, err
		}
		for _, ev := range page {
			if ev.Turn <= cp.Turn && (ev.Kind == "user_message" || ev.Kind == "assistant_message") {
				events = append(events, ev)
			}
			cursor = ev.EventID
		}
		if len(page) < 500 {
			break
		}
		if len(events) > 200 {
			events = events[len(events)-200:]
		}
	}
	res, err := apply()
	if err != nil {
		return res, err
	}
	// Continue recording the restoration even if the requesting device disconnects.
	save, cancel := m.storeCtx()
	defer cancel()
	wt, _ := m.resolveWorktree(save, th.WorktreeID)
	th.TurnCount = cp.Turn
	summary := buildPortableHandoffSummary(th, wt, events, &cp, th.Provider, th.Model, "Continue from this restored checkpoint only.", "", nil)
	th.ID = newID("th")
	th.Title = fmt.Sprintf("%s · ↩ %d", th.Title, cp.Turn)
	th.PTYSessionID = ""
	th.CodexThreadID = ""
	th.Status = "idle"
	th.TurnCount = 0
	th.InputTokens = 0
	th.OutputTokens = 0
	th.CreatedAt = nowUTC()
	th.UpdatedAt = th.CreatedAt
	if err = m.opts.Store.SetMeta(save, "restored."+th.ID, summary); err == nil {
		err = m.opts.Store.UpsertThread(save, th)
	}
	if err != nil {
		return res, fmt.Errorf("files restored, backup %s, conversation fork failed: %w", res.BackupRef, err)
	}
	child := &threadState{thread: th, allowRules: make(map[string]bool), hookToken: newID("hk"), pendingHandoff: summary}
	m.mu.Lock()
	m.threads[th.ID] = child
	m.mu.Unlock()
	m.emit(child, 0, "system", map[string]any{"message": fmt.Sprintf("Restored turn %d · %s · %s", cp.Turn, cp.ThreadID, res.BackupRef)})
	res.RestoredThread = &th
	return res, nil
}
