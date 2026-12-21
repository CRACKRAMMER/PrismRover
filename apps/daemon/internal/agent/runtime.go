package agent

import (
	"context"
	"strings"
	"sync"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

// Runtime is one live coding-agent session bound to a thread (ACP or CLI PTY).
type Runtime interface {
	// Start launches the agent process and completes any protocol handshake.
	Start(ctx context.Context) error
	// Prompt delivers one user turn and blocks until the agent finishes it.
	Prompt(ctx context.Context, in PromptInput) (TurnResult, error)
	// Cancel interrupts the in-flight turn without terminating the agent.
	Cancel() error
	// PTYSessionID is the pty.Manager session backing the Raw CLI view.
	PTYSessionID() string
	// Alive reports whether the agent process is still running.
	Alive() bool
	// Close terminates the agent and releases resources.
	Close() error
}

// PromptInput is a fully composed turn delivered to a Runtime.
type PromptInput struct {
	Folders []string
	Images  []protocol.ContextAttachment
	Turn    int
	Text    string
	Mode    string
}

// TurnResult summarises a completed turn.
type TurnResult struct {
	// Latest context snapshot, separate from cumulative billing across tool calls.
	ContextTokens  int64
	ContextWindow  int64
	StopReason     string
	Text           string
	InputTokens    int64
	OutputTokens   int64
	Failed         bool
	FailReason     string
	QuotaExhausted bool
	RetryAfter     string
}

// runtimeSpec carries per-thread launch parameters.
type runtimeSpec struct {
	RoleID          string
	bridge          *roleBridge
	CommandsChanged func()
	ThreadID        string
	WorktreeID      string
	Title           string
	Cwd             string
	Model           string
	ReasoningEffort string
	Policy          string
	APIProfile      *storedAPIProfile
	ExtraEnv        map[string]string
	MCPServers      map[string]protocol.MCPServerConfig
	HookURL         string
	HookToken       string
	RuntimeDir      string
}

// runtimeHost is the thread-scoped callback surface the manager exposes to runtimes.
type runtimeHost interface {
	EmitEvent(kind string, payload any)
	Authorize(ctx context.Context, ask PermissionAsk) (Verdict, error)
	SetStatus(status, reason string)
	TurnActive() bool
	Logf(format string, args ...any)
}

// Live commands belong to the session that announced them. Other threads on
// the same worktree may have different extensions or account permissions.
type runtimeCommand struct{ Name, Description, Source string }
type sessionCommands struct {
	mu    sync.Mutex
	items []runtimeCommand
}

func (s *sessionCommands) updateCommands(items []runtimeCommand, spec runtimeSpec) {
	s.mu.Lock()
	s.items = items
	s.mu.Unlock()
	if spec.CommandsChanged != nil {
		spec.CommandsChanged()
	}
}
func (s *sessionCommands) appendCommands(base []protocol.AgentCommandItem, provider string) []protocol.AgentCommandItem {
	s.mu.Lock()
	defer s.mu.Unlock()
	seen := map[string]bool{}
	for _, item := range base {
		seen[item.Name] = true
	}
	for _, item := range s.items {
		name := "/" + strings.TrimPrefix(strings.TrimSpace(item.Name), "/")
		if seen[name] || name == "/" || len(name) > 256 || strings.ContainsAny(name, "\r\n") {
			continue
		}
		seen[name] = true
		category := "command"
		if item.Source == "skill" {
			category = "skill"
		}
		base = append(base, protocol.AgentCommandItem{Name: name, Provider: provider, Category: category, Description: truncate(item.Description, 240)})
	}
	return base
}
