package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/config"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/pty"
	"github.com/prism-rover/prover/apps/daemon/internal/store"
)

// EventPublisher abstracts *transport.EventBus so internal/transport can wire
// agent.Manager without a package import cycle. *transport.EventBus implements
// this interface directly.
type EventPublisher interface {
	PublishDurable(ctx context.Context, stream, method string, payload any) (protocol.StoredEvent, error)
	PublishEphemeral(method string, payload any)
}

// WorktreeInfo supplies the worktree context required to spawn an agent, inject
// MCP servers from prover.yaml, and compose handoff summaries.
type WorktreeInfo struct {
	Worktree      protocol.Worktree
	RepoPath      string
	ProjectConfig *protocol.ProverProjectConfig
	DiffSummary   string
	Additions     int
	Deletions     int
}

// WorktreeResolver resolves worktree metadata, project config and live diff summary
// without creating a circular dependency on internal/git.
type WorktreeResolver interface {
	ResolveWorktree(ctx context.Context, worktreeID string) (WorktreeInfo, error)
}

// CheckpointCreator creates a hidden per-turn Git checkpoint after an agent turn
// completes. internal/git.Manager satisfies this interface directly.
type CheckpointCreator interface {
	CreateCheckpoint(ctx context.Context, threadID, worktreeID string, turn int, summary string) (protocol.Checkpoint, error)
}

// Options configures an agent Manager.
type Options struct {
	NodeID      string
	DataDir     string
	Store       *store.Store
	Bus         EventPublisher
	PTY         *pty.Manager
	Worktrees   WorktreeResolver
	Checkpoints CheckpointCreator
	HookBaseURL string
	RuntimeDir  string
	// Providers optionally overrides or extends BuiltinProviders().
	Providers map[string]ProviderConfig
	OnLog     func(format string, args ...any)
}

// Manager orchestrates multi-coding-agent threads (v1: claude_code, codex, api,
// plus extensible AgentAdapter/ACP registry), named API profiles, the 3-tier
// permission interceptor, local permission hooks, handoffs, batch inline diff
// review turns, and asynchronous post-turn checkpoints.
type Manager struct {
	opts        Options
	runtimeDir  string
	ownsTempDir bool
	profiles    *ProfileStore

	mu                sync.Mutex
	hookBaseURL       string
	providers         map[string]ProviderConfig
	threads           map[string]*threadState
	pending           map[string]*pendingPermission
	finished          map[string]struct{}
	questions         map[string]*pendingQuestion
	finishedQuestions map[string]struct{}
	closed            bool

	bgWG sync.WaitGroup
}

type threadState struct {
	mu               sync.Mutex
	thread           protocol.Thread
	runtime          Runtime
	allowRules       map[string]bool
	pendingCount     int
	hookToken        string
	turnActive       bool
	turnCancel       context.CancelFunc
	turnDone         chan struct{}
	pendingHandoff   string
	lastFailedPrompt string
	lastQuotaFailure *QuotaFailure
}

func (ts *threadState) currentTurn() int {
	ts.mu.Lock()
	defer ts.mu.Unlock()
	return ts.thread.TurnCount
}

func (ts *threadState) isTurnActive() bool {
	ts.mu.Lock()
	defer ts.mu.Unlock()
	return ts.turnActive
}

// NewManager creates an agent Manager and restores persisted thread metadata from SQLite.
func NewManager(opts Options) (*Manager, error) {
	if opts.Store == nil {
		return nil, invalidf("agent.Options.Store is required")
	}
	if opts.Bus == nil {
		return nil, invalidf("agent.Options.Bus is required")
	}
	if opts.NodeID == "" {
		opts.NodeID = "local"
	}

	runtimeDir := opts.RuntimeDir
	ownsTempDir := false
	if runtimeDir == "" {
		dir, err := os.MkdirTemp("", "prover-agent-*")
		if err != nil {
			return nil, fmt.Errorf("create agent runtime dir: %w", err)
		}
		runtimeDir = dir
		ownsTempDir = true
	} else if err := os.MkdirAll(runtimeDir, 0o700); err != nil {
		return nil, fmt.Errorf("create agent runtime dir %s: %w", runtimeDir, err)
	}

	providers := BuiltinProviders()
	for name, override := range opts.Providers {
		if base, ok := providers[name]; ok {
			merged := mergeProvider(base, override)
			merged.Name = name
			providers[name] = merged
		} else {
			if override.Name == "" {
				override.Name = name
			}
			if override.DisplayName == "" {
				override.DisplayName = name
			}
			providers[name] = override
		}
	}

	profiles, err := NewProfileStore(opts.DataDir)
	if err != nil {
		if ownsTempDir {
			_ = os.RemoveAll(runtimeDir)
		}
		return nil, fmt.Errorf("init api profile store: %w", err)
	}

	m := &Manager{
		opts:        opts,
		runtimeDir:  runtimeDir,
		ownsTempDir: ownsTempDir,
		profiles:    profiles,
		hookBaseURL: opts.HookBaseURL,
		providers:   providers,
		threads:           make(map[string]*threadState),
		pending:           make(map[string]*pendingPermission),
		finished:          make(map[string]struct{}),
		questions:         make(map[string]*pendingQuestion),
		finishedQuestions: make(map[string]struct{}),
	}

	// Hydrate previously persisted threads so GetThread / ListThreads / ResolvePermission
	// work seamlessly across daemon restarts.
	ctx, cancel := m.storeCtx()
	defer cancel()
	existing, err := opts.Store.ListThreads(ctx, "", "")
	if err != nil {
		if ownsTempDir {
			_ = os.RemoveAll(runtimeDir)
		}
		return nil, fmt.Errorf("hydrate threads: %w", err)
	}
	for _, th := range existing {
		if np := NormalizePolicy(th.Policy); np != "" {
			th.Policy = np
		}
		m.threads[th.ID] = &threadState{
			thread:     th,
			allowRules: make(map[string]bool),
			hookToken:  newID("hk"),
		}
	}
	return m, nil
}

// SetHookBaseURL configures the local HTTP callback URL used by CLI permission hooks
// (e.g. "http://127.0.0.1:7420/internal/agent/hook"). Safe to call after net.Listen.
func (m *Manager) SetHookBaseURL(rawURL string) {
	m.mu.Lock()
	m.hookBaseURL = strings.TrimSpace(rawURL)
	m.mu.Unlock()
}

// RegisterProvider adds or overrides a provider configuration at runtime.
func (m *Manager) RegisterProvider(name string, cfg ProviderConfig) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if base, ok := m.providers[name]; ok {
		merged := mergeProvider(base, cfg)
		merged.Name = name
		m.providers[name] = merged
		return
	}
	if cfg.Name == "" {
		cfg.Name = name
	}
	if cfg.DisplayName == "" {
		cfg.DisplayName = name
	}
	m.providers[name] = cfg
}

// HookToken returns the per-thread secret token expected by HookHandler.
func (m *Manager) HookToken(threadID string) (string, error) {
	ts, err := m.state(threadID)
	if err != nil {
		return "", err
	}
	ts.mu.Lock()
	defer ts.mu.Unlock()
	return ts.hookToken, nil
}

// MirrorSnapshot returns the in-memory synthetic terminal transcript for an ACP or API thread.
func (m *Manager) MirrorSnapshot(threadID string) []byte {
	ts, err := m.state(threadID)
	if err != nil {
		return nil
	}
	ts.mu.Lock()
	rt := ts.runtime
	ts.mu.Unlock()
	if snap, ok := rt.(interface{ MirrorSnapshot() []byte }); ok {
		return snap.MirrorSnapshot()
	}
	return nil
}

// CreateThread creates and persists a new coding-agent thread bound to a worktree.
func (m *Manager) CreateThread(ctx context.Context, params protocol.ThreadCreateParams) (protocol.Thread, error) {
	if strings.TrimSpace(params.WorktreeID) == "" {
		return protocol.Thread{}, invalidf("worktreeId is required")
	}
	wtInfo, err := m.resolveWorktree(ctx, params.WorktreeID)
	if err != nil {
		return protocol.Thread{}, err
	}

	providerName := strings.TrimSpace(params.Provider)
	if providerName == "" && wtInfo.ProjectConfig != nil {
		if wtInfo.ProjectConfig.Worktree != nil && strings.TrimSpace(wtInfo.ProjectConfig.Worktree.DefaultAgent) != "" {
			providerName = strings.TrimSpace(wtInfo.ProjectConfig.Worktree.DefaultAgent)
		} else if wtInfo.ProjectConfig.Agent != nil {
			providerName = strings.TrimSpace(wtInfo.ProjectConfig.Agent.DefaultProvider)
		}
	}
	if providerName == "" {
		providerName = "claude_code"
	}
	prov, ok := m.provider(providerName)
	if !ok {
		return protocol.Thread{}, invalidf("unknown provider %q", providerName)
	}
	profileID := strings.TrimSpace(params.ProfileID)
	modelName := strings.TrimSpace(params.Model)
	if profileID != "" {
		prof, found := m.profiles.getRaw(profileID)
		if !found {
			return protocol.Thread{}, protocol.NewRPCError(protocol.ErrCodeNotFound, "api profile not found: "+profileID)
		}
		if modelName == "" {
			modelName = prof.Model
		}
	}

	policy := strings.TrimSpace(params.Policy)
	if policy == "" && wtInfo.ProjectConfig != nil && wtInfo.ProjectConfig.Agent != nil {
		policy = strings.TrimSpace(wtInfo.ProjectConfig.Agent.DefaultPolicy)
	}
	if policy == "" {
		policy = PolicyAuto
	}
	if !ValidPolicy(policy) {
		return protocol.Thread{}, invalidf("invalid policy %q (want request_review | auto | turbo)", policy)
	}
	policy = NormalizePolicy(policy)

	viewMode := strings.TrimSpace(params.ViewMode)
	if viewMode == "" {
		viewMode = "chat"
	}
	if viewMode != "chat" && viewMode != "raw_cli" {
		return protocol.Thread{}, invalidf("invalid viewMode %q (want chat | raw_cli)", viewMode)
	}

	title := strings.TrimSpace(params.Title)
	if title == "" {
		label := firstNonEmpty(wtInfo.Worktree.Branch, wtInfo.Worktree.Name, wtInfo.Worktree.ID)
		title = fmt.Sprintf("%s · %s", prov.DisplayName, label)
	}

	targetID := wtInfo.Worktree.TargetID
	if targetID == "" {
		targetID = "local"
	}

	now := nowUTC()
	th := protocol.Thread{
		ID:         newID("th"),
		WorktreeID: wtInfo.Worktree.ID,
		RepoID:     wtInfo.Worktree.RepoID,
		TargetID:   targetID,
		Title:      title,
		Provider:   providerName,
		ProfileID:  profileID,
		Model:      modelName,
		Status:     "idle",
		ViewMode:   viewMode,
		Policy:     policy,
		Additions:  wtInfo.Additions,
		Deletions:  wtInfo.Deletions,
		CreatedAt:  now,
		UpdatedAt:  now,
	}

	if err := m.opts.Store.UpsertThread(ctx, th); err != nil {
		return protocol.Thread{}, fmt.Errorf("persist thread: %w", err)
	}

	ts := &threadState{
		thread:     th,
		allowRules: make(map[string]bool),
		hookToken:  newID("hk"),
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return protocol.Thread{}, ErrClosed
	}
	m.threads[th.ID] = ts
	m.mu.Unlock()

	m.emit(ts, 0, "system", map[string]any{
		"message": fmt.Sprintf("Thread created (%s · %s)", prov.DisplayName, policy),
	})

	return th, nil
}

// ListThreads returns persisted threads filtered by worktreeId and/or repoId.
func (m *Manager) ListThreads(ctx context.Context, worktreeID, repoID string) ([]protocol.Thread, error) {
	threads, err := m.opts.Store.ListThreads(ctx, worktreeID, repoID)
	if err != nil {
		return nil, err
	}
	if threads == nil {
		threads = []protocol.Thread{}
	}
	return threads, nil
}

// GetThread returns full thread details: metadata, events, checkpoints and pending permissions.
func (m *Manager) GetThread(ctx context.Context, threadID string) (protocol.ThreadGetResult, error) {
	ts, err := m.state(threadID)
	if err != nil {
		return protocol.ThreadGetResult{}, err
	}

	ts.mu.Lock()
	th := ts.thread
	if ts.runtime != nil && ts.runtime.Alive() {
		if sid := ts.runtime.PTYSessionID(); sid != "" {
			th.PTYSessionID = sid
		}
	}
	ts.mu.Unlock()

	events, err := m.opts.Store.ListThreadEvents(ctx, threadID, 0, 1000)
	if err != nil {
		return protocol.ThreadGetResult{}, fmt.Errorf("list thread events: %w", err)
	}
	checkpoints, err := m.opts.Store.ListCheckpoints(ctx, threadID)
	if err != nil {
		return protocol.ThreadGetResult{}, fmt.Errorf("list checkpoints: %w", err)
	}
	pending, err := m.opts.Store.ListPermissions(ctx, threadID, "pending")
	if err != nil {
		return protocol.ThreadGetResult{}, fmt.Errorf("list pending permissions: %w", err)
	}
	if events == nil {
		events = []protocol.ThreadEvent{}
	}
	if checkpoints == nil {
		checkpoints = []protocol.Checkpoint{}
	}
	if pending == nil {
		pending = []protocol.PermissionRequest{}
	}

	return protocol.ThreadGetResult{
		Thread:             th,
		Events:             events,
		Checkpoints:        checkpoints,
		PendingPermissions: pending,
		PendingQuestions:   m.PendingQuestions(threadID),
	}, nil
}

// ListThreadEvents returns events for a thread after afterEventID.
func (m *Manager) ListThreadEvents(ctx context.Context, params protocol.ThreadEventsParams) ([]protocol.ThreadEvent, error) {
	if strings.TrimSpace(params.ThreadID) == "" {
		return nil, invalidf("threadId is required")
	}
	if _, err := m.state(params.ThreadID); err != nil {
		return nil, err
	}
	events, err := m.opts.Store.ListThreadEvents(ctx, params.ThreadID, params.AfterEventID, params.Limit)
	if err != nil {
		return nil, err
	}
	if events == nil {
		events = []protocol.ThreadEvent{}
	}
	return events, nil
}

// ListPermissions lists permissions filtered by threadId and status ("pending"|"resolved"|"all").
func (m *Manager) ListPermissions(ctx context.Context, threadID, status string) ([]protocol.PermissionRequest, error) {
	perms, err := m.opts.Store.ListPermissions(ctx, threadID, status)
	if err != nil {
		return nil, err
	}
	if perms == nil {
		perms = []protocol.PermissionRequest{}
	}
	return perms, nil
}

// SendPrompt records a user turn, ensures the active runtime is running, dispatches
// the turn asynchronously, and triggers hidden checkpoint creation once the turn completes.
func (m *Manager) SendPrompt(ctx context.Context, params protocol.ThreadPromptParams) (protocol.ThreadPromptResult, error) {
	if strings.TrimSpace(params.ThreadID) == "" {
		return protocol.ThreadPromptResult{}, invalidf("threadId is required")
	}
	if strings.TrimSpace(params.Text) == "" {
		return protocol.ThreadPromptResult{}, invalidf("text is required")
	}
	mode := strings.TrimSpace(params.Mode)
	if mode != "" && mode != "plan" && mode != "execute" {
		return protocol.ThreadPromptResult{}, invalidf("invalid mode %q (want plan | execute)", mode)
	}

	ts, err := m.state(params.ThreadID)
	if err != nil {
		return protocol.ThreadPromptResult{}, err
	}

	// Ensure runtime is alive before accepting the turn so launch errors surface immediately.
	rt, err := m.ensureRuntime(ctx, ts)
	if err != nil {
		m.emit(ts, ts.currentTurn(), "error", map[string]any{
			"code":        "runtime_start_failed",
			"message":     err.Error(),
			"recoverable": true,
		})
		m.setStatus(ts, "error", err.Error())
		return protocol.ThreadPromptResult{}, err
	}

	turnCtx, turnCancel := context.WithCancel(context.Background())
	turnDone := make(chan struct{})

	ts.mu.Lock()
	if ts.turnActive {
		ts.mu.Unlock()
		turnCancel()
		return protocol.ThreadPromptResult{}, ErrTurnInProgress
	}
	ts.thread.TurnCount++
	turn := ts.thread.TurnCount
	ts.thread.UpdatedAt = nowUTC()
	ts.turnActive = true
	ts.turnCancel = turnCancel
	ts.turnDone = turnDone
	handoff := ts.pendingHandoff
	ts.pendingHandoff = ""
	thSnap := ts.thread
	ts.mu.Unlock()

	if err := m.opts.Store.UpsertThread(ctx, thSnap); err != nil {
		ts.mu.Lock()
		ts.turnActive = false
		ts.turnCancel = nil
		ts.turnDone = nil
		ts.mu.Unlock()
		turnCancel()
		close(turnDone)
		return protocol.ThreadPromptResult{}, fmt.Errorf("persist thread turn: %w", err)
	}

	userPayload := map[string]any{"text": params.Text}
	if mode != "" {
		userPayload["mode"] = mode
	}
	if len(params.Attachments) > 0 {
		userPayload["attachments"] = params.Attachments
	}
	m.emit(ts, turn, "user_message", userPayload)
	m.setStatus(ts, "working", fmt.Sprintf("turn %d started", turn))

	composed := composePromptText(params.Text, mode, params.Attachments, handoff)

	m.bgWG.Add(1)
	go func() {
		defer m.bgWG.Done()
		defer close(turnDone)
		defer turnCancel()
		m.runTurn(turnCtx, ts, rt, turn, params.Text, composed, mode)
	}()

	return protocol.ThreadPromptResult{Turn: turn, Accepted: true}, nil
}

func (m *Manager) runTurn(ctx context.Context, ts *threadState, rt Runtime, turn int, rawPrompt, composed, mode string) {
	res, err := rt.Prompt(ctx, PromptInput{
		Turn: turn,
		Text: composed,
		Mode: mode,
	})

	ts.mu.Lock()
	model := ts.thread.Model
	if res.InputTokens > 0 {
		ts.thread.InputTokens += res.InputTokens
	}
	if res.OutputTokens > 0 {
		ts.thread.OutputTokens += res.OutputTokens
	}
	ts.mu.Unlock()

	if strings.TrimSpace(res.Text) != "" {
		msgPayload := map[string]any{"text": res.Text}
		if model != "" {
			msgPayload["model"] = model
		}
		if res.InputTokens > 0 {
			msgPayload["inputTokens"] = res.InputTokens
		}
		if res.OutputTokens > 0 {
			msgPayload["outputTokens"] = res.OutputTokens
		}
		m.emit(ts, turn, "assistant_message", msgPayload)
		if qReq, ok := ParseStructuredQuestion(res.Text); ok {
			m.publishTurnQuestion(ts, *qReq)
		}
	}

	cancelled := errors.Is(err, context.Canceled) || res.StopReason == "cancelled"
	failed := false
	switch {
	case cancelled:
		m.emit(ts, turn, "system", map[string]any{"message": fmt.Sprintf("Turn %d cancelled", turn)})
		m.setStatus(ts, "idle", "turn cancelled")
	case err != nil || res.Failed:
		failed = true
		errMsg := ""
		errCode := "turn_error"
		if err != nil {
			errMsg = err.Error()
		} else {
			errMsg = firstNonEmpty(res.FailReason, "agent turn failed")
			errCode = firstNonEmpty(res.StopReason, "turn_failed")
		}

		qf := QuotaFailure{}
		isQuota := res.QuotaExhausted
		if isQuota {
			qf = QuotaFailure{
				Detected:   true,
				HTTPStatus: 429,
				Reason:     errMsg,
				RetryAfter: res.RetryAfter,
			}
		} else if detected, ok := DetectQuotaExhausted(errMsg); ok {
			isQuota = true
			qf = detected
		}

		ts.mu.Lock()
		curProvider := ts.thread.Provider
		tid := ts.thread.ID
		ts.lastFailedPrompt = rawPrompt
		if isQuota {
			qf.Suggested = SuggestedHandoffProviders(curProvider)
			qfCopy := qf
			ts.lastQuotaFailure = &qfCopy
		} else {
			ts.lastQuotaFailure = nil
		}
		ts.mu.Unlock()

		evPayload := map[string]any{
			"code":        errCode,
			"message":     errMsg,
			"recoverable": true,
		}
		if isQuota {
			evPayload["code"] = "quota_exhausted"
			evPayload["quotaExhausted"] = true
			if qf.RetryAfter != "" {
				evPayload["retryAfter"] = qf.RetryAfter
			}
			evPayload["suggestedProviders"] = qf.Suggested
		}
		m.emit(ts, turn, "error", evPayload)
		if isQuota {
			m.setStatus(ts, "quota_exhausted", errMsg)
		} else {
			m.setStatus(ts, "error", errMsg)
		}

		if isQuota {
			alertMsg := fmt.Sprintf("Provider %s hit quota/429 limit (%s). Suggested handoff: %s", curProvider, truncate(errMsg, 140), strings.Join(qf.Suggested, ", "))
			if qf.RetryAfter != "" {
				alertMsg += fmt.Sprintf(" (retry-after: %s)", qf.RetryAfter)
			}
			actx, acancel := m.storeCtx()
			_, _ = m.opts.Bus.PublishDurable(actx, "node", protocol.EventNodeAlert, protocol.NodeAlertNotification{
				Alert: protocol.NodeAlert{
					ID:        newID("alrt"),
					NodeID:    m.opts.NodeID,
					Severity:  "warning",
					Title:     fmt.Sprintf("Provider %s quota exhausted (429)", curProvider),
					Message:   alertMsg,
					ThreadID:  tid,
					CreatedAt: nowUTC(),
				},
			})
			acancel()
		}
	default:
		ts.mu.Lock()
		ts.lastFailedPrompt = ""
		ts.lastQuotaFailure = nil
		ts.mu.Unlock()
		m.setStatus(ts, "idle", fmt.Sprintf("turn %d completed", turn))
	}

	// Refresh live diff stats on the thread if WorktreeResolver is available.
	ts.mu.Lock()
	worktreeID := ts.thread.WorktreeID
	threadID := ts.thread.ID
	ts.turnActive = false
	ts.turnCancel = nil
	ts.thread.UpdatedAt = nowUTC()
	ts.mu.Unlock()

	if m.opts.Worktrees != nil {
		wctx, wcancel := m.storeCtx()
		if info, werr := m.opts.Worktrees.ResolveWorktree(wctx, worktreeID); werr == nil {
			ts.mu.Lock()
			ts.thread.Additions = info.Additions
			ts.thread.Deletions = info.Deletions
			ts.mu.Unlock()
		}
		wcancel()
	}

	ts.mu.Lock()
	snap := ts.thread
	ts.mu.Unlock()
	sctx, scancel := m.storeCtx()
	if serr := m.opts.Store.UpsertThread(sctx, snap); serr != nil {
		m.logf("agent: persist thread %s after turn %d: %v", threadID, turn, serr)
	}
	scancel()

	// Asynchronously create a hidden Git checkpoint after the turn finishes.
	if !cancelled && !failed && m.opts.Checkpoints != nil {
		summary := fmt.Sprintf("Turn %d: %s", turn, truncate(strings.TrimSpace(rawPrompt), 100))
		m.bgWG.Add(1)
		go func() {
			defer m.bgWG.Done()
			m.createPostTurnCheckpoint(ts, threadID, worktreeID, turn, summary)
		}()
	}
}

func (m *Manager) createPostTurnCheckpoint(ts *threadState, threadID, worktreeID string, turn int, summary string) {
	cpCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	cp, err := m.opts.Checkpoints.CreateCheckpoint(cpCtx, threadID, worktreeID, turn, summary)
	if err != nil {
		m.logf("agent: create checkpoint for %s turn %d: %v", threadID, turn, err)
		return
	}
	if cp.ID != "" {
		// Ensure the checkpoint is persisted in SQLite (idempotent if git.Manager already saved it).
		if serr := m.opts.Store.SaveCheckpoint(cpCtx, cp); serr != nil {
			m.logf("agent: save checkpoint %s: %v", cp.ID, serr)
		}
		m.emit(ts, turn, "checkpoint", map[string]any{"checkpoint": cp})
	}
}

// WaitForTurn blocks until the currently running turn on threadID (if any) finishes.
func (m *Manager) WaitForTurn(ctx context.Context, threadID string) error {
	ts, err := m.state(threadID)
	if err != nil {
		return err
	}
	ts.mu.Lock()
	done := ts.turnDone
	ts.mu.Unlock()
	if done == nil {
		return nil
	}
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// CancelThread interrupts an active turn and denies any pending permissions on threadID.
func (m *Manager) CancelThread(ctx context.Context, threadID string) (bool, error) {
	if strings.TrimSpace(threadID) == "" {
		return false, invalidf("threadId is required")
	}
	if err := ctx.Err(); err != nil {
		return false, err
	}
	ts, err := m.state(threadID)
	if err != nil {
		return false, err
	}

	ts.mu.Lock()
	cancel := ts.turnCancel
	rt := ts.runtime
	wasActive := ts.turnActive || ts.pendingCount > 0
	ts.mu.Unlock()

	m.denyAllPending(ts, "thread cancelled by user")
	m.cancelPendingQuestions(ts)

	if cancel != nil {
		cancel()
	}
	if rt != nil && rt.Alive() {
		if err := rt.Cancel(); err != nil {
			m.logf("agent: cancel runtime %s: %v", threadID, err)
		}
	}
	return wasActive, nil
}

// SetViewMode switches a thread between "chat" and "raw_cli" WITHOUT interrupting
// or restarting the underlying agent process. When switching to "raw_cli", ensures
// the runtime is running and returns its live ptySessionId for xterm.js attachment.
func (m *Manager) SetViewMode(ctx context.Context, threadID, viewMode string) (protocol.ThreadSetViewModeResult, error) {
	if strings.TrimSpace(threadID) == "" {
		return protocol.ThreadSetViewModeResult{}, invalidf("threadId is required")
	}
	if viewMode != "chat" && viewMode != "raw_cli" {
		return protocol.ThreadSetViewModeResult{}, invalidf("invalid viewMode %q (want chat | raw_cli)", viewMode)
	}
	ts, err := m.state(threadID)
	if err != nil {
		return protocol.ThreadSetViewModeResult{}, err
	}

	if viewMode == "raw_cli" {
		if _, err := m.ensureRuntime(ctx, ts); err != nil {
			return protocol.ThreadSetViewModeResult{}, err
		}
	}

	ts.mu.Lock()
	ts.thread.ViewMode = viewMode
	if ts.runtime != nil && ts.runtime.Alive() {
		if sid := ts.runtime.PTYSessionID(); sid != "" {
			ts.thread.PTYSessionID = sid
		}
	}
	ts.thread.UpdatedAt = nowUTC()
	th := ts.thread
	ts.mu.Unlock()

	if err := m.opts.Store.UpsertThread(ctx, th); err != nil {
		return protocol.ThreadSetViewModeResult{}, fmt.Errorf("persist thread viewMode: %w", err)
	}
	return protocol.ThreadSetViewModeResult{
		Thread:       th,
		PTYSessionID: th.PTYSessionID,
	}, nil
}

// SetPolicy updates a thread's 3-tier access mode ("request_review"|"auto"|"turbo",
// accepting legacy aliases) and immediately auto-resolves any pending permissions
// no longer gated by the new policy. When a live CLI runtime (such as Codex)
// requires relaunching to apply new sandbox/approval flags (e.g. entering/exiting
// turbo), RestartRecommended is set to true instead of silently killing the process.
func (m *Manager) SetPolicy(ctx context.Context, threadID, policy string) (protocol.ThreadSetPolicyResult, error) {
	if strings.TrimSpace(threadID) == "" {
		return protocol.ThreadSetPolicyResult{}, invalidf("threadId is required")
	}
	if !ValidPolicy(policy) {
		return protocol.ThreadSetPolicyResult{}, invalidf("invalid policy %q (want request_review | auto | turbo)", policy)
	}
	norm := NormalizePolicy(policy)
	ts, err := m.state(threadID)
	if err != nil {
		return protocol.ThreadSetPolicyResult{}, err
	}

	ts.mu.Lock()
	prev := NormalizePolicy(ts.thread.Policy)
	if prev == "" {
		prev = ts.thread.Policy
	}
	ts.thread.Policy = norm
	ts.thread.UpdatedAt = nowUTC()
	th := ts.thread
	rtAlive := ts.runtime != nil && ts.runtime.Alive()
	ts.mu.Unlock()

	if err := m.opts.Store.UpsertThread(ctx, th); err != nil {
		return protocol.ThreadSetPolicyResult{}, fmt.Errorf("persist thread policy: %w", err)
	}
	if prev != norm {
		m.emit(ts, ts.currentTurn(), "system", map[string]any{
			"message": fmt.Sprintf("Access mode changed: %s -> %s", prev, norm),
		})
	}
	m.autoResolveForPolicy(ts, norm)

	restartRec := false
	restartReason := ""
	if rtAlive && prev != norm {
		if prov, ok := m.provider(th.Provider); ok && prov.Protocol == ProtocolCLI && prov.PermissionHook == HookNone {
			if prev == PolicyTurbo || norm == PolicyTurbo {
				restartRec = true
				restartReason = fmt.Sprintf("%s requires restarting the CLI session to apply %s sandbox flags.", prov.DisplayName, norm)
			}
		}
	}
	return protocol.ThreadSetPolicyResult{
		Thread:             th,
		RestartRecommended: restartRec,
		RestartReason:      restartReason,
	}, nil
}

// RestartThread cleanly closes the active runtime for threadID (preserving the
// thread's worktree, history, and updated policy) so the next turn launches with
// fresh CLI flags and an optional portable context summary.
func (m *Manager) RestartThread(ctx context.Context, threadID string, preserveSummary bool) (protocol.Thread, error) {
	if strings.TrimSpace(threadID) == "" {
		return protocol.Thread{}, invalidf("threadId is required")
	}
	ts, err := m.state(threadID)
	if err != nil {
		return protocol.Thread{}, err
	}
	ts.mu.Lock()
	if ts.turnActive {
		ts.mu.Unlock()
		return protocol.Thread{}, ErrTurnInProgress
	}
	oldRT := ts.runtime
	th := ts.thread
	ts.runtime = nil
	ts.mu.Unlock()

	summary := ""
	if preserveSummary {
		wtInfo, _ := m.resolveWorktree(ctx, th.WorktreeID)
		events, _ := m.opts.Store.ListThreadEvents(ctx, th.ID, 0, 120)
		checkpoints, _ := m.opts.Store.ListCheckpoints(ctx, th.ID)
		var latestCP *protocol.Checkpoint
		if len(checkpoints) > 0 {
			cp := checkpoints[len(checkpoints)-1]
			latestCP = &cp
		}
		summary = buildPortableHandoffSummary(th, wtInfo, events, latestCP, th.Provider, th.Model, "Restarted runtime with updated access mode: "+th.Policy, "", nil)
	}
	if oldRT != nil {
		_ = oldRT.Close()
	}

	ts.mu.Lock()
	ts.thread.PTYSessionID = ""
	ts.thread.Status = "idle"
	ts.thread.UpdatedAt = nowUTC()
	if summary != "" {
		ts.pendingHandoff = summary
	}
	updated := ts.thread
	ts.mu.Unlock()

	if err := m.opts.Store.UpsertThread(ctx, updated); err != nil {
		return protocol.Thread{}, fmt.Errorf("persist restarted thread: %w", err)
	}
	m.emit(ts, updated.TurnCount, "system", map[string]any{
		"message": fmt.Sprintf("Runtime restarted with access mode %s", updated.Policy),
	})
	return updated, nil
}

// ListCommands discovers native slash commands, installed Skills, custom markdown
// commands, and MCP servers for the specified provider and optional worktree.
func (m *Manager) ListCommands(ctx context.Context, worktreeID, provider string) []protocol.AgentCommandItem {
	wtPath := ""
	var mcp map[string]protocol.MCPServerConfig
	if strings.TrimSpace(worktreeID) != "" {
		if info, err := m.resolveWorktree(ctx, worktreeID); err == nil {
			wtPath = info.Worktree.Path
			if info.ProjectConfig != nil {
				mcp = info.ProjectConfig.MCPServers
			}
		}
	}
	return DiscoverCommands(wtPath, provider, mcp)
}

// Handoff summarizes the current worktree/branch state and recent conversation turns,
// records a handoff event, cleanly stops the previous provider runtime, and switches
// the thread onto toProvider/toModel on the exact same Worktree.
func (m *Manager) Handoff(ctx context.Context, params protocol.ThreadHandoffParams) (protocol.ThreadHandoffResult, error) {
	if strings.TrimSpace(params.ThreadID) == "" {
		return protocol.ThreadHandoffResult{}, invalidf("threadId is required")
	}
	toProvider := strings.TrimSpace(params.ToProvider)
	if toProvider == "" {
		return protocol.ThreadHandoffResult{}, invalidf("toProvider is required")
	}
	if _, ok := m.provider(toProvider); !ok {
		return protocol.ThreadHandoffResult{}, invalidf("unknown provider %q", toProvider)
	}

	ts, err := m.state(params.ThreadID)
	if err != nil {
		return protocol.ThreadHandoffResult{}, err
	}

	ts.mu.Lock()
	if ts.turnActive {
		ts.mu.Unlock()
		return protocol.ThreadHandoffResult{}, ErrTurnInProgress
	}
	th := ts.thread
	oldRT := ts.runtime
	failedPrompt := ts.lastFailedPrompt
	quotaFail := ts.lastQuotaFailure
	ts.runtime = nil
	ts.mu.Unlock()

	// Build portable handoff summary from live worktree status, latest checkpoint,
	// recent turns, and any interrupted quota-exhausted prompt.
	wtInfo, _ := m.resolveWorktree(ctx, th.WorktreeID)
	events, _ := m.opts.Store.ListThreadEvents(ctx, th.ID, 0, 200)
	checkpoints, _ := m.opts.Store.ListCheckpoints(ctx, th.ID)
	var latestCP *protocol.Checkpoint
	if len(checkpoints) > 0 {
		cp := checkpoints[len(checkpoints)-1]
		latestCP = &cp
	}
	summary := buildPortableHandoffSummary(th, wtInfo, events, latestCP, toProvider, params.ToModel, params.Instructions, failedPrompt, quotaFail)

	if oldRT != nil {
		_ = oldRT.Close()
	}

	fromProvider := th.Provider
	toProfileID := strings.TrimSpace(params.ToProfileID)
	toModel := strings.TrimSpace(params.ToModel)
	if toProfileID != "" {
		prof, found := m.profiles.getRaw(toProfileID)
		if !found {
			return protocol.ThreadHandoffResult{}, protocol.NewRPCError(protocol.ErrCodeNotFound, "api profile not found: "+toProfileID)
		}
		if toModel == "" {
			toModel = prof.Model
		}
	}

	ts.mu.Lock()
	ts.thread.Provider = toProvider
	ts.thread.ProfileID = toProfileID
	ts.thread.Model = toModel
	ts.thread.PTYSessionID = ""
	ts.thread.Status = "idle"
	ts.thread.UpdatedAt = nowUTC()
	ts.pendingHandoff = summary
	ts.lastFailedPrompt = ""
	ts.lastQuotaFailure = nil
	updated := ts.thread
	ts.mu.Unlock()

	if err := m.opts.Store.UpsertThread(ctx, updated); err != nil {
		return protocol.ThreadHandoffResult{}, fmt.Errorf("persist handoff thread: %w", err)
	}

	payload := map[string]any{
		"fromProvider": fromProvider,
		"toProvider":   toProvider,
		"summary":      summary,
	}
	if toModel != "" {
		payload["toModel"] = toModel
	}
	m.emit(ts, updated.TurnCount, "handoff", payload)

	return protocol.ThreadHandoffResult{
		Thread:         updated,
		HandoffSummary: summary,
	}, nil
}

// SendInlineComments converts a batch of inline diff review comments into
// structured diff_comment attachments and dispatches them as one high-signal
// prompt turn to the thread's agent (SPEC.md §5.1 & §7).
func (m *Manager) SendInlineComments(ctx context.Context, params protocol.ReviewSendInlineCommentsParams) (protocol.ReviewSendInlineCommentsResult, error) {
	if strings.TrimSpace(params.ThreadID) == "" {
		return protocol.ReviewSendInlineCommentsResult{}, invalidf("threadId is required")
	}
	if len(params.Comments) == 0 {
		return protocol.ReviewSendInlineCommentsResult{}, invalidf("at least one inline comment is required")
	}

	ts, err := m.state(params.ThreadID)
	if err != nil {
		return protocol.ReviewSendInlineCommentsResult{}, err
	}
	ts.mu.Lock()
	wtID := firstNonEmpty(params.WorktreeID, ts.thread.WorktreeID)
	ts.mu.Unlock()

	comments := make([]protocol.InlineDiffComment, 0, len(params.Comments))
	attachments := make([]protocol.ContextAttachment, 0, len(params.Comments))
	var prompt strings.Builder
	fmt.Fprintf(&prompt, "Inline review comments (%d item(s)) to address:\n", len(params.Comments))

	for i, c := range params.Comments {
		if strings.TrimSpace(c.FilePath) == "" {
			return protocol.ReviewSendInlineCommentsResult{}, invalidf("comments[%d].filePath is required", i)
		}
		if strings.TrimSpace(c.Comment) == "" {
			return protocol.ReviewSendInlineCommentsResult{}, invalidf("comments[%d].comment is required", i)
		}
		side := strings.TrimSpace(c.Side)
		if side == "" {
			side = "new"
		}
		if side != "old" && side != "new" {
			return protocol.ReviewSendInlineCommentsResult{}, invalidf("comments[%d].side invalid %q (want old | new)", i, side)
		}
		lineStart := c.LineStart
		if lineStart <= 0 {
			lineStart = 1
		}
		lineEnd := c.LineEnd
		if lineEnd < lineStart {
			lineEnd = lineStart
		}

		ic := protocol.InlineDiffComment{
			ID:          newID("cmt"),
			ThreadID:    params.ThreadID,
			WorktreeID:  wtID,
			FilePath:    c.FilePath,
			Side:        side,
			LineStart:   lineStart,
			LineEnd:     lineEnd,
			CodeSnippet: c.CodeSnippet,
			Comment:     c.Comment,
			CreatedAt:   nowUTC(),
		}
		comments = append(comments, ic)

		label := fmt.Sprintf("%s:%d", ic.FilePath, ic.LineStart)
		if ic.LineEnd > ic.LineStart {
			label = fmt.Sprintf("%s:%d-%d", ic.FilePath, ic.LineStart, ic.LineEnd)
		}
		attachments = append(attachments, protocol.ContextAttachment{
			Type:      "diff_comment",
			Label:     label,
			Path:      ic.FilePath,
			LineStart: ic.LineStart,
			LineEnd:   ic.LineEnd,
			Snippet:   ic.CodeSnippet,
			Content:   ic.Comment,
		})

		fmt.Fprintf(&prompt, "\n### [%d] %s (%s side, lines %d-%d)\n", i+1, ic.FilePath, ic.Side, ic.LineStart, ic.LineEnd)
		if strings.TrimSpace(ic.CodeSnippet) != "" {
			prompt.WriteString("```\n")
			prompt.WriteString(strings.TrimRight(ic.CodeSnippet, "\n"))
			prompt.WriteString("\n```\n")
		}
		prompt.WriteString("Review feedback: ")
		prompt.WriteString(ic.Comment)
		prompt.WriteByte('\n')
	}

	res, err := m.SendPrompt(ctx, protocol.ThreadPromptParams{
		ThreadID:    params.ThreadID,
		Text:        strings.TrimSpace(prompt.String()),
		Mode:        "execute",
		Attachments: attachments,
	})
	if err != nil {
		return protocol.ReviewSendInlineCommentsResult{}, err
	}

	return protocol.ReviewSendInlineCommentsResult{
		InlineComments: comments,
		Turn:           res.Turn,
	}, nil
}

// ============================================================================
// Named API Profiles (Host-Local 0600, Masked to Clients)
// ============================================================================

// ListProfiles returns all configured API profiles with API keys masked.
func (m *Manager) ListProfiles() []protocol.APIProfile {
	return m.profiles.List()
}

// UpsertProfile creates or updates a host-local named API profile.
func (m *Manager) UpsertProfile(params protocol.ProviderUpsertProfileParams) (protocol.APIProfile, error) {
	return m.profiles.Upsert(params)
}

// DeleteProfile deletes a host-local named API profile by ID.
func (m *Manager) DeleteProfile(id string) (bool, error) {
	return m.profiles.Delete(id)
}

// TestProfile tests connectivity and latency for a stored or ad-hoc API profile.
func (m *Manager) TestProfile(ctx context.Context, params protocol.ProviderTestProfileParams) (protocol.ProviderTestProfileResult, error) {
	return m.profiles.Test(ctx, params)
}

// Close denies pending permissions, cancels active turns, terminates all live
// runtimes, waits for background goroutines, and cleans up temporary files.
func (m *Manager) Close() error {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil
	}
	m.closed = true
	states := make([]*threadState, 0, len(m.threads))
	for _, ts := range m.threads {
		states = append(states, ts)
	}
	m.mu.Unlock()

	m.denyAllPending(nil, "agent manager closed")
	m.cancelPendingQuestions(nil)

	var runtimes []Runtime
	for _, ts := range states {
		ts.mu.Lock()
		cancel := ts.turnCancel
		rt := ts.runtime
		ts.runtime = nil
		ts.mu.Unlock()
		if cancel != nil {
			cancel()
		}
		if rt != nil {
			runtimes = append(runtimes, rt)
		}
	}

	for _, rt := range runtimes {
		_ = rt.Close()
	}

	m.bgWG.Wait()

	if m.ownsTempDir && m.runtimeDir != "" {
		_ = os.RemoveAll(m.runtimeDir)
	}
	return nil
}

// ============================================================================
// Internal helpers
// ============================================================================

func (m *Manager) storeCtx() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), 5*time.Second)
}

func (m *Manager) logf(format string, args ...any) {
	if m.opts.OnLog != nil {
		m.opts.OnLog(format, args...)
	}
}

func (m *Manager) provider(name string) (ProviderConfig, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.providers[name]
	return p, ok
}

func (m *Manager) state(threadID string) (*threadState, error) {
	if strings.TrimSpace(threadID) == "" {
		return nil, fmt.Errorf("%w: empty threadId", ErrThreadNotFound)
	}
	m.mu.Lock()
	ts, ok := m.threads[threadID]
	m.mu.Unlock()
	if ok {
		return ts, nil
	}

	// Fallback: check SQLite in case a thread was created outside this Manager instance.
	sctx, cancel := m.storeCtx()
	threads, err := m.opts.Store.ListThreads(sctx, "", "")
	cancel()
	if err != nil {
		return nil, fmt.Errorf("lookup thread %s: %w", threadID, err)
	}
	for _, th := range threads {
		if th.ID != threadID {
			continue
		}
		m.mu.Lock()
		if existing, exists := m.threads[threadID]; exists {
			m.mu.Unlock()
			return existing, nil
		}
		ts = &threadState{
			thread:     th,
			allowRules: make(map[string]bool),
			hookToken:  newID("hk"),
		}
		m.threads[threadID] = ts
		m.mu.Unlock()
		return ts, nil
	}
	return nil, fmt.Errorf("%w: %s", ErrThreadNotFound, threadID)
}

func (m *Manager) resolveWorktree(ctx context.Context, worktreeID string) (WorktreeInfo, error) {
	if m.opts.Worktrees != nil {
		return m.opts.Worktrees.ResolveWorktree(ctx, worktreeID)
	}
	wts, err := m.opts.Store.ListWorktrees(ctx, "")
	if err != nil {
		return WorktreeInfo{}, fmt.Errorf("list worktrees: %w", err)
	}
	for _, wt := range wts {
		if wt.ID != worktreeID {
			continue
		}
		info := WorktreeInfo{
			Worktree:  wt,
			Additions: wt.Additions,
			Deletions: wt.Deletions,
		}
		if wt.RepoID != "" {
			if repo, rerr := m.opts.Store.GetRepository(ctx, wt.RepoID); rerr == nil {
				info.RepoPath = repo.Path
				if pc, perr := config.LoadProjectConfig(repo.Path); perr == nil && pc != nil {
					info.ProjectConfig = pc
				}
			}
		}
		if info.ProjectConfig == nil && wt.Path != "" {
			if pc, perr := config.LoadProjectConfig(wt.Path); perr == nil && pc != nil {
				info.ProjectConfig = pc
			}
		}
		return info, nil
	}
	return WorktreeInfo{}, invalidf("worktree %q not found", worktreeID)
}

func (m *Manager) ensureRuntime(ctx context.Context, ts *threadState) (Runtime, error) {
	ts.mu.Lock()
	if ts.runtime != nil && ts.runtime.Alive() {
		rt := ts.runtime
		ts.mu.Unlock()
		return rt, nil
	}
	th := ts.thread
	hookToken := ts.hookToken
	ts.mu.Unlock()

	prov, ok := m.provider(th.Provider)
	if !ok {
		return nil, invalidf("unknown provider %q", th.Provider)
	}
	wtInfo, err := m.resolveWorktree(ctx, th.WorktreeID)
	if err != nil {
		return nil, err
	}
	cwd := wtInfo.Worktree.Path
	if cwd == "" {
		cwd = "."
	}

	var mcpServers map[string]protocol.MCPServerConfig
	if wtInfo.ProjectConfig != nil {
		mcpServers = wtInfo.ProjectConfig.MCPServers
	}

	m.mu.Lock()
	hookURL := m.hookBaseURL
	m.mu.Unlock()

	threadDir := filepath.Join(m.runtimeDir, th.ID)
	if err := os.MkdirAll(threadDir, 0o700); err != nil {
		return nil, fmt.Errorf("create thread runtime dir: %w", err)
	}

	var apiProfile *storedAPIProfile
	if prov.Protocol == ProtocolAPI {
		if th.ProfileID != "" {
			if p, found := m.profiles.getRaw(th.ProfileID); found {
				pCopy := p
				apiProfile = &pCopy
			}
		} else if len(prov.Env) == 0 {
			if p, found := m.profiles.defaultProfileForAPI(); found {
				pCopy := p
				apiProfile = &pCopy
			}
		}
	}

	extraEnv := map[string]string{}
	if wtInfo.ProjectConfig != nil && wtInfo.ProjectConfig.Worktree != nil {
		for _, k := range wtInfo.ProjectConfig.Worktree.EnvPassthrough {
			k = strings.TrimSpace(k)
			if k != "" {
				if val, ok := os.LookupEnv(k); ok {
					extraEnv[k] = val
				}
			}
		}
	}
	if prov.Protocol == ProtocolCLI {
		for k, v := range m.profiles.CLIPassthroughEnv(th.Provider, th.ProfileID) {
			extraEnv[k] = v
		}
	}

	spec := runtimeSpec{
		ThreadID:   th.ID,
		WorktreeID: th.WorktreeID,
		Title:      th.Title,
		Cwd:        cwd,
		Model:      th.Model,
		Policy:     th.Policy,
		APIProfile: apiProfile,
		ExtraEnv:   extraEnv,
		MCPServers: mcpServers,
		HookURL:    hookURL,
		HookToken:  hookToken,
		RuntimeDir: threadDir,
	}

	host := &threadHost{mgr: m, ts: ts}
	var rt Runtime
	switch prov.Protocol {
	case ProtocolACP:
		rt = newACPRuntime(host, prov, spec, m.opts.PTY)
	case ProtocolAPI:
		rt = newAPIRuntime(host, prov, spec, m.opts.PTY)
	default:
		rt = newCLIRuntime(host, prov, spec, m.opts.PTY)
	}

	if err := rt.Start(ctx); err != nil {
		return nil, err
	}

	// Atomically install the runtime (close if another goroutine raced and won).
	ts.mu.Lock()
	if ts.runtime != nil && ts.runtime.Alive() {
		winner := ts.runtime
		ts.mu.Unlock()
		_ = rt.Close()
		return winner, nil
	}
	ts.runtime = rt
	if sid := rt.PTYSessionID(); sid != "" {
		ts.thread.PTYSessionID = sid
	}
	ts.thread.UpdatedAt = nowUTC()
	snap := ts.thread
	ts.mu.Unlock()

	sctx, cancel := m.storeCtx()
	if err := m.opts.Store.UpsertThread(sctx, snap); err != nil {
		m.logf("agent: persist thread %s ptySessionId: %v", th.ID, err)
	}
	cancel()

	return rt, nil
}

func (m *Manager) setStatus(ts *threadState, status, reason string) {
	ts.mu.Lock()
	prev := ts.thread.Status
	if prev == status {
		ts.mu.Unlock()
		return
	}
	ts.thread.Status = status
	ts.thread.UpdatedAt = nowUTC()
	turn := ts.thread.TurnCount
	snap := ts.thread
	ts.mu.Unlock()

	sctx, cancel := m.storeCtx()
	if err := m.opts.Store.UpsertThread(sctx, snap); err != nil {
		m.logf("agent: persist thread %s status %s: %v", snap.ID, status, err)
	}
	cancel()

	payload := map[string]any{
		"previous": prev,
		"current":  status,
	}
	if reason != "" {
		payload["reason"] = reason
	}
	m.emit(ts, turn, "status_changed", payload)
}

func (m *Manager) emit(ts *threadState, turn int, kind string, payload any) {
	raw, err := marshalJSONRaw(payload)
	if err != nil {
		m.logf("agent: marshal %s event: %v", kind, err)
		return
	}
	ts.mu.Lock()
	threadID := ts.thread.ID
	ts.mu.Unlock()

	ev := protocol.ThreadEvent{
		ID:        newID("evt"),
		ThreadID:  threadID,
		Turn:      turn,
		Kind:      kind,
		Timestamp: nowUTC(),
		Payload:   raw,
	}

	// Stream token deltas ephemerally so SQLite is not flooded with per-chunk rows;
	// every other domain event is durably persisted with a monotonic eventId.
	if kind == "assistant_delta" {
		m.opts.Bus.PublishEphemeral(protocol.EventThreadEvent, protocol.ThreadEventNotification{Event: ev})
		return
	}

	sctx, cancel := m.storeCtx()
	defer cancel()
	stored, err := m.opts.Bus.PublishDurable(sctx, "thread:"+threadID, protocol.EventThreadEvent, protocol.ThreadEventNotification{Event: ev})
	if err != nil {
		m.logf("agent: publish thread.event %s (%s): %v", kind, threadID, err)
		return
	}
	ev.EventID = stored.EventID
	if err := m.opts.Store.AppendThreadEvent(sctx, ev); err != nil {
		m.logf("agent: persist thread_event %s (%s): %v", kind, threadID, err)
	}
}

func marshalJSONRaw(v any) (json.RawMessage, error) {
	if raw, ok := v.(json.RawMessage); ok {
		return raw, nil
	}
	if raw, ok := v.([]byte); ok {
		return json.RawMessage(raw), nil
	}
	b, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	return json.RawMessage(b), nil
}

// threadHost adapts Manager + threadState to the runtimeHost interface.
type threadHost struct {
	mgr *Manager
	ts  *threadState
}

func (h *threadHost) EmitEvent(kind string, payload any) {
	h.mgr.emit(h.ts, h.ts.currentTurn(), kind, payload)
}

func (h *threadHost) Authorize(ctx context.Context, ask PermissionAsk) (Verdict, error) {
	return h.mgr.authorize(ctx, h.ts, ask)
}

func (h *threadHost) SetStatus(status, reason string) {
	h.mgr.setStatus(h.ts, status, reason)
}

func (h *threadHost) TurnActive() bool {
	return h.ts.isTurnActive()
}

func (h *threadHost) Logf(format string, args ...any) {
	h.mgr.logf(format, args...)
}

func composePromptText(text, mode string, attachments []protocol.ContextAttachment, handoff string) string {
	var sb strings.Builder
	if strings.TrimSpace(handoff) != "" {
		sb.WriteString("[Handoff Context]\n")
		sb.WriteString(strings.TrimSpace(handoff))
		sb.WriteString("\n\n")
	}
	if mode == "plan" {
		sb.WriteString("[Mode: Plan only — outline the implementation plan before editing files.]\n\n")
	}
	if len(attachments) > 0 {
		sb.WriteString("[Context Attachments]\n")
		for _, att := range attachments {
			fmt.Fprintf(&sb, "- [%s] %s", att.Type, firstNonEmpty(att.Label, att.Path))
			if att.Path != "" && att.LineStart > 0 {
				if att.LineEnd > att.LineStart {
					fmt.Fprintf(&sb, " (%s:%d-%d)", att.Path, att.LineStart, att.LineEnd)
				} else {
					fmt.Fprintf(&sb, " (%s:%d)", att.Path, att.LineStart)
				}
			}
			sb.WriteByte('\n')
			if strings.TrimSpace(att.Snippet) != "" {
				sb.WriteString("```\n")
				sb.WriteString(strings.TrimRight(att.Snippet, "\n"))
				sb.WriteString("\n```\n")
			}
			if strings.TrimSpace(att.Content) != "" && att.Content != text {
				sb.WriteString(strings.TrimSpace(att.Content))
				sb.WriteByte('\n')
			}
		}
		sb.WriteByte('\n')
	}
	sb.WriteString(text)
	return sb.String()
}
