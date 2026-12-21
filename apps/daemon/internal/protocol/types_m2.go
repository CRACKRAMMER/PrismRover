package protocol

import (
	"encoding/json"

	"github.com/prism-rover/prover/apps/daemon/internal/platform"
)

// ============================================================================
// Milestone 2: SSH & Port Forwarding RPC Params / Results
// ============================================================================

type SSHConnectParams struct {
	TargetID      string `json:"targetId"`
	Passphrase    string `json:"passphrase,omitempty"`
	AutoBootstrap *bool  `json:"autoBootstrap,omitempty"`
}

type SSHConnectResult struct {
	Target    SSHTargetConfig `json:"target"`
	Connected bool            `json:"connected"`
	RemoteURL string          `json:"remoteUrl,omitempty"`
	RTTMs     int64           `json:"rttMs"`
}

type SSHBootstrapParams struct {
	TargetID     string `json:"targetId"`
	ForceUpgrade bool   `json:"forceUpgrade,omitempty"`
}

type SSHBootstrapResult struct {
	TargetID      string   `json:"targetId"`
	RemoteOS      string   `json:"remoteOs"`
	RemoteArch    string   `json:"remoteArch"`
	RemoteBinPath string   `json:"remoteBinPath"`
	Version       string   `json:"version"`
	Started       bool     `json:"started"`
	Logs          []string `json:"logs"`
}

type SSHManageRemoteParams struct {
	TargetID string `json:"targetId"`
	Action   string `json:"action"` // status | upgrade | stop | clean
}

type SSHManageRemoteResult struct {
	TargetID string `json:"targetId"`
	Action   string `json:"action"` // status | upgrade | stop | clean
	OK       bool   `json:"ok"`
	Version  string `json:"version,omitempty"`
	Running  *bool  `json:"running,omitempty"`
	Output   string `json:"output"`
}

type PortForwardParams struct {
	TargetID   string `json:"targetId,omitempty"`
	WorktreeID string `json:"worktreeId,omitempty"`
	RemoteHost string `json:"remoteHost,omitempty"`
	RemotePort int    `json:"remotePort"`
	LocalPort  int    `json:"localPort,omitempty"`
	Label      string `json:"label,omitempty"`
}

type PortForwardResult struct {
	Forward PortForward `json:"forward"`
}

type PortListParams struct {
	WorktreeID string `json:"worktreeId,omitempty"`
	TargetID   string `json:"targetId,omitempty"`
}

type PortListResult struct {
	Forwards []PortForward `json:"forwards"`
}

type PortUnforwardParams struct {
	ID string `json:"id"`
}

type PortUnforwardResult struct {
	Closed bool `json:"closed"`
}

// ============================================================================
// Milestone 2: Worktree, Git Review, Filesystem & Checkpoints
// ============================================================================

type WorktreeCreateParams struct {
	Isolated         bool   `json:"-"`
	RepoID           string `json:"repoId"`
	Branch           string `json:"branch"`
	BaseBranch       string `json:"baseBranch,omitempty"`
	Name             string `json:"name,omitempty"`
	TargetID         string `json:"targetId,omitempty"`
	RunSetupCommands *bool  `json:"runSetupCommands,omitempty"`
}

type WorktreeCreateResult struct {
	Worktree  Worktree `json:"worktree"`
	SetupLogs []string `json:"setupLogs,omitempty"`
}

type WorktreeRemoveParams struct {
	WorktreeID   string `json:"worktreeId"`
	Force        bool   `json:"force,omitempty"`
	DeleteBranch bool   `json:"deleteBranch,omitempty"`
}

type WorktreeRemoveResult struct {
	Removed bool `json:"removed"`
}

type GitFileStatus struct {
	Path           string `json:"path"`
	OldPath        string `json:"oldPath,omitempty"`
	IndexStatus    string `json:"indexStatus"`
	WorktreeStatus string `json:"worktreeStatus"`
	Staged         bool   `json:"staged"`
	Additions      int    `json:"additions"`
	Deletions      int    `json:"deletions"`
	Binary         bool   `json:"binary,omitempty"`
}

type GitStatusParams struct {
	WorktreeID string `json:"worktreeId"`
}

type GitStatusResult struct {
	IndexTree  string          `json:"indexTree,omitempty"`
	WorktreeID string          `json:"worktreeId"`
	Branch     string          `json:"branch"`
	HeadSHA    string          `json:"headSha"`
	Upstream   string          `json:"upstream,omitempty"`
	Ahead      int             `json:"ahead"`
	Behind     int             `json:"behind"`
	Clean      bool            `json:"clean"`
	Files      []GitFileStatus `json:"files"`
}

type GitDiffLine struct {
	Type    string `json:"type"` // context | add | del | hunk
	OldLine int    `json:"oldLine,omitempty"`
	NewLine int    `json:"newLine,omitempty"`
	Content string `json:"content"`
}

type GitDiffHunk struct {
	Header   string        `json:"header"`
	OldStart int           `json:"oldStart"`
	OldCount int           `json:"oldCount"`
	NewStart int           `json:"newStart"`
	NewCount int           `json:"newCount"`
	Lines    []GitDiffLine `json:"lines"`
}

type GitFileDiff struct {
	Path      string        `json:"path"`
	OldPath   string        `json:"oldPath,omitempty"`
	Status    string        `json:"status"` // modified | added | deleted | renamed | binary
	Additions int           `json:"additions"`
	Deletions int           `json:"deletions"`
	Language  string        `json:"language,omitempty"`
	Hunks     []GitDiffHunk `json:"hunks"`
	RawPatch  string        `json:"rawPatch,omitempty"`
}

type GitDiffParams struct {
	WorktreeID string `json:"worktreeId"`
	Staged     bool   `json:"staged,omitempty"`
	Path       string `json:"path,omitempty"`
	BaseRef    string `json:"baseRef,omitempty"`
}

type GitDiffResult struct {
	WorktreeID     string        `json:"worktreeId"`
	BaseRef        string        `json:"baseRef,omitempty"`
	Staged         bool          `json:"staged"`
	Files          []GitFileDiff `json:"files"`
	TotalAdditions int           `json:"totalAdditions"`
	TotalDeletions int           `json:"totalDeletions"`
}

type GitStageParams struct {
	WorktreeID string   `json:"worktreeId"`
	Paths      []string `json:"paths,omitempty"`
	Unstage    bool     `json:"unstage,omitempty"`
	All        bool     `json:"all,omitempty"`
	Patch      string   `json:"patch,omitempty"`
}

type GitUnstageParams struct {
	WorktreeID string   `json:"worktreeId"`
	Paths      []string `json:"paths,omitempty"`
	All        bool     `json:"all,omitempty"`
}

type GitCommitParams struct {
	OperationID string          `json:"operationId,omitempty"`
	Expected    *GitExpectation `json:"expected,omitempty"`
	WorktreeID  string          `json:"worktreeId"`
	Message     string          `json:"message"`
	Amend       bool            `json:"amend,omitempty"`
}

type GitCommitResult struct {
	CommitSHA string `json:"commitSha"`
	Summary   string `json:"summary"`
}

type GitDraftCommitParams struct {
	WorktreeID string `json:"worktreeId"`
	Provider   string `json:"provider,omitempty"`
}

type GitDraftCommitResult struct {
	Subject string `json:"subject"`
	Body    string `json:"body"`
}

type GitExpectation struct {
	Branch    string `json:"branch"`
	HeadSHA   string `json:"headSha"`
	IndexTree string `json:"indexTree"`
}

type GitPushParams struct {
	OperationID string `json:"operationId,omitempty"`
	CommitSHA   string `json:"commitSha,omitempty"`
	WorktreeID  string `json:"worktreeId"`
	Remote      string `json:"remote,omitempty"`
	Branch      string `json:"branch,omitempty"`
	SetUpstream bool   `json:"setUpstream,omitempty"`
}

type GitPushResult struct {
	Pushed bool   `json:"pushed"`
	Output string `json:"output"`
}

type FileEntry struct {
	Path    string `json:"path"`
	Name    string `json:"name"`
	IsDir   bool   `json:"isDir"`
	Size    int64  `json:"size"`
	ModTime string `json:"modTime"`
}

type FSListTreeParams struct {
	WorktreeID string `json:"worktreeId"`
	Path       string `json:"path,omitempty"`
}

type FSListTreeResult struct {
	Entries []FileEntry `json:"entries"`
}

type FSReadFileParams struct {
	WorktreeID string `json:"worktreeId"`
	Path       string `json:"path"`
}

type FSReadFileResult struct {
	Revision string `json:"revision,omitempty"`
	Path     string `json:"path"`
	Content  string `json:"content"`
	Encoding string `json:"encoding"` // utf-8 | base64
	Size     int64  `json:"size"`
}

type FSWriteFileParams struct {
	ExpectedRevision string `json:"expectedRevision,omitempty"`
	WorktreeID       string `json:"worktreeId"`
	Path             string `json:"path"`
	Content          string `json:"content"`
	Encoding         string `json:"encoding,omitempty"` // utf-8 | base64
}

type FSWriteFileResult struct {
	Revision     string `json:"revision,omitempty"`
	Path         string `json:"path"`
	BytesWritten int    `json:"bytesWritten"`
}

type CheckpointListParams struct {
	ThreadID string `json:"threadId"`
}

type CheckpointListResult struct {
	Checkpoints []Checkpoint `json:"checkpoints"`
}

type CheckpointDiffParams struct {
	CheckpointID string `json:"checkpointId"`
}

type CheckpointRollbackParams struct {
	ExpectedRevision     string `json:"expectedRevision,omitempty"`
	ThreadID             string `json:"threadId"`
	CheckpointID         string `json:"checkpointId"`
	TruncateConversation bool   `json:"truncateConversation,omitempty"`
}

type CheckpointRollbackResult struct {
	BackupRef      string     `json:"backupRef"`
	RestoredThread *Thread    `json:"restoredThread,omitempty"`
	RolledBack     bool       `json:"rolledBack"`
	Checkpoint     Checkpoint `json:"checkpoint"`
	RestoredTurn   int        `json:"restoredTurn"`
}

type FSChangedNotification struct {
	WorktreeID string   `json:"worktreeId"`
	Paths      []string `json:"paths"`
	Timestamp  string   `json:"timestamp"`
}

// ============================================================================
// Milestone 2: Multi-Agent Threads, Inline Review & Permissions
// ============================================================================

type InlineReference struct {
	WorkspaceID string          `json:"workspaceId"`
	Key         string          `json:"key"`
	Value       json.RawMessage `json:"value"`
}

type ContextAttachment struct {
	Extension      *InlineReference `json:"extension,omitempty"`
	RefID          string           `json:"refId,omitempty"`
	Mime           string           `json:"mime,omitempty"`
	SourceID       string           `json:"sourceId,omitempty"`
	SourcePath     string           `json:"sourcePath,omitempty"`
	SourceRevision string           `json:"sourceRevision,omitempty"`
	SourceThread   string           `json:"sourceThread,omitempty"`
	SourceEvent    string           `json:"sourceEvent,omitempty"`
	SourceEvents   []string         `json:"sourceEvents,omitempty"`
	Type           string           `json:"type"` // file | terminal | diff_comment | mcp | project
	Label          string           `json:"label"`
	Path           string           `json:"path,omitempty"`
	LineStart      int              `json:"lineStart,omitempty"`
	LineEnd        int              `json:"lineEnd,omitempty"`
	Snippet        string           `json:"snippet,omitempty"`
	Content        string           `json:"content,omitempty"`
}

type InlineDiffComment struct {
	ID          string `json:"id"`
	ThreadID    string `json:"threadId"`
	WorktreeID  string `json:"worktreeId"`
	FilePath    string `json:"filePath"`
	Side        string `json:"side"` // old | new
	LineStart   int    `json:"lineStart"`
	LineEnd     int    `json:"lineEnd"`
	CodeSnippet string `json:"codeSnippet"`
	Comment     string `json:"comment"`
	CreatedAt   string `json:"createdAt"`
}

type PlanStep struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Status string `json:"status"` // pending | in_progress | done | skipped
}

// ============================================================================
// Milestone 2.5a: Named API Profiles (Host-Local 0600, Masked to Clients)
// ============================================================================

type APIProfile struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	Protocol       string `json:"protocol"` // openai_compat | anthropic | gemini
	BaseURL        string `json:"baseUrl"`
	APIKeyMasked   string `json:"apiKeyMasked"`
	HasAPIKey      bool   `json:"hasApiKey"`
	Model          string `json:"model"`
	MaxTokens      int    `json:"maxTokens"`
	ContextWindow  int    `json:"contextWindow"`
	CLIPassthrough bool   `json:"cliPassthrough"`
	CreatedAt      string `json:"createdAt"`
	UpdatedAt      string `json:"updatedAt"`
}

type ProviderListProfilesResult struct {
	Profiles []APIProfile `json:"profiles"`
}

type ProviderUpsertProfileParams struct {
	ID             string `json:"id,omitempty"`
	Name           string `json:"name"`
	Protocol       string `json:"protocol"` // openai_compat | anthropic | gemini
	BaseURL        string `json:"baseUrl"`
	APIKey         string `json:"apiKey,omitempty"`
	Model          string `json:"model"`
	MaxTokens      int    `json:"maxTokens,omitempty"`
	ContextWindow  int    `json:"contextWindow,omitempty"`
	CLIPassthrough *bool  `json:"cliPassthrough,omitempty"`
}

type ProviderUpsertProfileResult struct {
	Profile APIProfile `json:"profile"`
}

type ProviderDeleteProfileParams struct {
	ID string `json:"id"`
}

type ProviderDeleteProfileResult struct {
	Deleted bool `json:"deleted"`
}

type ProviderTestProfileParams struct {
	ID       string `json:"id,omitempty"`
	Protocol string `json:"protocol,omitempty"`
	BaseURL  string `json:"baseUrl,omitempty"`
	APIKey   string `json:"apiKey,omitempty"`
	Model    string `json:"model,omitempty"`
}

type ProviderTestProfileResult struct {
	ModelListed *bool  `json:"modelListed,omitempty"`
	OK          bool   `json:"ok"`
	RTTMs       int64  `json:"rttMs"`
	StatusCode  int    `json:"statusCode"`
	Model       string `json:"model,omitempty"`
	Message     string `json:"message"`
}

type HistoryMessage struct {
	Role string `json:"role"`
	Text string `json:"text"`
}

type ThreadCreateParams struct {
	History         []HistoryMessage `json:"history,omitempty"`
	WorktreeID      string           `json:"worktreeId"`
	Title           string           `json:"title,omitempty"`
	Provider        string           `json:"provider"`
	RoleID          string           `json:"roleId,omitempty"`
	ProfileID       string           `json:"profileId,omitempty"`
	Model           string           `json:"model,omitempty"`
	ReasoningEffort string           `json:"reasoningEffort,omitempty"`
	Policy          string           `json:"policy,omitempty"`
	ViewMode        string           `json:"viewMode,omitempty"`
}

type ThreadCreateResult struct {
	Thread Thread `json:"thread"`
}

type ThreadGetParams struct {
	ThreadID string `json:"threadId"`
}

type ThreadGetResult struct {
	Thread             Thread              `json:"thread"`
	Events             []ThreadEvent       `json:"events"`
	Checkpoints        []Checkpoint        `json:"checkpoints"`
	PendingPermissions []PermissionRequest `json:"pendingPermissions"`
	PendingQuestions   []QuestionRequest   `json:"pendingQuestions,omitempty"`
}

type ThreadPromptParams struct {
	Context     *platform.Snapshot  `json:"context,omitempty"`
	ScheduleID  string              `json:"-"`
	ScheduleAt  int64               `json:"-"`
	Claim       string              `json:"-"`
	Answer      bool                `json:"-"`
	Scheduled   bool                `json:"-"`
	GrillMe     bool                `json:"grillMe,omitempty"`
	ThreadID    string              `json:"threadId"`
	Text        string              `json:"text"`
	Mode        string              `json:"mode,omitempty"` // plan | execute
	Attachments []ContextAttachment `json:"attachments,omitempty"`
}

type ThreadPromptResult struct {
	Turn     int  `json:"turn"`
	Accepted bool `json:"accepted"`
}

type ThreadCancelParams struct {
	ThreadID string `json:"threadId"`
}

type ThreadCancelResult struct {
	Cancelled bool `json:"cancelled"`
}

type ThreadSetViewModeParams struct {
	ThreadID string `json:"threadId"`
	ViewMode string `json:"viewMode"` // chat | raw_cli
}

type ThreadSetViewModeResult struct {
	Thread       Thread `json:"thread"`
	PTYSessionID string `json:"ptySessionId,omitempty"`
}

type ThreadSetPolicyParams struct {
	ThreadID string `json:"threadId"`
	Policy   string `json:"policy"` // request_review | auto | turbo (legacy: supervised | auto_edit | full_access)
}

type ThreadSetPolicyResult struct {
	Thread             Thread `json:"thread"`
	RestartRecommended bool   `json:"restartRecommended,omitempty"`
	RestartReason      string `json:"restartReason,omitempty"`
}

type ThreadRestartParams struct {
	ThreadID        string `json:"threadId"`
	PreserveSummary *bool  `json:"preserveSummary,omitempty"`
}

type ThreadRestartResult struct {
	Thread Thread `json:"thread"`
}

type FSSearchFilesParams struct {
	WorktreeID string `json:"worktreeId"`
	Query      string `json:"query,omitempty"`
	Limit      int    `json:"limit,omitempty"`
}

type FSSearchFileItem struct {
	Path string `json:"path"`
	Size int64  `json:"size,omitempty"`
}

type FSSearchFilesResult struct {
	Files []FSSearchFileItem `json:"files"`
}

type AgentCommandItem struct {
	Name        string `json:"name"`
	Provider    string `json:"provider"`
	Category    string `json:"category"` // builtin | skill | command | mcp
	Description string `json:"description"`
	SourcePath  string `json:"sourcePath,omitempty"`
	ServerName  string `json:"serverName,omitempty"`
}

type AgentListCommandsParams struct {
	ThreadID   string `json:"threadId,omitempty"`
	WorktreeID string `json:"worktreeId,omitempty"`
	Provider   string `json:"provider"`
}

type AgentListCommandsResult struct {
	Commands []AgentCommandItem `json:"commands"`
}

type QuestionOption struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
	Recommended bool   `json:"recommended,omitempty"`
}

type QuestionItem struct {
	ID          string           `json:"id"`
	Prompt      string           `json:"prompt"`
	Context     string           `json:"context,omitempty"`
	MultiSelect bool             `json:"multiSelect"`
	Options     []QuestionOption `json:"options"`
	AllowCustom bool             `json:"allowCustom,omitempty"`
}

type QuestionRequest struct {
	ID         string              `json:"id"`
	ThreadID   string              `json:"threadId"`
	WorktreeID string              `json:"worktreeId"`
	NodeID     string              `json:"nodeId"`
	Source     string              `json:"source"` // grill_me | claude_code | codex | api
	Title      string              `json:"title,omitempty"`
	StepIndex  int                 `json:"stepIndex"`
	TotalSteps int                 `json:"totalSteps,omitempty"`
	Questions  []QuestionItem      `json:"questions"`
	Status     string              `json:"status"` // pending | answered | cancelled
	Answers    map[string][]string `json:"answers,omitempty"`
	CreatedAt  string              `json:"createdAt"`
	AnsweredAt string              `json:"answeredAt,omitempty"`
}

type QuestionAnswerParams struct {
	QuestionID string              `json:"questionId"`
	Answers    map[string][]string `json:"answers"`
	Cancelled  bool                `json:"cancelled,omitempty"`
}

type QuestionAnswerResult struct {
	Question QuestionRequest `json:"question"`
}

type QuestionNotification struct {
	Question QuestionRequest `json:"question"`
}

type ThreadHandoffParams struct {
	ThreadID          string `json:"threadId"`
	ToProvider        string `json:"toProvider"`
	ToRoleID          string `json:"toRoleId,omitempty"`
	ToProfileID       string `json:"toProfileId,omitempty"`
	ToModel           string `json:"toModel,omitempty"`
	ToReasoningEffort string `json:"toReasoningEffort,omitempty"`
	Instructions      string `json:"instructions,omitempty"`
}

type ThreadHandoffResult struct {
	Thread         Thread `json:"thread"`
	HandoffSummary string `json:"handoffSummary"`
}

type InlineDiffCommentInput struct {
	FilePath    string `json:"filePath"`
	Side        string `json:"side"` // old | new
	LineStart   int    `json:"lineStart"`
	LineEnd     int    `json:"lineEnd"`
	CodeSnippet string `json:"codeSnippet"`
	Comment     string `json:"comment"`
}

type ReviewSendInlineCommentsParams struct {
	ThreadID   string                   `json:"threadId"`
	WorktreeID string                   `json:"worktreeId"`
	Comments   []InlineDiffCommentInput `json:"comments"`
}

type ReviewSendInlineCommentsResult struct {
	InlineComments []InlineDiffComment `json:"inlineComments"`
	Turn           int                 `json:"turn"`
}

type PermissionResolveParams struct {
	PermissionID string `json:"permissionId"`
	Decision     string `json:"decision"` // allow_once | allow_always | deny
	Reason       string `json:"reason,omitempty"`
}

type PermissionResolveResult struct {
	Permission PermissionRequest `json:"permission"`
}

// ============================================================================
// Milestone 2: Push Notification Envelopes
// ============================================================================

type ThreadEventNotification struct {
	Event ThreadEvent `json:"event"`
}

type PermissionNotification struct {
	Permission PermissionRequest `json:"permission"`
}

type NodeAlertNotification struct {
	Alert NodeAlert `json:"alert"`
}

type NodeTelemetryNotification struct {
	Telemetry NodeTelemetry `json:"telemetry"`
}
