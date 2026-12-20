package agent

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

// Access modes / permission policies (3-tier).
// Canonical names: request_review | auto | turbo.
// Legacy aliases (supervised | auto_edit | full_access) are transparently
// normalized so existing SQLite threads and prover.yaml configs keep working.
const (
	PolicyRequestReview = "request_review"
	PolicyAuto          = "auto"
	PolicyTurbo         = "turbo"

	// Legacy policy aliases preserved for backward compatibility.
	PolicySupervised = "supervised"
	PolicyAutoEdit   = "auto_edit"
	PolicyFullAccess = "full_access"
)

// Permission action kinds.
const (
	ActionShell      = "shell"
	ActionFileWrite  = "file_write"
	ActionFileDelete = "file_delete"
	ActionMCPTool    = "mcp_tool"
	ActionGitPush    = "git_push"
	ActionOther      = "other"
)

// Permission decisions.
const (
	DecisionAllowOnce   = "allow_once"
	DecisionAllowAlways = "allow_always"
	DecisionDeny        = "deny"
)

// Tool sources.
const (
	SourceACP    = "acp"
	SourceMCP    = "mcp"
	SourceNative = "native"
)

// NormalizePolicy maps canonical and legacy policy names to their canonical form:
// request_review | auto | turbo. Returns "" for unknown values.
func NormalizePolicy(p string) string {
	switch strings.ToLower(strings.TrimSpace(p)) {
	case PolicyRequestReview, PolicySupervised:
		return PolicyRequestReview
	case PolicyAuto, PolicyAutoEdit:
		return PolicyAuto
	case PolicyTurbo, PolicyFullAccess:
		return PolicyTurbo
	default:
		return ""
	}
}

// ValidPolicy reports whether p is a known canonical or legacy permission policy.
func ValidPolicy(p string) bool {
	return NormalizePolicy(p) != ""
}

// ValidDecision reports whether d is a known permission decision.
func ValidDecision(d string) bool {
	switch d {
	case DecisionAllowOnce, DecisionAllowAlways, DecisionDeny:
		return true
	}
	return false
}

func normalizeActionKind(k string) string {
	switch k {
	case ActionShell, ActionFileWrite, ActionFileDelete, ActionMCPTool, ActionGitPush, ActionOther:
		return k
	}
	return ActionOther
}

// IsGated reports whether actionKind requires interactive approval under policy.
//
//   - request_review (supervised): gates shell, file_write, file_delete, mcp_tool, git_push
//   - auto (auto_edit):            auto-allows file_write; gates shell, file_delete, mcp_tool, git_push
//   - turbo (full_access):         auto-allows everything
func IsGated(policy, actionKind string) bool {
	switch NormalizePolicy(policy) {
	case PolicyTurbo:
		return false
	case PolicyAuto:
		switch actionKind {
		case ActionShell, ActionFileDelete, ActionMCPTool, ActionGitPush:
			return true
		}
		return false
	default: // request_review (and unknown policies fail closed)
		switch actionKind {
		case ActionShell, ActionFileWrite, ActionFileDelete, ActionMCPTool, ActionGitPush:
			return true
		}
		return false
	}
}

var safeReadOnlyShellRE = regexp.MustCompile(`^(?:git\s+(?:status|diff|log|branch|show|rev-parse|ls-files)\b|ls\b|pwd\b|cat\b|head\b|tail\b|wc\b|rg\b|grep\b|find\b)`)

// isSafeAutoCommand reports whether a shell command is strictly read-only and has
// no shell chaining/redirection operators so it may auto-run under PolicyAuto.
func isSafeAutoCommand(cmd string) bool {
	trimmed := strings.TrimSpace(cmd)
	if trimmed == "" {
		return false
	}
	if strings.ContainsAny(trimmed, ";|&><`$") {
		return false
	}
	return safeReadOnlyShellRE.MatchString(trimmed)
}

// isAskGated evaluates policy gating using both actionKind and command safety.
func isAskGated(policy string, ask PermissionAsk) bool {
	if !IsGated(policy, ask.ActionKind) {
		return false
	}
	if NormalizePolicy(policy) == PolicyAuto && ask.ActionKind == ActionShell && isSafeAutoCommand(ask.Command) {
		return false
	}
	return true
}

// PermissionAsk describes an action an agent wants to perform.
type PermissionAsk struct {
	Force, Single bool
	grantScope    string
	ActionKind    string
	Title         string
	Description   string
	Command       string
	FilePath      string
	DiffPreview   string
	ToolName      string
	Source        string
}

func (a *PermissionAsk) normalize() {
	a.ActionKind = normalizeActionKind(a.ActionKind)
	switch a.Source {
	case SourceACP, SourceMCP, SourceNative:
	default:
		a.Source = SourceNative
	}
	if strings.TrimSpace(a.Title) == "" {
		switch {
		case a.Command != "":
			a.Title = "Run command: " + truncate(a.Command, 120)
		case a.FilePath != "":
			a.Title = strings.ReplaceAll(a.ActionKind, "_", " ") + ": " + a.FilePath
		case a.ToolName != "":
			a.Title = "Use tool " + a.ToolName
		default:
			a.Title = "Agent requests permission (" + a.ActionKind + ")"
		}
	}
	a.Title = truncate(a.Title, 240)
	a.DiffPreview = truncate(a.DiffPreview, 16*1024)
	a.Description = truncate(a.Description, 8*1024)
}

// Verdict is the outcome of a permission check.
type Verdict struct {
	Decision string
	Reason   string
	// Automatic is true when the policy or a cached allow_always rule decided
	// without asking a human.
	Automatic bool
	// Permission is the persisted request (nil for automatic verdicts).
	Permission *protocol.PermissionRequest
}

// Allowed reports whether the verdict permits the action.
func (v Verdict) Allowed() bool {
	return v.Decision == DecisionAllowOnce || v.Decision == DecisionAllowAlways
}

var subcommandRE = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_-]*$`)

// RuleKey derives the allow_always rule key ("same kind" scope) for an ask:
// actionKind + tool name, or actionKind + command prefix (binary + subcommand).
func RuleKey(a PermissionAsk) string {
	if a.grantScope != "" {
		return a.grantScope
	}
	kind := normalizeActionKind(a.ActionKind)
	if a.ToolName != "" {
		return kind + "|tool:" + strings.ToLower(a.ToolName)
	}
	if cmd := strings.TrimSpace(a.Command); cmd != "" {
		fields := strings.Fields(cmd)
		// Skip leading env assignments (FOO=bar cmd ...).
		for len(fields) > 1 && strings.Contains(fields[0], "=") && !strings.HasPrefix(fields[0], "-") {
			fields = fields[1:]
		}
		key := fields[0]
		if len(fields) > 1 && subcommandRE.MatchString(fields[1]) {
			key += " " + fields[1]
		}
		return kind + "|cmd:" + key
	}
	return kind + "|*"
}

var gitPushRE = regexp.MustCompile(`\bgit\s+(?:-[^\s]+\s+)*push\b`)

// classifyCommand maps a shell command to an action kind.
func classifyCommand(cmd string) string {
	if gitPushRE.MatchString(cmd) {
		return ActionGitPush
	}
	return ActionShell
}

type pendingPermission struct {
	force, single bool
	perm          protocol.PermissionRequest
	ts            *threadState
	ruleKey       string
	ch            chan resolution
}

type resolution struct {
	perm     protocol.PermissionRequest
	decision string
	reason   string
}

// Authorize runs the 3-tier permission interceptor for threadID. Non-gated actions
// (or ones matching a cached allow_always rule) return immediately. Gated actions
// are persisted as a pending PermissionRequest, the thread is marked blocked,
// permission.requested + thread.event + node.alert are published, and the call
// blocks until ResolvePermission is invoked from any client (or ctx is done, which
// resolves the request as deny).
func (m *Manager) Authorize(ctx context.Context, threadID string, ask PermissionAsk) (Verdict, error) {
	ts, err := m.state(threadID)
	if err != nil {
		return Verdict{Decision: DecisionDeny, Reason: err.Error()}, err
	}
	return m.authorize(ctx, ts, ask)
}

func (m *Manager) authorize(ctx context.Context, ts *threadState, ask PermissionAsk) (Verdict, error) {
	ask.normalize()
	key := RuleKey(ask)

	ts.mu.Lock()
	policy := ts.thread.Policy
	cached := ts.allowRules[key]
	th := ts.thread
	ts.mu.Unlock()

	if !ask.Force && !isAskGated(policy, ask) {
		return Verdict{Decision: DecisionAllowOnce, Reason: "auto-approved by " + policy + " policy", Automatic: true}, nil
	}
	if cached && !ask.Single {
		return Verdict{Decision: DecisionAllowAlways, Reason: "matched allow_always rule " + key, Automatic: true}, nil
	}

	perm := protocol.PermissionRequest{Single: ask.Single,
		ID:          newID("perm"),
		ThreadID:    th.ID,
		WorktreeID:  th.WorktreeID,
		NodeID:      m.opts.NodeID,
		ActionKind:  ask.ActionKind,
		Title:       ask.Title,
		Description: ask.Description,
		Command:     ask.Command,
		FilePath:    ask.FilePath,
		DiffPreview: ask.DiffPreview,
		ToolName:    ask.ToolName,
		Source:      ask.Source,
		Status:      "pending",
		CreatedAt:   nowUTC(),
	}
	pp := &pendingPermission{force: ask.Force, single: ask.Single, perm: perm, ts: ts, ruleKey: key, ch: make(chan resolution, 1)}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return Verdict{Decision: DecisionDeny, Reason: "agent manager closed"}, ErrClosed
	}
	m.pending[perm.ID] = pp
	m.mu.Unlock()

	sctx, cancel := m.storeCtx()
	err := m.opts.Store.UpsertPermission(sctx, perm)
	cancel()
	if err != nil {
		m.mu.Lock()
		delete(m.pending, perm.ID)
		m.mu.Unlock()
		return Verdict{Decision: DecisionDeny, Reason: "persist permission failed"}, fmt.Errorf("persist permission: %w", err)
	}

	ts.mu.Lock()
	ts.pendingCount++
	ts.mu.Unlock()
	m.setStatus(ts, "blocked", "awaiting approval: "+perm.Title)

	stream := "thread:" + th.ID
	pctx, pcancel := m.storeCtx()
	if _, err := m.opts.Bus.PublishDurable(pctx, stream, protocol.EventPermissionRequested, protocol.PermissionNotification{Permission: perm}); err != nil {
		m.logf("agent: publish permission.requested %s: %v", perm.ID, err)
	}
	pcancel()
	m.emit(ts, ts.currentTurn(), "permission_requested", map[string]any{"permission": perm})
	alert := protocol.NodeAlert{
		ID:           newID("alert"),
		NodeID:       m.opts.NodeID,
		Severity:     "warning",
		Title:        "Approval required · " + th.Title,
		Message:      perm.Title,
		ThreadID:     th.ID,
		PermissionID: perm.ID,
		CreatedAt:    nowUTC(),
	}
	actx, acancel := m.storeCtx()
	if _, err := m.opts.Bus.PublishDurable(actx, "node:"+m.opts.NodeID, protocol.EventNodeAlert, protocol.NodeAlertNotification{Alert: alert}); err != nil {
		m.logf("agent: publish node.alert %s: %v", alert.ID, err)
	}
	acancel()

	select {
	case res := <-pp.ch:
		p := res.perm
		return Verdict{Decision: res.decision, Reason: res.reason, Permission: &p}, nil
	case <-ctx.Done():
		reason := "request cancelled before resolution: " + ctx.Err().Error()
		if !m.takePending(perm.ID, pp) {
			// Raced with a concurrent resolution; honour it.
			res := <-pp.ch
			rp := res.perm
			return Verdict{Decision: res.decision, Reason: res.reason, Permission: &rp}, nil
		}
		p := m.finish(pp, DecisionDeny, reason)
		// Drain our own resolution message.
		<-pp.ch
		return Verdict{Decision: DecisionDeny, Reason: reason, Permission: &p}, ctx.Err()
	}
}

// ResolvePermission resolves a pending permission request from any client
// (desktop, web or Android). It persists the decision, publishes
// permission.resolved + thread.event, caches allow_always rules, restores the
// thread's working status, and unblocks the waiting agent goroutine.
func (m *Manager) ResolvePermission(ctx context.Context, permissionID, decision, reason string) (protocol.PermissionRequest, error) {
	if strings.TrimSpace(permissionID) == "" {
		return protocol.PermissionRequest{}, invalidf("permissionId is required")
	}
	if !ValidDecision(decision) {
		return protocol.PermissionRequest{}, invalidf("unknown decision %q (want allow_once | allow_always | deny)", decision)
	}
	if err := ctx.Err(); err != nil {
		return protocol.PermissionRequest{}, err
	}
	return m.resolve(permissionID, decision, reason)
}

// takePending atomically removes pp from the live pending table if it is still there.
func (m *Manager) takePending(id string, pp *pendingPermission) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if cur, ok := m.pending[id]; ok && cur == pp {
		delete(m.pending, id)
		m.finished[id] = struct{}{}
		return true
	}
	return false
}

func (m *Manager) resolve(permissionID, decision, reason string) (protocol.PermissionRequest, error) {
	m.mu.Lock()
	pp, ok := m.pending[permissionID]
	if ok {
		delete(m.pending, permissionID)
		m.finished[permissionID] = struct{}{}
	}
	_, done := m.finished[permissionID]
	m.mu.Unlock()

	if !ok {
		if done {
			return protocol.PermissionRequest{}, fmt.Errorf("%w: %s", ErrPermissionResolved, permissionID)
		}
		return m.resolveOrphan(permissionID, decision, reason)
	}
	return m.finish(pp, decision, reason), nil
}

// finish completes a permission already removed from the live pending table.
func (m *Manager) finish(pp *pendingPermission, decision, reason string) protocol.PermissionRequest {
	if pp.single && decision == DecisionAllowAlways {
		decision = DecisionAllowOnce
	}
	perm := pp.perm
	perm.Status = "resolved"
	perm.Decision = decision
	perm.Reason = reason
	perm.ResolvedAt = nowUTC()

	sctx, cancel := m.storeCtx()
	if err := m.opts.Store.UpsertPermission(sctx, perm); err != nil {
		m.logf("agent: persist resolved permission %s: %v", perm.ID, err)
	}
	cancel()

	ts := pp.ts
	ts.mu.Lock()
	if decision == DecisionAllowAlways {
		ts.allowRules[pp.ruleKey] = true
	}
	if ts.pendingCount > 0 {
		ts.pendingCount--
	}
	remaining := ts.pendingCount
	ts.mu.Unlock()

	pctx, pcancel := m.storeCtx()
	if _, err := m.opts.Bus.PublishDurable(pctx, "thread:"+perm.ThreadID, protocol.EventPermissionResolved, protocol.PermissionNotification{Permission: perm}); err != nil {
		m.logf("agent: publish permission.resolved %s: %v", perm.ID, err)
	}
	pcancel()
	m.emit(ts, ts.currentTurn(), "permission_resolved", map[string]any{"permission": perm})

	if remaining == 0 {
		m.setStatus(ts, "working", "permission "+decision)
	}

	pp.ch <- resolution{perm: perm, decision: decision, reason: reason}
	return perm
}

// resolveOrphan resolves a permission persisted in SQLite that has no live waiter
// (e.g. after a daemon restart).
func (m *Manager) resolveOrphan(permissionID, decision, reason string) (protocol.PermissionRequest, error) {
	sctx, cancel := m.storeCtx()
	defer cancel()
	all, err := m.opts.Store.ListPermissions(sctx, "", "all")
	if err != nil {
		return protocol.PermissionRequest{}, fmt.Errorf("list permissions: %w", err)
	}
	for _, p := range all {
		if p.ID != permissionID {
			continue
		}
		if p.Status == "resolved" {
			return p, fmt.Errorf("%w: %s (%s)", ErrPermissionResolved, permissionID, p.Decision)
		}
		p.Status = "resolved"
		p.Decision = decision
		p.Reason = reason
		p.ResolvedAt = nowUTC()
		if err := m.opts.Store.UpsertPermission(sctx, p); err != nil {
			return p, fmt.Errorf("persist permission: %w", err)
		}
		if _, err := m.opts.Bus.PublishDurable(sctx, "thread:"+p.ThreadID, protocol.EventPermissionResolved, protocol.PermissionNotification{Permission: p}); err != nil {
			m.logf("agent: publish permission.resolved %s: %v", p.ID, err)
		}
		if ts, err := m.state(p.ThreadID); err == nil {
			m.emit(ts, ts.currentTurn(), "permission_resolved", map[string]any{"permission": p})
			ts.mu.Lock()
			blocked := ts.thread.Status == "blocked" && ts.pendingCount == 0
			ts.mu.Unlock()
			if blocked {
				m.setStatus(ts, "idle", "orphaned permission resolved")
			}
		}
		return p, nil
	}
	return protocol.PermissionRequest{}, fmt.Errorf("%w: %s", ErrPermissionNotFound, permissionID)
}

// autoResolveForPolicy resolves pending requests of ts that are no longer gated
// after a policy change.
func (m *Manager) autoResolveForPolicy(ts *threadState, policy string) {
	m.mu.Lock()
	var ids []string
	for id, pp := range m.pending {
		ask := PermissionAsk{ActionKind: pp.perm.ActionKind, Command: pp.perm.Command}
		if pp.ts == ts && !pp.force && !isAskGated(policy, ask) {
			ids = append(ids, id)
		}
	}
	m.mu.Unlock()
	for _, id := range ids {
		if _, err := m.resolve(id, DecisionAllowOnce, "auto-approved after policy changed to "+policy); err != nil && !errors.Is(err, ErrPermissionResolved) {
			m.logf("agent: auto-resolve %s: %v", id, err)
		}
	}
}

// denyAllPending denies every live pending request (optionally only for ts).
func (m *Manager) denyAllPending(ts *threadState, reason string) {
	m.mu.Lock()
	var ids []string
	for id, pp := range m.pending {
		if ts == nil || pp.ts == ts {
			ids = append(ids, id)
		}
	}
	m.mu.Unlock()
	for _, id := range ids {
		_, _ = m.resolve(id, DecisionDeny, reason)
	}
}
