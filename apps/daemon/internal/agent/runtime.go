package agent

import (
	"context"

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
	Turn int
	Text string
	Mode string
}

// TurnResult summarises a completed turn.
type TurnResult struct {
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
	ThreadID   string
	WorktreeID string
	Title      string
	Cwd        string
	Model      string
	Policy     string
	APIProfile *storedAPIProfile
	ExtraEnv   map[string]string
	MCPServers map[string]protocol.MCPServerConfig
	HookURL    string
	HookToken  string
	RuntimeDir string
}

// runtimeHost is the thread-scoped callback surface the manager exposes to runtimes.
type runtimeHost interface {
	EmitEvent(kind string, payload any)
	Authorize(ctx context.Context, ask PermissionAsk) (Verdict, error)
	SetStatus(status, reason string)
	TurnActive() bool
	Logf(format string, args ...any)
}
