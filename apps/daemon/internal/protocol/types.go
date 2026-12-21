package protocol

import (
	"encoding/json"
	"fmt"
)

// ============================================================================
// JSON-RPC 2.0 Envelope
// ============================================================================

// RPCError represents a JSON-RPC 2.0 error object.
type RPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    any    `json:"data,omitempty"`
}

func (e *RPCError) Error() string {
	return fmt.Sprintf("rpc error (%d): %s", e.Code, e.Message)
}

// NewRPCError creates a structured JSON-RPC error.
func NewRPCError(code int, message string, data ...any) *RPCError {
	err := &RPCError{Code: code, Message: message}
	if len(data) > 0 {
		err.Data = data[0]
	}
	return err
}

// Request represents an incoming JSON-RPC 2.0 request.
type Request struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

// Response represents an outgoing JSON-RPC 2.0 response.
type Response struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *RPCError       `json:"error,omitempty"`
}

// Notification represents a server-to-client JSON-RPC 2.0 notification.
type Notification struct {
	JSONRPC   string `json:"jsonrpc"`
	Method    string `json:"method"`
	Params    any    `json:"params"`
	EventID   int64  `json:"eventId,omitempty"`
	Timestamp string `json:"timestamp,omitempty"`
}

// StoredEvent represents a persisted durable event returned during catch-up sync.
type StoredEvent struct {
	EventID   int64           `json:"eventId"`
	Stream    string          `json:"stream"`
	Method    string          `json:"method"`
	Payload   json.RawMessage `json:"payload"`
	CreatedAt string          `json:"createdAt"`
}

// ============================================================================
// Node & Telemetry
// ============================================================================

type NodeCapabilities struct {
	Tsnet       bool `json:"tsnet"`
	SSH         bool `json:"ssh"`
	PTY         bool `json:"pty"`
	GitWorktree bool `json:"gitWorktree"`
	ACP         bool `json:"acp"`
	P2P         bool `json:"p2p"`
	APIProfiles bool `json:"apiProfiles"`
}

type NodeInfo struct {
	ID                  string           `json:"id"`
	Name                string           `json:"name"`
	Hostname            string           `json:"hostname"`
	OS                  string           `json:"os"`
	Arch                string           `json:"arch"`
	Version             string           `json:"version"`
	Commit              string           `json:"commit"`
	ProtocolVersion     string           `json:"protocolVersion"`
	Mode                string           `json:"mode"` // local | tailscale | ssh
	ListenAddr          string           `json:"listenAddr"`
	TsnetURL            string           `json:"tsnetUrl,omitempty"`
	DTLSFingerprint     string           `json:"dtlsFingerprint,omitempty"`
	AdvertisedEndpoints []string         `json:"advertisedEndpoints,omitempty"`
	StartedAt           string           `json:"startedAt"`
	UptimeSec           int64            `json:"uptimeSec"`
	Capabilities        NodeCapabilities `json:"capabilities"`
}

type NodeTelemetry struct {
	NodeID             string  `json:"nodeId"`
	CPUPercent         float64 `json:"cpuPercent"`
	MemoryUsedBytes    uint64  `json:"memoryUsedBytes"`
	MemoryTotalBytes   uint64  `json:"memoryTotalBytes"`
	Goroutines         int     `json:"goroutines"`
	RTTMs              int64   `json:"rttMs,omitempty"`
	ActivePTYs         int     `json:"activePtys"`
	ActiveThreads      int     `json:"activeThreads"`
	BlockedThreads     int     `json:"blockedThreads"`
	PendingPermissions int     `json:"pendingPermissions"`
	WorktreeCount      int     `json:"worktreeCount"`
	CollectedAt        string  `json:"collectedAt"`
}

type NodeAlert struct {
	ID           string `json:"id"`
	NodeID       string `json:"nodeId"`
	Severity     string `json:"severity"` // info | warning | error
	Title        string `json:"title"`
	Message      string `json:"message"`
	ThreadID     string `json:"threadId,omitempty"`
	PermissionID string `json:"permissionId,omitempty"`
	CreatedAt    string `json:"createdAt"`
}

// ============================================================================
// Sync Params & Results
// ============================================================================

type SyncHelloParams struct {
	ClientName    string `json:"clientName"`
	ClientVersion string `json:"clientVersion"`
	LastEventID   int64  `json:"lastEventId,omitempty"`
}

type SyncHelloResult struct {
	Node          NodeInfo      `json:"node"`
	LatestEventID int64         `json:"latestEventId"`
	MissedEvents  []StoredEvent `json:"missedEvents"`
	Truncated     bool          `json:"truncated"`
}

type SyncReplayParams struct {
	LastEventID int64 `json:"lastEventId"`
	Limit       int   `json:"limit,omitempty"`
}

type SyncReplayResult struct {
	Events        []StoredEvent `json:"events"`
	LatestEventID int64         `json:"latestEventId"`
	HasMore       bool          `json:"hasMore"`
}

// ============================================================================
// SSH & Port Forward Models
// ============================================================================

type SSHTargetConfig struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	Host          string `json:"host"`
	Hostname      string `json:"hostname"`
	User          string `json:"user"`
	Port          int    `json:"port"`
	IdentityFile  string `json:"identityFile,omitempty"`
	ProxyJump     string `json:"proxyJump,omitempty"`
	ControlMaster bool   `json:"controlMaster"`
	AutoBootstrap bool   `json:"autoBootstrap"`
	RemoteBinPath string `json:"remoteBinPath,omitempty"`
	Source        string `json:"source"` // ssh_config | manual
	Status        string `json:"status"` // online | connecting | offline | error
	RTTMs         int64  `json:"rttMs,omitempty"`
	RemoteOS      string `json:"remoteOs,omitempty"`
	RemoteArch    string `json:"remoteArch,omitempty"`
	RemoteVersion string `json:"remoteVersion,omitempty"`
	LastError     string `json:"lastError,omitempty"`
	UpdatedAt     string `json:"updatedAt,omitempty"`
}

type SSHListTargetsParams struct {
	IncludeConfig bool `json:"includeConfig,omitempty"`
}

type SSHListTargetsResult struct {
	Targets []SSHTargetConfig `json:"targets"`
}

type SSHUpsertTargetParams struct {
	ID            string `json:"id,omitempty"`
	Name          string `json:"name"`
	Host          string `json:"host"`
	Hostname      string `json:"hostname"`
	User          string `json:"user"`
	Port          int    `json:"port,omitempty"`
	IdentityFile  string `json:"identityFile,omitempty"`
	ProxyJump     string `json:"proxyJump,omitempty"`
	ControlMaster bool   `json:"controlMaster,omitempty"`
	AutoBootstrap bool   `json:"autoBootstrap,omitempty"`
	RemoteBinPath string `json:"remoteBinPath,omitempty"`
}

type SSHUpsertTargetResult struct {
	Target SSHTargetConfig `json:"target"`
}

type SSHDeleteTargetParams struct {
	ID string `json:"id"`
}

type SSHDeleteTargetResult struct {
	Deleted bool `json:"deleted"`
}

type PortForward struct {
	ID           string `json:"id"`
	TargetID     string `json:"targetId"`
	WorktreeID   string `json:"worktreeId,omitempty"`
	RemoteHost   string `json:"remoteHost"`
	RemotePort   int    `json:"remotePort"`
	LocalPort    int    `json:"localPort"`
	ProxyURL     string `json:"proxyUrl"`
	Label        string `json:"label,omitempty"`
	AutoDetected bool   `json:"autoDetected"`
	Status       string `json:"status"` // active | closed | error
	CreatedAt    string `json:"createdAt"`
}

// ============================================================================
// Repository, Worktree & Checkpoint Models
// ============================================================================

type MCPServerConfig struct {
	Command string            `json:"command" yaml:"command"`
	Args    []string          `json:"args,omitempty" yaml:"args,omitempty"`
	Env     map[string]string `json:"env,omitempty" yaml:"env,omitempty"`
	URL     string            `json:"url,omitempty" yaml:"url,omitempty"`
	Enabled *bool             `json:"enabled,omitempty" yaml:"enabled,omitempty"`
}

type WorktreeProjectConfig struct {
	SharedDirectories []string `json:"sharedDirectories,omitempty" yaml:"sharedDirectories,omitempty"`
	SetupCommands     []string `json:"setupCommands,omitempty" yaml:"setupCommands,omitempty"`
	EnvPassthrough    []string `json:"envPassthrough,omitempty" yaml:"envPassthrough,omitempty"`
	Ports             []int    `json:"ports,omitempty" yaml:"ports,omitempty"`
	DefaultAgent      string   `json:"defaultAgent,omitempty" yaml:"defaultAgent,omitempty"`
	BaseDir           string   `json:"baseDir,omitempty" yaml:"baseDir,omitempty"`
}

type AgentProjectConfig struct {
	DefaultProvider string `json:"defaultProvider,omitempty" yaml:"defaultProvider,omitempty"`
	DefaultPolicy   string `json:"defaultPolicy,omitempty" yaml:"defaultPolicy,omitempty"`
}

type ProverProjectConfig struct {
	Worktree   *WorktreeProjectConfig     `json:"worktree,omitempty" yaml:"worktree,omitempty"`
	Agent      *AgentProjectConfig        `json:"agent,omitempty" yaml:"agent,omitempty"`
	MCPServers map[string]MCPServerConfig `json:"mcpServers,omitempty" yaml:"mcpServers,omitempty"`
}

type Repository struct {
	Kind          string               `json:"kind,omitempty"`
	ID            string               `json:"id"`
	Name          string               `json:"name"`
	Path          string               `json:"path"`
	DefaultBranch string               `json:"defaultBranch"`
	RemoteURL     string               `json:"remoteUrl,omitempty"`
	AddedAt       string               `json:"addedAt"`
	Config        *ProverProjectConfig `json:"config,omitempty"`
}

type RepoAddParams struct {
	Kind string `json:"kind,omitempty"`
	Path string `json:"path"`
	Name string `json:"name,omitempty"`
}

type RepoAddResult struct {
	SelectedPath string     `json:"selectedPath,omitempty"`
	Repository   Repository `json:"repository"`
}

type RepoListResult struct {
	Repositories []Repository `json:"repositories"`
}

type RepoRemoveParams struct {
	ID string `json:"id"`
}

type RepoRemoveResult struct {
	Removed bool `json:"removed"`
}

type SharedDirectoryLink struct {
	RelativePath string `json:"relativePath"`
	SourcePath   string `json:"sourcePath"`
	LinkPath     string `json:"linkPath"`
	Kind         string `json:"kind"` // symlink | junction
}

type Worktree struct {
	Capabilities []string              `json:"capabilities,omitempty"`
	Kind         string                `json:"kind,omitempty"`
	ID           string                `json:"id"`
	RepoID       string                `json:"repoId"`
	Name         string                `json:"name"`
	Branch       string                `json:"branch"`
	BaseBranch   string                `json:"baseBranch"`
	Path         string                `json:"path"`
	TargetID     string                `json:"targetId"`
	IsMain       bool                  `json:"isMain"`
	SharedLinks  []SharedDirectoryLink `json:"sharedLinks,omitempty"`
	Status       string                `json:"status"` // ready | creating | removing | error
	Ahead        int                   `json:"ahead"`
	Behind       int                   `json:"behind"`
	Additions    int                   `json:"additions"`
	Deletions    int                   `json:"deletions"`
	CreatedAt    string                `json:"createdAt"`
}

type WorktreeListParams struct {
	RepoID string `json:"repoId,omitempty"`
}

type FolderLink struct {
	RepoID   string `json:"repoId"`
	ThreadID string `json:"threadId,omitempty"`
	TargetID string `json:"targetId"`
}
type WorktreeListResult struct {
	FolderLinks []FolderLink `json:"folderLinks,omitempty"`
	Worktrees   []Worktree   `json:"worktrees"`
}

type Checkpoint struct {
	ID           string `json:"id"`
	ThreadID     string `json:"threadId"`
	WorktreeID   string `json:"worktreeId"`
	Turn         int    `json:"turn"`
	Ref          string `json:"ref"`
	CommitSHA    string `json:"commitSha"`
	Summary      string `json:"summary"`
	FilesChanged int    `json:"filesChanged"`
	Additions    int    `json:"additions"`
	Deletions    int    `json:"deletions"`
	CreatedAt    string `json:"createdAt"`
}

// ============================================================================
// PTY Models & Params
// ============================================================================

type PTYSession struct {
	InternalMirror  bool   `json:"internalMirror,omitempty"`
	ID              string `json:"id"`
	WorktreeID      string `json:"worktreeId,omitempty"`
	TargetID        string `json:"targetId"`
	Title           string `json:"title"`
	Shell           string `json:"shell"`
	Cwd             string `json:"cwd"`
	Cols            int    `json:"cols"`
	Rows            int    `json:"rows"`
	PID             int    `json:"pid"`
	Status          string `json:"status"` // running | exited
	ExitCode        *int   `json:"exitCode,omitempty"`
	AttachedClients int    `json:"attachedClients"`
	BufferBytes     int    `json:"bufferBytes"`
	CreatedAt       string `json:"createdAt"`
	ExitedAt        string `json:"exitedAt,omitempty"`
}

type PTYCreateParams struct {
	WorktreeID string            `json:"worktreeId,omitempty"`
	TargetID   string            `json:"targetId,omitempty"`
	Title      string            `json:"title,omitempty"`
	Shell      string            `json:"shell,omitempty"`
	Args       []string          `json:"args,omitempty"`
	Cwd        string            `json:"cwd,omitempty"`
	Env        map[string]string `json:"env,omitempty"`
	Cols       int               `json:"cols,omitempty"`
	Rows       int               `json:"rows,omitempty"`
}

type PTYCreateResult struct {
	Session PTYSession `json:"session"`
}

type PTYListParams struct {
	WorktreeID string `json:"worktreeId,omitempty"`
}

type PTYListResult struct {
	Sessions []PTYSession `json:"sessions"`
}

type PTYAttachParams struct {
	SessionID string `json:"sessionId"`
	SinceSeq  uint64 `json:"sinceSeq,omitempty"`
}

type PTYAttachResult struct {
	Controlling    bool       `json:"controlling"`
	Session        PTYSession `json:"session"`
	SnapshotBase64 string     `json:"snapshotBase64"`
	Seq            uint64     `json:"seq"`
	DroppedBytes   uint64     `json:"droppedBytes"`
}

type PTYDetachParams struct {
	SessionID string `json:"sessionId"`
}

type PTYDetachResult struct {
	Detached bool `json:"detached"`
}

type PTYInputParams struct {
	SessionID  string `json:"sessionId"`
	Data       string `json:"data,omitempty"`
	DataBase64 string `json:"dataBase64,omitempty"`
}

type PTYInputResult struct {
	BytesWritten int `json:"bytesWritten"`
}

type PTYResizeParams struct {
	SessionID string `json:"sessionId"`
	Cols      int    `json:"cols"`
	Rows      int    `json:"rows"`
}

type PTYResizeResult struct {
	Cols int `json:"cols"`
	Rows int `json:"rows"`
}

type PTYKillParams struct {
	SessionID string `json:"sessionId"`
	Signal    string `json:"signal,omitempty"` // SIGTERM | SIGKILL | SIGINT
}

type PTYKillResult struct {
	Killed bool `json:"killed"`
}

type PTYOutputNotification struct {
	SessionID    string `json:"sessionId"`
	DataBase64   string `json:"dataBase64"`
	Seq          uint64 `json:"seq"`
	DroppedBytes uint64 `json:"droppedBytes,omitempty"`
}

type PTYExitNotification struct {
	SessionID string `json:"sessionId"`
	ExitCode  int    `json:"exitCode"`
	Signal    string `json:"signal,omitempty"`
	ExitedAt  string `json:"exitedAt"`
}

// ============================================================================
// Thread, Events & Permission Models
// ============================================================================

type Thread struct {
	CodexThreadID   string `json:"-"` // Host-only binding to an official Codex thread.
	ID              string `json:"id"`
	WorktreeID      string `json:"worktreeId"`
	RepoID          string `json:"repoId"`
	TargetID        string `json:"targetId"`
	Title           string `json:"title"`
	Provider        string `json:"provider"`
	RoleID          string `json:"roleId,omitempty"`
	ProfileID       string `json:"profileId,omitempty"`
	Model           string `json:"model"`
	ReasoningEffort string `json:"reasoningEffort,omitempty"`
	Status          string `json:"status"`   // working | blocked | idle | error | quota_exhausted
	ViewMode        string `json:"viewMode"` // chat | raw_cli
	Policy          string `json:"policy"`   // supervised | auto_edit | full_access
	PTYSessionID    string `json:"ptySessionId,omitempty"`
	TurnCount       int    `json:"turnCount"`
	Additions       int    `json:"additions"`
	Deletions       int    `json:"deletions"`
	InputTokens     int64  `json:"inputTokens"`
	OutputTokens    int64  `json:"outputTokens"`
	CreatedAt       string `json:"createdAt"`
	UpdatedAt       string `json:"updatedAt"`
}

type ThreadEvent struct {
	ID        string          `json:"id"`
	EventID   int64           `json:"eventId,omitempty"`
	ThreadID  string          `json:"threadId"`
	Turn      int             `json:"turn"`
	Kind      string          `json:"kind"`
	Timestamp string          `json:"timestamp"`
	Payload   json.RawMessage `json:"payload"`
}

type PermissionRequest struct {
	Single      bool   `json:"single,omitempty"`
	ID          string `json:"id"`
	ThreadID    string `json:"threadId"`
	WorktreeID  string `json:"worktreeId"`
	NodeID      string `json:"nodeId"`
	ActionKind  string `json:"actionKind"`
	Title       string `json:"title"`
	Description string `json:"description,omitempty"`
	Command     string `json:"command,omitempty"`
	FilePath    string `json:"filePath,omitempty"`
	DiffPreview string `json:"diffPreview,omitempty"`
	ToolName    string `json:"toolName,omitempty"`
	Source      string `json:"source"` // acp | mcp | native
	Status      string `json:"status"` // pending | resolved
	Decision    string `json:"decision,omitempty"`
	Reason      string `json:"reason,omitempty"`
	CreatedAt   string `json:"createdAt"`
	ResolvedAt  string `json:"resolvedAt,omitempty"`
}

type ThreadListParams struct {
	WorktreeID string `json:"worktreeId,omitempty"`
	RepoID     string `json:"repoId,omitempty"`
}

type ThreadListResult struct {
	Threads []Thread `json:"threads"`
}

type ThreadEventsParams struct {
	ThreadID     string `json:"threadId"`
	AfterEventID int64  `json:"afterEventId,omitempty"`
	Limit        int    `json:"limit,omitempty"`
}

type ThreadEventsResult struct {
	Events []ThreadEvent `json:"events"`
}

type PermissionListParams struct {
	ThreadID string `json:"threadId,omitempty"`
	Status   string `json:"status,omitempty"` // pending | resolved | all
}

type PermissionListResult struct {
	Permissions []PermissionRequest `json:"permissions"`
}

// GitEnabled treats pre-platform records as Git roots.
func (w Worktree) GitEnabled() bool { return w.Kind == "" || w.Kind == "git" || w.Kind == "worktree" }
