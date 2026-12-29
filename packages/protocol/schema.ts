/**
 * PrismRover (`prover` / `proverd`) WebSocket JSON-RPC 2.0 Protocol Contract.
 *
 * Single Source of Truth shared between the Rust v2 daemon (`crates/rover-protocol`, `apps/proverd`)
 * and the TypeScript/React/Tauri clients (`apps/web`, `apps/native`).
 */

export const PROTOCOL_VERSION = "1.0.0" as const;
export const DEFAULT_DAEMON_PORT = 7420 as const;
export const DEFAULT_PTY_BUFFER_BYTES = 8 * 1024 * 1024; // 8 MiB

// ============================================================================
// 1. JSON-RPC 2.0 Transport Envelope & Error Codes
// ============================================================================

export type JsonRpcVersion = "2.0";
export type JsonRpcId = string | number;

export const JsonRpcErrorCode = {
  // Standard JSON-RPC 2.0 errors
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,

  // PrismRover application errors (-32000 to -32099)
  Unauthorized: -32001,
  NotFound: -32004,
  Conflict: -32009,
  NotImplemented: -32010,
  PermissionDenied: -32013,
  PtyError: -32020,
  SshError: -32030,
  BootstrapFailed: -32031,
  GitError: -32040,
  AgentError: -32050,
  FilesystemError: -32060,
} as const;

export type JsonRpcErrorCodeValue =
  (typeof JsonRpcErrorCode)[keyof typeof JsonRpcErrorCode];

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcRequest<
  M extends RpcMethodName = RpcMethodName,
  P = RpcParams<M>,
> {
  jsonrpc: JsonRpcVersion;
  id: JsonRpcId;
  method: M;
  params?: P;
}

export interface JsonRpcSuccessResponse<R = unknown> {
  jsonrpc: JsonRpcVersion;
  id: JsonRpcId;
  result: R;
}

export interface JsonRpcErrorResponse {
  jsonrpc: JsonRpcVersion;
  id: JsonRpcId | null;
  error: JsonRpcError;
}

export type JsonRpcResponse<R = unknown> =
  | JsonRpcSuccessResponse<R>
  | JsonRpcErrorResponse;

/**
 * Server-initiated push notification over WebSocket.
 * Durable domain events carry a monotonically increasing `eventId` so clients
 * can seamlessly catch up via `lastEventId` after reconnect.
 */
export interface JsonRpcNotification<
  E extends PushEventName = PushEventName,
  D = PushEventPayload<E>,
> {
  jsonrpc: JsonRpcVersion;
  method: E;
  params: D;
  eventId?: number;
  timestamp?: string;
}

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcResponse
  | JsonRpcNotification;

// ============================================================================
// 2. Core Domain Models
// ============================================================================

export type TargetKind = "local" | "tailscale" | "ssh";
export type TargetStatus = "online" | "connecting" | "offline" | "error";

export interface NodeCapabilities {
  tsnet: boolean;
  ssh: boolean;
  pty: boolean;
  gitWorktree: boolean;
  acp: boolean;
  p2p: boolean;
  apiProfiles: boolean;
}

export interface NodeInfo {
  id: string;
  name: string;
  hostname: string;
  os: string;
  arch: string;
  version: string;
  commit: string;
  protocolVersion: string;
  mode: TargetKind;
  listenAddr: string;
  tsnetUrl?: string;
  dtlsFingerprint?: string;
  advertisedEndpoints?: string[];
  startedAt: string;
  uptimeSec: number;
  capabilities: NodeCapabilities;
}

export interface NodeTelemetry {
  nodeId: string;
  cpuPercent: number;
  memoryUsedBytes: number;
  memoryTotalBytes: number;
  goroutines: number;
  rttMs?: number;
  activePtys: number;
  activeThreads: number;
  blockedThreads: number;
  pendingPermissions: number;
  worktreeCount: number;
  collectedAt: string;
}

export interface SshTargetConfig {
  id: string;
  name: string;
  host: string;
  hostname: string;
  user: string;
  port: number;
  identityFile?: string;
  proxyJump?: string;
  controlMaster: boolean;
  autoBootstrap: boolean;
  remoteBinPath?: string;
  source: "ssh_config" | "manual";
  status: TargetStatus;
  rttMs?: number;
  remoteOs?: string;
  remoteArch?: string;
  remoteVersion?: string;
  lastError?: string;
  updatedAt?: string;
}

export interface PortForward {
  id: string;
  targetId: string;
  worktreeId?: string;
  remoteHost: string;
  remotePort: number;
  localPort: number;
  proxyUrl: string;
  label?: string;
  autoDetected: boolean;
  shareWithDevices?: boolean;
  status: "active" | "closed" | "error";
  createdAt: string;
}

export interface McpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  enabled?: boolean;
}

export interface ProverProjectConfig {
  worktree?: {
    sharedDirectories?: string[];
    setupCommands?: string[];
    envPassthrough?: string[];
    ports?: number[];
    defaultAgent?: AgentProvider;
    baseDir?: string;
  };
  agent?: {
    defaultProvider?: AgentProvider;
    defaultPolicy?: PermissionPolicy;
  };
  mcpServers?: Record<string, McpServerConfig>;
}

export type WorkspaceKind = "git" | "worktree" | "folder" | (string & {});
export interface Workspace {
  id: string;
  name: string;
  root: string;
  kind: WorkspaceKind;
  capabilities: string[];
  projectId: string;
  hostId: string;
  remote: boolean;
}
export interface Repository {
  kind?: WorkspaceKind;
  id: string;
  name: string;
  path: string;
  defaultBranch: string;
  remoteUrl?: string;
  addedAt: string;
  config?: ProverProjectConfig;
}

export interface SharedDirectoryLink {
  relativePath: string;
  sourcePath: string;
  linkPath: string;
  kind: "symlink" | "junction";
}

export interface FolderLink { repoId: string; threadId?: string; targetId: string }
export interface Worktree {
  kind?: WorkspaceKind;
  capabilities?: string[];
  id: string;
  repoId: string;
  name: string;
  branch: string;
  baseBranch: string;
  path: string;
  targetId: string;
  isMain: boolean;
  sharedLinks?: SharedDirectoryLink[];
  status: "ready" | "creating" | "removing" | "error";
  ahead: number;
  behind: number;
  additions: number;
  deletions: number;
  createdAt: string;
}

export type GitFileChangeCode =
  | ""
  | "T"
  | "M"
  | "A"
  | "D"
  | "R"
  | "C"
  | "U"
  | "?"
  | " ";

export interface GitFileStatus {
  path: string;
  oldPath?: string;
  conflict?: string;
  indexStatus: GitFileChangeCode;
  worktreeStatus: GitFileChangeCode;
  staged: boolean;
  additions: number;
  deletions: number;
  binary?: boolean;
}

export interface CommitReview {
  branch: string;
  headSha: string;
  indexTree: string;
}

export interface GitStatusResult {
  detached?: boolean;
  indexTree?: string;
  worktreeId: string;
  branch: string;
  headSha: string;
  upstream?: string;
  ahead: number;
  behind: number;
  clean: boolean;
  files: GitFileStatus[];
}

export interface GitDiffLine {
  type: "context" | "add" | "del" | "hunk";
  oldLine?: number;
  newLine?: number;
  content: string;
}

export interface ReviewedHunk {
  worktreeId: string;
  path: string;
  hunkIndex: number;
  reviewRevision: string;
  baseRef?: "HEAD";
}

export interface GitDiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: GitDiffLine[];
}

export interface GitFileDiff {
  preview?: "deferred" | "large" | "unavailable";
  countsUnknown?: boolean;
  /** Present for a live, reviewable host patch. */
  reviewRevision?: string;
  path: string;
  oldPath?: string;
  status: "modified" | "added" | "deleted" | "renamed" | "binary";
  additions: number;
  deletions: number;
  language?: string;
  hunks: GitDiffHunk[];
  rawPatch?: string;
  imageDiff?: {
    mime: string;
    oldBytes?: number;
    newBytes?: number;
    oldBase64?: string;
    newBase64?: string;
  };
}

export interface GitDiffResult {
  ignoreWhitespace?: boolean;
  worktreeId: string;
  baseRef?: string;
  staged: boolean;
  files: GitFileDiff[];
  totalAdditions: number;
  totalDeletions: number;
}

export interface FileEntry {
  path: string;
  name: string;
  isDir: boolean;
  size: number;
  modTime: string;
}

export interface Checkpoint {
  id: string;
  threadId: string;
  worktreeId: string;
  turn: number;
  ref: string;
  commitSha: string;
  summary: string;
  filesChanged: number;
  additions: number;
  deletions: number;
  createdAt: string;
}

export interface PtySession {
  internalMirror?: boolean;
  id: string;
  worktreeId?: string;
  targetId: string;
  title: string;
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
  pid: number;
  status: "running" | "exited";
  exitCode?: number;
  attachedClients: number;
  bufferBytes: number;
  createdAt: string;
  exitedAt?: string;
}

// ============================================================================
// 3. Multi-Coding-Agent, Events & Permission Models
// ============================================================================

// Provider IDs are host-scoped and may include owner-defined agents.
export type AgentProvider = string;
export interface CustomProvider {
  id: AgentProvider;
  label: string;
  protocol: "cli" | "acp" | "pi-rpc";
  command: string;
  args: string[];
  modelFlag?: string;
  models?: string[];
}
export interface AgentInfo {
  roleAccess?: "isolated" | "full" | "unsupported";
  blockedReason?: "configuration" | "allowlist" | "worktree";
  allowedWorktrees?: string[];
  id: AgentProvider;
  label: string;
  protocol: CustomProvider["protocol"] | "api";
  version?: string;
  available: boolean;
  custom: boolean;
  supportsModel: boolean;
  defaultModel?: string;
  reasoningEfforts?: string[];
  supportsPolicy: boolean;
  readOnly?: boolean;
  supportsMcp: boolean;
  path?: string;
  overridePath?: string;
  resolutionSource?: string;
  probeDiagnostic?: string;
  config?: CustomProvider;
}

export type ApiProfileProtocol = "openai_compat" | "anthropic" | "gemini";

export interface ApiProfile {
  id: string;
  name: string;
  protocol: ApiProfileProtocol;
  baseUrl: string;
  apiKeyMasked: string;
  hasApiKey: boolean;
  model: string;
  maxTokens: number;
  contextWindow: number;
  cliPassthrough: boolean;
  inputPricePerMtok?: number;
  cachedInputPricePerMtok?: number;
  outputPricePerMtok?: number;
  priceMultiplier?: number;
  createdAt: string;
  updatedAt: string;
}

export type ThreadStatus =
  | "working"
  | "blocked"
  | "idle"
  | "error"
  | "quota_exhausted";
/**
 * 3-tier Agent Access Modes (mapped cleanly to Codex / Claude Code / Native API):
 * - "request_review": strict approval for edits, shell commands, MCP writes & git push (legacy alias: "supervised")
 * - "auto": auto-allow workspace edits & safe commands; gate deletes, git push, untrusted shell & MCP (legacy alias: "auto_edit")
 * - "turbo": unattended execution inside isolated worktree with zero pauses (legacy alias: "full_access")
 */
export type PermissionPolicy = "request_review" | "auto" | "turbo";
export type PermissionDecision = "allow_once" | "allow_always" | "deny";
export type PermissionActionKind =
  | "host_automation"
  | "shell_command"
  | "shell"
  | "file_write"
  | "file_delete"
  | "mcp_tool"
  | "plugin_tool"
  | "plugin_read"
  | "browser_use"
  | "computer_use"
  | "verification"
  | "git_push"
  | "other";
export type ToolSource = "acp" | "mcp" | "native";

export type AgentCommandCategory = "builtin" | "skill" | "command" | "mcp";

export interface AgentCommandItem {
  name: string;
  provider: AgentProvider;
  category: AgentCommandCategory;
  description: string;
  sourcePath?: string;
  serverName?: string;
}

export interface QuestionOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface QuestionItem {
  id: string;
  prompt: string;
  context?: string;
  multiSelect: boolean;
  options: QuestionOption[];
  allowCustom?: boolean;
}

/** The exact revision released by this decision, not an arbitrary fresh snapshot. */
export interface DecisionCommit {
  threadId:string;
  worktreeId:string;
  turn:number;
  stateVersion:number;
  status:"idle"|"working";
}

/** Immutable revision of a pending prompt. Older, unkeyed callers receive no replay. */
export type DecisionSubmission = {
  decisionId: string;
  expected: {
    threadId: string;
    worktreeId: string;
    createdAt: string;
    turn: number;
    receiptScope: string;
  };
} | { decisionId?: never; expected?: never };

export interface QuestionRequest {
  id: string;
  threadId: string;
  worktreeId: string;
  nodeId: string;
  source: "grill_me" | "claude_code" | "codex" | "api" | "mcp";
  title?: string;
  stepIndex: number;
  totalSteps?: number;
  questions: QuestionItem[];
  status: "pending" | "answered" | "cancelled" | "timed_out";
  answers?: Record<string, string[]>;
  createdAt: string;
  answeredAt?: string;
}

export type Schedule={id:string;threadId:string;revision?:number;binding?:string;profileId?:string;model?:string;provider?:string;instanceId?:string;reasoningEffort?:string;repoId?:string;worktreeId?:string;targetStatus?:"bound"|"requiresBinding";missedPolicy?:"skip"|"catchup_latest";name:string;text:string;mode:"session"|"reuse"|"tree";every:"once"|"daily"|"weekly";next:number;enabled:boolean;running?:boolean;catchUp:boolean;history?:Array<{at:number;result:string;threadId?:string;manual?:boolean;nominalAt?:number;runId?:string}>};
export type SessionInfo={title?:string;version?:number; state?:"archived"|"archiving"|"removing"|"trash";removed?:number;queue:Array<{id:string;text:string;sending:boolean;revision?:number;state?:"queued"|"sending"|"blocked"|"uncertain";blockReason?:string;prompt?:RpcMethodMap["thread.prompt"]["params"]}>;paused:boolean};
export type Desk={version:number;cleanupSkipped?:Record<string,string>;sessions:Record<string,SessionInfo>;jobs:Schedule[];retention:number;power:string;awake:boolean;powerFailed:boolean};
// Owner-only job.review projection. Paired clients never receive provider settings.
export interface ScheduleDestination {
  threadId: string;
  repoId: string;
  worktreeId: string;
  branch: string;
  createdAt: string;
  provider: string;
  profileId: string;
  profileRevision: string;
  instanceId: string;
  instanceRevision: string;
  model: string;
  reasoningEffort: string;
  policy: string;
}
export type QueueReview={version:number;revision:number;checkoutBranch?:string;provider:string;model:string;profileId:string;policy:string;receiverHash:string};
export type DelegationRoute = {
  origin: string; child: string; turn: number; worktreeId: string; roleId: string;
  provider: string; model: string; profileId: string; instanceId: string; policy: string; reasoningEffort?: string;
};
export type DeskEdit={action:string;relay?:DelegationRoute;expectedVersion?:number;expectedRevision?:number;expectedTurn?:number;receiverHash?:string;scheduleMode?:Schedule["mode"];threadId?:string;confirm?:boolean;id?:string;ids?:string[];text?:string;job?:Schedule;days?:number;prompt?:RpcMethodMap["thread.prompt"]["params"];commandId?:string;manual?:boolean};
export interface ContextAttachment {
  onDemand?: boolean;
  refId?:string;mime?:string;
  sourceId?:string;
  sourcePath?:string;
  sourceRevision?:string;
  sourceThread?:string;
  sourceEvent?:string;
  sourceEvents?:string[];

  extension?: { workspaceId: string; key: string; value: Record<string, unknown> };
  type: "extension" | "file" | "terminal" | "diff_comment" | "thread_ref" | "mcp" | "project" | "device_excerpt" | "external" | "grant" | "image" | "browser";
  label: string;
  path?: string;
  lineStart?: number;
  lineEnd?: number;
  snippet?: string;
  content?: string;
}

export interface InlineDiffComment {
  id: string;
  threadId: string;
  worktreeId: string;
  filePath: string;
  side: "old" | "new";
  lineStart: number;
  lineEnd: number;
  codeSnippet: string;
  comment: string;
  createdAt: string;
}

export interface PermissionRequest {
  /** A companion can approve at most one action. */
  single?: boolean;
  /** The host withheld approval arguments. A redacted row is never actionable. */
  redacted?: boolean;
  hostOnly?: boolean;
  id: string;
  threadId: string;
  worktreeId: string;
  nodeId: string;
  actionKind: PermissionActionKind;
  title: string;
  description?: string;
  command?: string;
  filePath?: string;
  diffPreview?: string;
  toolName?: string;
  source: ToolSource;
  status: "pending" | "approved" | "denied" | "allowed" | "resolved";
  decision?: PermissionDecision;
  reason?: string;
  createdAt: string;
  resolvedAt?: string;
}

/** Organizational metadata only. Groups never grant history access. */
export interface ThreadGroup { id: string; name: string; revision: number }
export interface GroupMember {
  threadId: string;
  groupId: string | null;
  revision: number;
  title: string;
  project: string;
  updatedAt: string;
  active: boolean;
}
export interface ContinuationAccess { threadId: string; scopeId: string; epoch: number }
export interface ContinuationFetch { access: ContinuationAccess; revision: number }
export type ReadingTarget = { kind: "changes" | "files" | "terminal" } | { kind: "plan"; turn: number } | { kind: "file"; path: string };
export type DraftPart = { kind: "text"; value: string } | { kind: "missing" };
export type ContinuationSnapshot =
  | { kind: "chat"; parts: DraftPart[]; mode: "plan" | "execute" }
  | { kind: "reading"; eventId?: number | null; tabs: ReadingTarget[] }
  | { kind: "sheet"; path: string; baseRevision: string; cells: [string, string][] }
  | { kind: "document"; path: string; baseRevision: string; text: string };
export interface ContinuationHead {
  revision: number; parent: number; kind: ContinuationSnapshot["kind"];
  origin: "host" | "device"; own: boolean; savedAt: string;
}
export interface ContinuationStatus {
  access: ContinuationAccess; enabled: boolean; local: boolean;
  heads: ContinuationHead[]; devices?: string[];
}

export interface GroupDirectory {
  scopeId: string;
  revision: number;
  groups: ThreadGroup[];
  members: GroupMember[];
  canEdit: boolean;
}
export interface GroupChange {
  scopeId: string;
  operationId: string;
  change:
    | {kind:"move"; threadId:string; previousGroupId:string|null; expectedRevision:number; target:ThreadGroup|null}
    | {kind:"rename"; groupId:string; name:string; expectedRevision:number};
}
/** Optional, immediate association after an explicit PR submission. This
 * is never put through the offline queue of manual moves / renames. */
export interface ReviewLink {
  scopeId: string;
  operationId: string;
  change: { kind: "linkReview"; threadId: string; worktreeId: string; provider: "github" | "gitlab"; number: string };
}
export interface GroupReceipt {
  status: "applied"|"alreadyApplied"|"conflict"|"unavailable"|"hostChanged";
  revision: number;
}

export interface ThreadMark {
  threadId: string;
  markedDone: boolean;
  doneRevision: number;
}

export interface Thread {
  markedDone?: boolean;
  doneRevision?: number;
  id: string;
  worktreeId: string;
  repoId: string;
  targetId: string;
  title: string;
  provider: AgentProvider;
  roleId?: string;
  profileId?: string;
  model: string;
  reasoningEffort?: string;
  status: ThreadStatus;
  policy: PermissionPolicy;
  instanceId?: string;
  sideChatParentId?: string;
  adoptedSource?: string;
  turnCount: number;
  additions: number;
  deletions: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  estimatedCostUsd?: number;
  parentThreadId?: string;
  forkedFromEventId?: string;
  lifecycle?: "active" | "archiving" | "removing" | "archived" | "trashed";
  titleLocked?: boolean;
  stateVersion?: number;
  forkedTurn?: number;
  createdAt: string;
  updatedAt: string;
}

export interface MediaAttachment {
  kind: "image" | "video" | "audio";
  url: string;
  mime?: string;
  alt?: string;
  path?: string;
  width?: number;
  height?: number;
}

// ============================================================================
// 3.5 Rust v2 & Orca-Fusion Domain Models
// ============================================================================

export interface ContextCompactionRecord {
  id: string;
  threadId: string;
  turn: number;
  strategy: string;
  reason: string;
  beforeTokens: number;
  afterTokens: number;
  summaryMarkdown: string;
  createdAt: string;
}

export type UsageSourceKind =
  | "turn"
  | "swarm"
  | "compaction"
  | "judge"
  | "prediction"
  | "title"
  | "btw";

export interface UtilityModelTarget {
  mode: "local" | "api" | "cli";
  provider?: string;
  profileId?: string;
  model?: string;
}

export interface UtilityModelConfig {
  mode: "local" | "api" | "cli";
  provider?: string;
  profileId?: string;
  model?: string;
  autoTitleEnabled: boolean;
  promptPredictionEnabled: boolean;
  titleOverride?: UtilityModelTarget | null;
  predictionOverride?: UtilityModelTarget | null;
}

export interface UsageEntry {
  id: string;
  threadId: string;
  repoId: string;
  provider: string;
  model: string;
  turn: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens?: number;
  outputTokens: number;
  reasoningTokens?: number;
  estimatedCostUsd: number;
  reportedCostUsd?: number | null;
  source?: string;
  worktreeId?: string;
  profileId?: string;
  instanceId?: string;
  durationMs?: number;
  threadTitle?: string;
  repoName?: string;
  createdAt: string;
}

export interface UsageTotals {
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  estimatedCostUsd: number;
  cacheSavingsUsd: number;
  requestCount: number;
  unpricedRequestCount?: number;
}

export interface UsageDimensionRow {
  key: string;
  label: string;
  secondary?: string;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  estimatedCostUsd: number;
  requestCount: number;
  unpricedRequestCount?: number;
}

export interface UsageSeriesPoint {
  bucket: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  requestCount: number;
  unpricedRequestCount?: number;
}

export interface UsageAnalyticsResponse {
  range: "today" | "7d" | "30d" | "all";
  bucket: "day" | "week" | "month" | "quarter";
  totals: UsageTotals;
  today: UsageTotals;
  dailyBudgetUsd: number;
  budgetExceeded: boolean;
  series: UsageSeriesPoint[];
  byProvider: UsageDimensionRow[];
  byModel: UsageDimensionRow[];
  byRepo: UsageDimensionRow[];
  bySource: UsageDimensionRow[];
  topThreads: UsageDimensionRow[];
}

export interface UsageSummary {
  totalInputTokens: number;
  totalCachedInputTokens: number;
  totalCacheCreationTokens?: number;
  totalOutputTokens: number;
  totalReasoningTokens?: number;
  cacheHitRate: number;
  totalEstimatedCostUsd: number;
  dailyEstimatedCostUsd: number;
  cacheSavingsUsd?: number;
  dailyBudgetUsd: number;
  budgetExceeded: boolean;
  byProvider?: UsageDimensionRow[];
  entries: UsageEntry[];
}

export interface PolicyRules {
  revision?: string;
  pauseOnBudgetExceeded?: boolean;
  allowCommands: string[];
  denyCommands: string[];
  protectedPaths: string[];
  secretScanEnabled: boolean;
  computerUseEnabled?: boolean;
  maxAutoFixRetries: number;
  dailyBudgetUsd: number;
  compactionProfileId?: string;
  judgeProfileId?: string;
  utilityModel?: UtilityModelConfig;
}

export interface VerificationCheckResult {
  name: string;
  command: string;
  passed: boolean;
  exitCode: number;
  durationMs: number;
  outputTail: string;
}

export interface VerificationReport {
  id: string;
  worktreeId: string;
  threadId: string;
  turn: number;
  autoFixRound: number;
  passed: boolean;
  checks: VerificationCheckResult[];
  candidateRevision?: string;
  createdAt: string;
}

export interface NeedsYouItem {
  id: string;
  kind: "permission" | "question" | "quota_429" | "verification_failed" | "task";
  threadId: string;
  worktreeId?: string;
  repoId?: string;
  title: string;
  detail: string;
  severity: "high" | "warning" | "info";
  createdAt: string;
}

export interface TaskFilter {
  repoId?:string;
  status?:OrchestratorTask["status"];
  roleId?:string;
  ownerId?:string;
}
export interface OrchestratorTask {
  id: string;
  repoId?:string;
  revision?:number;
  ownerId?:string;
  number?:number;
  externalRef?:string;
  roleId?: string;
  threadId?: string;
  worktreeId?: string;
  status: "needs_you" | "in_progress" | "planned" | "closed";
  title: string;
  summary?: string;
  sourceRef?: string;
  priority: number;
  createdAt: string;
  updatedAt: string;
}

export interface RacingCandidate {
  threadId: string;
  worktreeId: string;
  branch: string;
  provider: string;
  model: string;
  status: string;
  additions: number;
  deletions: number;
  verificationPassed?: boolean | null;
  durationMs: number;
  estimatedCostUsd?: number;
  judgeScore?: number | null;
  judgeReportId?: string;
  judgeNotes?: string;
}

export interface RacingJudgePreview {
  ticket: string;
  profileId: string;
  profile: string;
  origin: string;
  model: string;
  candidates: number;
  estimatedInputTokens: number;
  maxOutputTokens: number;
  content: string;
}

export interface RacingSession {
  id: string;
  repoId: string;
  baseBranch?: string;
  prompt: string;
  status: "running" | "preparing" | "partial" | "ready_to_judge" | "judged" | "adopted" | "cancelled";
  winnerThreadId?: string;
  judgeSummary?: string;
  candidates: RacingCandidate[];
  createdAt: string;
  updatedAt?: string;
}

export interface RacingSnapshot {
  sourceId: string;
  stamp: string;
  head: string;
  branch: string;
  paths: { path: string; tracked: boolean; deleted: boolean; bytes: number }[];
  skipped: number;
}
export interface RacingHunk {
  id: string;
  path: string;
  kind: "add" | "edit" | "mode" | "delete";
  line: number;
  removed: string;
  inserted: string;
  additions: number;
  deletions: number;
}
export interface RacingSelection {
  sessionId: string;
  targetId: string;
  choices: { worktreeId: string; hunks: string[] }[];
}
export interface RacingValidation {
  status: "structural" | "approval_required" | "local_required" | "denied" | "passed" | "failed" | "unavailable";
  checks: { name: string; command: string; required: boolean; durationMs: number | null; exitCode: number | null; environment: "files" | "sandbox" }[];
}
export interface RacingComposition {
  targetBranch: string;
  previewId: string;
  expiresAt: number;
  validation: RacingValidation;
  targetId: string;
  revision: string;
  conflicts: string[];
  hunks: RacingHunk[];
  checks: string[];
}
export interface RacingReceipt {
  id: string;
  revision: string;
  targetId: string;
  status: "prepared" | "interrupted" | "applied" | "recovered" | "recovering";
  files: string[];
}
export interface RacingRestorePreview {
  receiptId: string;
  targetId: string;
  targetBranch: string;
  head: string;
  previewId: string;
  expiresAt: number;
  revision: string;
  hunks: RacingHunk[];
  unchanged: string[];
}
export interface RacingRecovery {
  blocked: "legacy" | "checkout" | "index" | "head" | "protected" | "unavailable" | null;
  receipt: RacingReceipt;
  original: string[];
  written: string[];
  conflicts: string[];
}
export interface RacingComparison {
  sourceId: string;
  head: string;
  results: {
    worktreeId: string;
    revision: string;
    head: string;
    hunks: RacingHunk[];
    skipped: number;
    verification: boolean | null;
    verificationReportId?: string;
    verificationStale?: boolean;
    canVerify?: boolean;
  }[];
  unavailable: string[];
  last: RacingRecovery | null;
}

export interface DagNode {
  id: string;
  kind: "thread" | "checkpoint";
  threadId: string;
  turn?: number;
  label: string;
  status?: string;
  provider?: string;
  additions?: number;
  deletions?: number;
  createdAt: string;
}

export interface DagEdge {
  id: string;
  parentThreadId: string;
  parentEventId?: string;
  childThreadId: string;
  parentTurn?: number;
  relation: "fork" | "sub_worker" | "side_chat" | "racing" | "checkpoint";
  createdAt: string;
}

export interface DagTree {
  nodes: DagNode[];
  edges: DagEdge[];
}

export interface RepoMemoryEntry {
  metadataInvalid?: boolean;
  id: string;
  repoId: string;
  fileName: string;
  title: string;
  category: string;
  pathGlobs: string[];
  content: string;
  pinned: boolean;
  enabled: boolean;
  revision?: string;
  updatedAt: string;
}

export interface AutomationTrigger {
  revision?: string;
  instanceId?:string;
  reasoningEffort?:string;
  nextDue?:number;
  threadId?: string;
  profileId?: string;
  model?: string;
  mode?: "session" | "tree" | "reuse";
  missedPolicy?: "skip" | "catchup_latest";
  targetStatus?: "bound" | "requiresBinding";
  /** Legacy limit. A rule with this field populated is paused until host review. */
  maxBudgetUsd?: string | null;
  id: string;
  ownerId?: string;
  repoId?: string;
  worktreeId?: string;
  roleId?: string;
  name: string;
  kind: "cron" | "git_hook" | "file_watch" | "webhook" | "ci_failure" | "pr_review" | "linear_issue";
  spec: string;
  prompt: string;
  provider: string;
  enabled: boolean;
  lastRunAt?: string;
  lastStatus?: string;
  createdAt: string;
}

export interface BotConfig {
  id: string;
  name: string;
  description: string;
  icon: string;
  systemPrompt: string;
  repoId?: string;
  baseBranch?: string;
  provider: AgentProvider;
  model?: string;
  profileId?: string;
  policy: PermissionPolicy;
  scheduleEvery?: string;
  triggerKind?: string;
  enabled: boolean;
  threadId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface GlobalMemoryEntry {
  id: string;
  title: string;
  category: "preference" | "workflow" | "fact" | "daily" | string;
  content: string;
  pinned: boolean;
  source?: string;
  updatedAt: string;
}

/** Host issues both the ID and revision. Stale edits cannot recreate deleted entries. */
export type GlobalMemoryWrite = Pick<GlobalMemoryEntry,"title"|"content"> &
  Partial<Pick<GlobalMemoryEntry,"pinned"|"category">> &
  ({id?:never; expectedUpdatedAt?:never} | {id:string; expectedUpdatedAt:string});

export interface DiscoveredContextFile {
  repoId: string;
  repoName: string;
  path: string;
  kind: "agents_md" | "claude_md" | "cursorrules" | "prover_yaml" | "memory" | string;
  preview: string;
  sizeBytes: number;
}

export interface ProviderInstance {
  id: string;
  driver: string;
  name: string;
  enabled: boolean;
  accentColor?: string;
  binaryOverride?: string;
  configHome?: string;
  env?: Record<string, string>;
  apiProfileId?: string;
  defaultModel?: string;
  customModels?: string[];
  createdAt?: string;
  updatedAt?: string;
}

export interface DoctorFixAction {
  kind: "run_terminal" | "set_cli_override" | "open_settings" | "refresh" | string;
  label: string;
  command?: string;
  providerId?: string;
}

export interface DoctorCheckItem {
  id: string;
  category: "path" | "cli" | "git" | "auth" | "network" | string;
  title: string;
  status: "ok" | "warn" | "error";
  summary: string;
  detail?: string;
  resolvedPath?: string;
  resolutionSource?: string;
  fixAction?: DoctorFixAction;
}

export interface DoctorReport {
  generatedAt: string;
  os: string;
  arch: string;
  hydratedPathDirs: number;
  loginShellStatus: string;
  loginShellElapsedMs: number;
  loginShellUsed?: string;
  items: DoctorCheckItem[];
}

export interface ExternalCliSessionSummary {
  provider: "codex" | "claude_code" | string;
  externalSessionId: string;
  filePath: string;
  cwd?: string;
  title: string;
  model?: string;
  messageCount: number;
  updatedAt: string;
  matchedWorktree: boolean;
  revision: string;
  truncated: boolean;
  canResume: boolean;
}

export interface RoverOverview {
  repoCount: number;
  worktreeCount: number;
  activeThreads: number;
  blockedThreads: number;
  needsYouCount: number;
  botCount: number;
  scheduleCount: number;
  globalMemoryCount: number;
  repoMemoryCount: number;
  roverThreadId?: string;
  repos: Array<{ id: string; name: string; path: string; branch?: string; changes?: number }>;
  recentThreads: Array<{ id: string; title: string; status: string; provider: string; updatedAt: string }>;
}

/** Discovery metadata, never a grant. Each turn checks its own session,
 * policy, adapter and activated capabilities before execution. */
export interface ToolCatalogEntry {
  name: string;
  description: string;
  channels: Array<"api" | "mcp">;
  allowedInReadOnly: boolean;
  requiresHostApproval: boolean;
  scope: "session" | "project" | "rover" | "swarm" | "selection";
}

export interface ContextHubSnapshot {
  globalMemories: GlobalMemoryEntry[];
  repoMemories: Array<RepoMemoryEntry & { repoName?: string }>;
  discoveredFiles: DiscoveredContextFile[];
  skills: Array<AgentCommandItem & { repoId?: string; repoName?: string }>;
  /** Legacy list of built-in prover mcp tools. */
  mcpTools: string[];
  toolCatalog?: ToolCatalogEntry[];
  skillInventoryPartial?: boolean;
  /** Projects whose memory source could not be opened. No host paths. */
  unavailableMemories?: string[];
  estimatedPinnedTokens: number;
}

export interface ExternalIssue {
  key: string;
  provider: "github" | "gitlab" | "linear";
  title: string;
  state: string;
  url: string;
  labels: string[];
  author?: string;
  body?: string;
}

export interface DiscoveredPort {
  port: number;
  host: string;
  pid?: number;
  processName?: string;
  url: string;
  worktreeId?: string;
}

export interface DesignPickResult {
  url: string;
  selector: string;
  tagName: string;
  outerHtml: string;
  computedCss: Record<string, string>;
  textPreview?: string;
  screenshotBase64?: string;
  width?: number;
  height?: number;
  consoleLogs?: string[];
  networkErrors?: Array<{ kind: string; status?: number; url?: string; errorText?: string }>;
}

export interface CoordDevice {
  deviceId: string;
  ownerSub: string;
  alias: string;
  role: "host" | "client" | "admin";
  ed25519Pubkey: string;
  dtlsFingerprint: string;
  dtlsExpiresAt?: string;
  advertisedEndpoints?: string[];
  lastSeenAt: string;
  revoked: boolean;
}

export interface CoordPairingToken {
  token: string;
  role: "host" | "client";
  expiresAt: string;
}

export interface InlineDiffCommentInput {
  reviewRevision: string;
  scope: "base" | "staged" | "unstaged";
  ignoreWhitespace: boolean;
  filePath: string;
  side: "old" | "new";
  lineStart: number;
  lineEnd: number;
  codeSnippet: string;
  comment: string;
}

export interface PlanStep {
  id: string;
  title: string;
  status: "pending" | "in_progress" | "done" | "skipped";
}

export type ThreadEventKind =
  | "user_message"
  | "assistant_message"
  | "assistant_delta"
  | "reasoning"
  | "plan"
  | "tool_call"
  | "mcp_app"
  | "tool_result"
  | "permission_requested"
  | "permission_resolved"
  | "question_requested"
  | "question_resolved"
  | "checkpoint"
  | "status_changed"
  | "handoff"
  | "context_compacted"
  | "context_rebuilt"
  | "delegation"
  | "verification_failed"
  | "error"
  | "system";

export interface ThreadEventPayloadMap {
  mcp_app: { itemId: string; server: string; tool: string; resourceUri: string };
  delegation: { delegation: DelegationInvocationResult };
  user_message: {
    text: string;
    steered?:boolean;
    grillMe?: boolean;
    mode?: "plan" | "execute" | "auto_fix";
    verificationFor?: number;
    triggerProvenance?: string;
    attachments?: ContextAttachment[];
  };
  assistant_message: {
    text: string;
    provider?:string;
    forkedFrom?: string;
    imported?: boolean;
    invalidQuestion?: boolean;
    isPlan?: boolean;
    model?: string;
    startedAt?: string;
    completedAt?: string;
    durationMs?: number;
    estimatedCostUSD?: number;
    estimatedCostUsd?: number;
    inputTokens?: number;
    cachedInputTokens?: number;
    outputTokens?: number;
    contextTokens?: number;
    contextWindow?: number;
    media?: MediaAttachment[];
  };
  assistant_delta: {
    messageId: string;
    delta: string;
    done?: boolean;
  };
  reasoning: {
    phase?: "reasoning" | "agentMessage" | "plan";
    summary: string;
    content: string;
    durationMs: number;
  };
  plan: {
    title: string;
    steps: PlanStep[];
  };
  tool_call: {
    callId: string;
    toolName: string;
    source: ToolSource;
    summary: string;
    input?: Record<string, unknown>;
    filePath?: string;
    line?: number;
    command?: string;
  };
  tool_result: {
    callId: string;
    toolName: string;
    source: ToolSource;
    ok: boolean;
    output: string;
    durationMs?: number;
    filePath?: string;
    errorCode?: string;
    media?: MediaAttachment[];
  };
  permission_requested: {
    permission: PermissionRequest;
  };
  permission_resolved: {
    handledBy?: "host" | "device";
    permission: PermissionRequest;
  };
  question_requested: {
    question: QuestionRequest;
  };
  question_resolved: {
    handledBy?: "host" | "device";
    question: QuestionRequest;
    /** Distinguishes an explicit skip from a stopped or disconnected tool. */
    skipped?: boolean;
  };
  checkpoint: {
    checkpoint: Checkpoint;
  };
  status_changed: {
    previous?: ThreadStatus;
    /** When present this is the complete host thread, not a shallow patch. */
    thread?: Thread;
    current: ThreadStatus;
    reason?: string;
  };
  handoff: {
    fromProvider: AgentProvider;
    toProvider: AgentProvider;
    toModel?: string;
    toReasoningEffort?: string;
    toProfileId?: string;
    summary: string;
  };
  // Native providers may announce compaction without a visible summary.
  // This notification never truncates the host's conversation history.
  context_compacted: ContextCompactionRecord | {strategy:"native";provider:"codex"};
  context_rebuilt: {
    reason: string;
    provider?: string;
    summaryMarkdown?: string;
    beforeTokens?: number;
    afterTokens?: number;
  };
  verification_failed: {
    report: VerificationReport;
    suggestedPrompt?: string;
  };
  error: {
    code?: string;
    message: string;
    recoverable?: boolean;
    quotaExhausted?: boolean;
    failoverProfileId?: string;
    retryAfter?: string;
    suggestedProviders?: AgentProvider[];
  };
  system: {
    message: string;
  };
}

export type ThreadEvent<K extends ThreadEventKind = ThreadEventKind> = {
  [P in K]: {
    id: string;
    eventId?: number;
    threadId: string;
    turn: number;
    kind: P;
    timestamp: string;
    payload: ThreadEventPayloadMap[P];
  };
}[K];

export interface NodeAlert {
  id: string;
  nodeId: string;
  severity: "info" | "warning" | "error";
  title: string;
  message: string;
  threadId?: string;
  permissionId?: string;
  createdAt: string;
}

export interface StoredEvent {
  eventId: number;
  stream: string;
  method: PushEventName;
  payload: unknown;
  createdAt: string;
}

// ============================================================================
// 4. RPC Method Definitions (Request Params -> Result)
// ============================================================================

export interface AutomationSnapshot {
  sessionId?: string;
  sourceId?: string;
  attached?: boolean;
  sharedWithCurrent?: boolean;
  workspaceMatches?: boolean;
  login?: "signed_in" | "unconfirmed" | "unknown";
  browser?: boolean;
  browserModes?: string[];
  browserProfiles?: string[];
  computer?: boolean;
  desktop?: {
    available?: boolean;
    platform?: string;
    isolatedVirtualDisplay?: boolean;
    virtualDisplayBackend?: string | null;
    backgroundA11y?: boolean;
    foregroundTakeover?: boolean;
  };
  mode?: string;
  profile?: string;
  backend?: string;
  display?: string;
  isolated?: boolean;
  active?: boolean;
  allowSessionClicks?: boolean;
  allowAgentControl?: boolean;
  computerUseEnabled?: boolean;
  url?: string;
  image?: string;
  imageBase64?: string;
  imageFormat?: "jpeg" | "png";
  cursor?: { x: number; y: number };
  viewport?: { width: number; height: number };
  deviceScaleFactor?: number;
  logs?: string[];
  networkErrors?: Array<{ kind?: string; status?: number; url?: string; errorText?: string }>;
  items?: {
    id: string;
    label: string;
    tag?: string;
    role?: string;
    selector?: string;
    placeholder?: string;
    value?: string;
    focused?: boolean;
    fill?: boolean;
    redacted?: boolean;
    rect?: [number, number, number, number];
    cx?: number;
    cy?: number;
  }[];
  filled?: {
    target?: string;
    selector?: string;
    value?: string;
    fallbackApplied?: boolean;
  };
  authorized?: boolean;
  remainingSec?: number;
  revision?: number;
  kind?: string;
  text?: string;
  title?: string;
  sensitive?: boolean;
  hasSensitiveFields?: boolean;
  paused?: boolean;
  passed?: boolean;
  streaming?: boolean;
  activeTabId?: string;
  tabs?: Array<{ id: string; title: string; url: string; active: boolean }>;
  pending?: { id: number; action: { op: string; target?: string; text?: string; url?: string; key?: string } };
  audit?: { time: number; op: string; ok: boolean; kind: string }[];
}
// Local, data-only extensions. No script or daemon handles are exposed to packages.
export type PluginScope = {worktreeId?:string;threadId?:string};
export type PluginPermission = {id:"draft.insert" | "workflow.template";reason:string};
export interface PluginManifest {
  manifestVersion:1;
  id:string;
  publisher:string;
  version:string;
  engines:{rover:string};
  surfaces:["desktop"];
  activationEvents:string[];
  requires:never[];
  permissions:PluginPermission[];
  contributes:{
    commands:{id:string;title:string;view:string}[];
    views:{id:string;kind:"declarative"|"isolated";asset:string}[];
  };
  assets:string[];
  services:never[];
  dataSchema:1;
}
export type PluginSummary={manifest:PluginManifest;fingerprint:string;digest:string};
export type PluginItem={summary:PluginSummary;previousVersion:string|null;global:boolean;project:boolean|null;enabled:boolean;active:number};
export type PluginCatalog={
  revision:number;apiVersion:string;items:PluginItem[];quarantined:string[];
  /** Host-embedded capability. Third-party manifests cannot register a service. */
  native?:{id:"bi";sha256:string;analyst:boolean}[];
};
export type PluginPreview={revision:number;summary:PluginSummary;previousVersion:string|null;added:string[];knownPublisher:boolean};
export type PluginAction=
  | {kind:"install";package:string;fingerprint:string}
  | {kind:"global";enabled:boolean}
  | {kind:"project";worktreeId:string;enabled:boolean|null}
  | {kind:"disable"|"remove"|"rollback"};
export type PluginSession=
  | {kind:"open";scope:PluginScope;id:string;digest:string;command:string;temporary:boolean}
  | {kind:"close"|"renew";lease:string};
export type PluginField={id:string;kind:"text"|"multiline"|"choice";label:string;options:string[]};
export type PluginPanel={title:string;description:string;fields:PluginField[];template:string|null};
export type PluginOpened={lease:string;apiVersion:string;kind:"declarative"|"isolated";permissions:PluginPermission[];panel:PluginPanel};

/** A host-reviewed, read-only projection. No path, SQL, unselected columns or tool callback. */
export interface ChartProjection {
  board: string; title: string; revision: string; category: string; measure: string;
  rows: {label: string; value: number}[];
}
export interface ChartHead {
  id: string; title: string; board: string; count: number; createdAt: number; expiresAt: number;
}
export interface ChartShares {
  generation: string; now: number;
  devices: {id: string; name: string; access: "view" | "control"}[];
  items: (ChartHead & {deviceId: string})[];
}
export interface ChartView { now: number; items: ChartHead[]; chart?: ChartProjection }
export type ChartScope = {threadId: string; worktreeId: string};
export type ChartAction = ChartScope & (
  | {action: "list"}
  | {action: "publish"; generation: string; deviceId: string; chart: ChartProjection}
  | {action: "withdraw"; generation: string; snapshotId: string}
);

export interface RpcMethodMap {
  "automation.run": {
    params: {
      op: string;
      viewId?: string;
      sessionId?: string;
      worktreeId?: string;
      transfer?: boolean;
      reverse?: boolean;
      readOnly?: boolean;
      kind?: "browser" | "computer";
      mode?: "dev" | "standalone" | "isolated" | "background";
      desktopMode?: "isolated" | "background";
      profile?: string;
      allowedOrigins?: string[];
      allowSessionClicks?: boolean;
      enabled?: boolean;
      command?: string;
      args?: string[];
      cwd?: string;
      width?: number;
      height?: number;
      deviceScaleFactor?: number;
      target?: string;
      tabId?: string;
      quality?: number;
      text?: string;
      key?: string;
      selector?: string;
      x?: number;
      y?: number;
      button?: "left" | "right" | "middle" | "none";
      buttons?: number;
      modifiers?: number;
      phase?: "down" | "up" | "move";
      clickCount?: number;
      deltaX?: number;
      deltaY?: number;
      fast?: boolean;
      timeoutMs?: number;
      threadId?: string;
      url?: string;
      id?: number;
    };
    result: AutomationSnapshot;
  };
  // --- Sync & Reconnect Catch-Up ---
  "sync.hello": {
    params: {
      clientName: string;
      clientVersion: string;
      lastEventId?: number;
    };
    result: {
      node: NodeInfo;
      latestEventId: number;
      missedEvents: StoredEvent[];
      truncated: boolean;
      scannedThrough?: number;
      authEpoch?: number;
      oldestEventId?: number;
      snapshotRequired?: boolean;
    };
  };
  "sync.replay": {
    params: {
      lastEventId: number;
      limit?: number;
    };
    result: {
      events: StoredEvent[];
      latestEventId: number;
      hasMore: boolean;
      scannedThrough?: number;
      authEpoch?: number;
      oldestEventId?: number;
      snapshotRequired?: boolean;
    };
  };

  // --- Node & Network ---
  "engine.coordinate": { params: { url: string; token?: string; bearer?: string }; result: { coordUrl:string; deviceId:string; stunEndpoints?:string[] } };
  "engine.setRemote": { params: { enabled: boolean; address?: string }; result: { remote: boolean } };
  "appearance.get": { params: undefined; result: AppearanceSnapshot };
  "appearance.configure": { params: { devices: string[] }; result: AppearanceSnapshot };
  "appearance.save": { params: { revision: string; value: unknown }; result: AppearanceSnapshot };
  "device.requestSsh": {
    params: { digest: string };
    result: { nodeId: string; port: number; fingerprint: string; deviceId: string; access: "pending" | "control" | "view" };
  };
  "device.invite": { params: undefined; result: { code: string; image?: string } };
  "device.access": { params: undefined; result: { access: "control" | "view"; receiptScope?: string } };
  "device.list": {
    params: undefined;
    result: {
      devices: { id: string; name: string; access: "pending" | "view" | "control" }[];
      endpoints: string[];
      addresses?: { ip: string; interface: string; kind: string }[];
      managed?: boolean;
      coordinated?: boolean;
      remote?: boolean;
    };
  };
  "device.setAccess": { params: { id: string; access: "control" | "view" | "revoke"; expectedAccess?: "pending" | "view" | "control" }; result: { updated: boolean } };
  "engine.status": {
    params: undefined;
    result: {
      core?: { build: number; standby: number; waiting: number; active: string; paused: boolean; error: string };
      build?: string;
      managed: boolean;
      instance: string;
      busy: boolean;
      activeTurns?: number;
      pendingDecisions?: number;
      activePtys?: number;
      activeGit?: boolean;
      activeAutomation?: boolean;
      scheduled?: boolean;
      remote: boolean;
    };
  };
  "engine.quit": { params: { instance: string; force: boolean; upgrade?: boolean }; result: { accepted: boolean } };
  "node.info": {
    params: Record<string, never> | undefined;
    result: NodeInfo;
  };
  "node.telemetry": {
    params: Record<string, never> | undefined;
    result: NodeTelemetry;
  };
  "ssh.listTargets": {
    params: { includeConfig?: boolean } | undefined;
    result: { targets: SshTargetConfig[] };
  };
  "ssh.upsertTarget": {
    params: {
      id?: string;
      name: string;
      host: string;
      hostname: string;
      user: string;
      port?: number;
      identityFile?: string;
      proxyJump?: string;
      controlMaster?: boolean;
      autoBootstrap?: boolean;
      remoteBinPath?: string;
    };
    result: { target: SshTargetConfig };
  };
  "ssh.deleteTarget": {
    params: { id: string };
    result: { deleted: boolean };
  };
  "ssh.connect": {
    params: ({targetId: string} | {target: RpcMethodMap["ssh.upsertTarget"]["params"]}) & {
      expectedHostKeySha256?: string;
    };
    result:
      | { connected: true; target: SshTargetConfig; connectionId: string; rttMs: number }
      | { connected: false; verifyHostKey: string };
  };
  "ssh.bootstrap": {
    params: {
      targetId: string;
      forceUpgrade?: boolean;
    };
    result: {
      targetId: string;
      remoteOs: string;
      remoteArch: string;
      remoteBinPath: string;
      version: string;
      started: boolean;
      logs: string[];
    };
  };
  "ssh.manageRemote": {
    params: {
      targetId: string;
      action: "status" | "upgrade" | "stop" | "clean";
    };
    result: {
      targetId: string;
      action: "status" | "upgrade" | "stop" | "clean";
      ok: boolean;
      version?: string;
      running?: boolean;
      output: string;
    };
  };
  "port.forward": {
    params: {
      targetId?: string;
      worktreeId?: string;
      remoteHost?: string;
      remotePort: number;
      localPort?: number;
      label?: string;
      shareWithDevices?: boolean;
    };
    result: { forward: PortForward };
  };
  "port.list": {
    params: { worktreeId?: string; targetId?: string } | undefined;
    result: { forwards: PortForward[] };
  };
  "port.unforward": {
    params: { id: string };
    result: { closed: boolean };
  };

  // --- Coord Control & Management (prover-coord) ---
  "coord.auth.citadel": {
    params: {
      code?: string;
      codeVerifier?: string;
      redirectUri?: string;
      token?: string;
    };
    result: {
      userId: string;
      email: string;
      name: string;
      globalRole: string;
      allowAdmin: boolean;
    };
  };
  "coord.device.register": {
    params: {
      alias: string;
      role: "host" | "client" | "admin";
      ed25519Pubkey: string;
      dtlsFingerprint: string;
      dtlsExpiresAt?: string;
      advertisedEndpoints?: string[];
      pairingToken?: string;
    };
    result: { device: CoordDevice };
  };
  "coord.device.list": {
    params: Record<string, never> | undefined;
    result: { devices: CoordDevice[]; coordinator?: string };
  };
  "coord.device.revoke": {
    params: { deviceId: string; expectedCoordinator?: string };
    result: { revoked: boolean };
  };
  "coord.token.create": {
    params: { role?: "host" | "client"; ttlSeconds?: number; expectedCoordinator?: string } | undefined;
    result: { pairingToken: CoordPairingToken };
  };
  "coord.signal.offer": {
    params: { targetDeviceId: string; sdp: string };
    result: { accepted: boolean };
  };
  "coord.signal.answer": {
    params: { targetDeviceId: string; sdp: string };
    result: { accepted: boolean };
  };
  "coord.signal.ice": {
    params: { targetDeviceId: string; candidate: string };
    result: { accepted: boolean };
  };
  "coord.notify.blind": {
    params: { deviceId: string; eventType: "approval_waiting" | "quota_exhausted" };
    result: { delivered: boolean };
  };

  // --- Repository, Worktree, Git & Filesystem ---
  "repo.list": {
    params: Record<string, never> | undefined;
    result: { repositories: Repository[] };
  };
  "repo.add": {
    params: {
      kind?: WorkspaceKind;
      path: string;
      name?: string;
    };
    result: { repository: Repository; selectedPath?: string };
  };
  "repo.remove": {
    params: { id: string };
    result: { removed: boolean };
  };
  "repo.trustSetup": {
    params: { repoId: string; sha256: string; worktreeId?: string };
    result: { trusted: boolean; sha256: string; setupLogs?: string[] };
  };
  "worktree.create": {
    params: {
      repoId: string;
      branch: string;
      baseBranch?: string;
      name?: string;
      targetId?: string;
      runSetupCommands?: boolean;
      trustSetup?: boolean;
      issueSource?: Pick<ExternalIssue, "provider" | "key">;
    };
    result: {
      worktree: Worktree;
      issueLinked?: boolean | null;
      setupLogs?: string[];
      setupTrustRequired?: {
        repoId: string;
        sha256: string;
        commands: string[];
      };
    };
  };
  "worktree.list": {
    params: { repoId?: string } | undefined;
    result: { worktrees: Worktree[]; folderLinks?: FolderLink[] };
  };
  "worktree.linkFolder": {
    params: FolderLink & { remove?: boolean };
    result: Record<string, never>;
  };
  "worktree.remove": {
    params: {
      worktreeId: string;
      force?: boolean;
      deleteBranch?: boolean;
    };
    result: { removed: boolean };
  };
  "git.status": {
    params: { worktreeId: string; includeCounts?: boolean };
    result: GitStatusResult;
  };
  "git.diff": {
    params: {
      worktreeId: string;
      staged?: boolean;
      path?: string;
      baseRef?: string;
      ignoreWhitespace?: boolean;
      includeImages?: boolean;
      summaryOnly?: boolean;
      expected?: CommitReview;
    };
    result: GitDiffResult;
  };
  "git.stage": {
    params: {
      worktreeId: string;
      paths?: string[];
      all?: boolean;
      patch?: string;
    };
    result: { ok: boolean; staged: boolean };
  };
  "git.unstage": {
    params: {
      worktreeId: string;
      paths?: string[];
      all?: boolean;
      patch?: string;
    };
    result: { ok: boolean; unstaged: boolean };
  };
  "git.operation": {
    params: {operationId:string};
    result: {state:"running"|"done"|"failed";result?:{commitSha?:string;pushed?:boolean};error?:string};
  };
  "git.commit": {
    params: {
      operationId: string;
      expected: CommitReview;
      worktreeId: string;
      message: string;
      amend?: boolean;
    };
    result: {
      commitSha: string;
      summary: string;
    };
  };
  "git.draftCommit": {
    params: { worktreeId: string };
    result: { message: string };
  };
  "git.push": {
    params: {
      operationId: string;
      commitSha: string;
      worktreeId: string;
      remote?: string;
      branch: string;
      setUpstream?: boolean;
    };
    result: {
      pushed: boolean;
      output: string;
    };
  };
  "fs.listTree": {
    params: {
      worktreeId: string;
      path?: string;
    };
    result: {
      entries: FileEntry[];
    };
  };
  "fs.searchText": {
    params: {
      worktreeId: string;
      query: string;
      caseSensitive?: boolean;
      limit?: number;
      cursor?: string;
    };
    result: {
      matches: Array<{path: string; line: number; before: string; matched: string; after: string}>;
      skipped: number;
      truncated: boolean;
      nextCursor?: string;
    };
  };
  "fs.searchFiles": {
    params: {
      worktreeId: string;
      query?: string;
      limit?: number;
    };
    result: {
      files: Array<{ path: string; size?: number }>;
    };
  };
  "fs.readFile": {
    params: {
      worktreeId: string;
      path: string;
    };
    result: {
      path: string;
      content: string;
      revision?: string;
      encoding: "utf-8" | "base64";
      size: number;
    };
  };
  "fs.createFile": {
    params: Omit<RpcMethodMap["fs.writeFile"]["params"],"expectedRevision">;
    result: RpcMethodMap["fs.writeFile"]["result"];
  };
  "fs.writeFile": {
    params: {
      worktreeId: string;
      path: string;
      content: string;
      expectedRevision: string;
      encoding?: "utf-8" | "base64";
    };
    result: {
      path: string;
      bytesWritten: number;
      revision?: string;
    };
  };
  "checkpoint.list": {
    params: { threadId: string };
    result: { checkpoints: Checkpoint[] };
  };
  "checkpoint.diff": {
    params: { checkpointId: string; path?: string };
    result: GitDiffResult;
  };
  "checkpoint.preview": {
    params:{checkpointId:string};
    result:{revision:string;changed:number;staged:number};
  };
  "checkpoint.rollback": {
    params: {
      expectedRevision?: string;
      threadId: string;
      checkpointId: string;
      truncateConversation?: boolean;
    };
    result: {
      rolledBack: boolean;
      checkpoint: Checkpoint;
      restoredTurn: number;
      backupRef?: string;
      restoredThread?: Thread;
    };
  };

  // --- Persistent Cross-Platform PTY ---
  "pty.create": {
    params: {
      worktreeId?: string;
      targetId?: string;
      title?: string;
      shell?: string;
      args?: string[];
      cwd?: string;
      env?: Record<string, string>;
      cols?: number;
      rows?: number;
    };
    result: { session: PtySession };
  };
  "pty.list": {
    params: { worktreeId?: string } | undefined;
    result: { sessions: PtySession[] };
  };
  "pty.takeControl": { params: { sessionId: string; viewId?:string; ifFree?:boolean }; result: { controlling: boolean; controlEpoch:number } };
  "pty.attach": {
    params: {
      sessionId: string;
      viewId?:string;
      sinceSeq?: number;
    };
    result: {
      session: PtySession;
      controlling: boolean;
      controlEpoch:number|null;
      /** Base64-encoded ring-buffer replay snapshot (up to 8 MiB). */
      snapshotBase64: string;
      seq: number;
      droppedBytes: number;
    };
  };
  "pty.detach": {
    params: { sessionId: string; viewId?:string };
    result: { detached: boolean };
  };
  "pty.input": {
    params: {
      sessionId: string;
      viewId?:string;
      controlEpoch:number;
      /** Plain UTF-8 input string (mutually exclusive with dataBase64). */
      data?: string;
      /** Raw bytes encoded as base64 (for binary/control sequences). */
      dataBase64?: string;
    };
    result: { bytesWritten: number };
  };
  "pty.resize": {
    params: {
      sessionId: string;
      viewId?:string;
      controlEpoch:number;
      cols: number;
      rows: number;
    };
    result: { cols: number; rows: number };
  };
  "pty.kill": {
    params: {
      sessionId: string;
      viewId?:string;
      controlEpoch:number;
      signal?: "SIGTERM" | "SIGKILL" | "SIGINT";
    };
    result: { killed: boolean };
  };

  // --- Named API Profiles (Host-Local 0600, Masked to Clients) ---
  "provider.listProfiles": {
    params: Record<string, never> | undefined;
    result: { profiles: ApiProfile[]; locked?: boolean };
  };
  "provider.upsertProfile": {
    params: {
      id?: string;
      expectedUpdatedAt?: string;
      clearApiKey?: boolean;
      name: string;
      protocol: ApiProfileProtocol;
      baseUrl: string;
      apiKey?: string;
      model?: string;
      maxTokens?: number;
      contextWindow?: number;
      cliPassthrough?: boolean;
      inputPricePerMtok?: number | null;
      cachedInputPricePerMtok?: number | null;
      outputPricePerMtok?: number | null;
      priceMultiplier?: number | null;
    };
    result: { profile: ApiProfile };
  };
  "provider.deleteProfile": {
    params: { id: string; expectedUpdatedAt?: string };
    result: { deleted: boolean };
  };
  "provider.testProfile": {
    params: {
      id?: string;
      protocol?: ApiProfileProtocol;
      baseUrl?: string;
      apiKey?: string;
      model?: string;
    };
    result: {
      ok: boolean;
      rttMs: number;
      statusCode: number;
      modelListed?: boolean;
      modelsCount?: number;
      suggestedModel?: string;
      model?: string;
      message: string;
      error?: string;
    };
  };
  "provider.probeProfileModels": {
    params: {
      id?: string;
      protocol?: ApiProfileProtocol;
      baseUrl?: string;
      apiKey?: string;
    };
    result: {
      ok: boolean;
      models: string[];
      message: string;
      rttMs: number;
      endpoint?: string;
    };
  };
  "provider.listInstances": {
    params: { driver?: string } | undefined;
    result: { instances: ProviderInstance[] };
  };
  "provider.upsertInstance": {
    params: { instance: Omit<ProviderInstance, "id"> & { id?: string } } | (Omit<ProviderInstance, "id"> & { id?: string });
    result: { instance: ProviderInstance; catalogOnly: boolean };
  };
  "provider.deleteInstance": {
    params: { instanceId?: string; id?: string; expectedUpdatedAt?: string };
    result: { deleted: boolean };
  };

  // --- Multi-Agent Threads, Inline Review & Permissions ---
  "thread.fork": {
    params: { threadId: string; messageId?: string; sideChat?: boolean; title?: string };
    result: { thread: Thread };
  };
  "thread.promote": {
    params: { threadId: string };
    result: { thread: Thread };
  };
  "thread.setDone": {
    params: { threadId: string; markedDone: boolean; expectedRevision: number };
    result: ThreadMark;
  };
  "thread.rename": {
    params: { threadId: string; title: string; manual?: boolean; commandId?: string };
    result: { thread: Thread };
  };
  "thread.summarizeTitle": {
    params: { threadId: string; force?: boolean };
    result: { thread: Thread; title: string; source: "local" | "model"; updated: boolean };
  };
  "thread.predictPrompt": {
    params: { threadId: string; useModel?: boolean; refineTitle?: boolean };
    result: { suggestion: string; refinedTitle?: string; source: "local" | "model"; cached?: boolean };
  };
  "thread.create": {
    params: {
      history?: {role:"user"|"assistant"; text:string}[];
      worktreeId: string;
      title?: string;
      provider: AgentProvider;
      roleId?: string;
      profileId?: string;
      model?: string;
      reasoningEffort?: string;
      policy?: PermissionPolicy;
      instanceId?: string;
      sideChatParentId?: string;
      commandId?: string;
      requestId?: string;
    };
    result: { thread: Thread };
  };
  "reference.authorize": {
    params: {
      threadId?: string;
      draft?: {worktreeId:string;provider:string;roleId?:string;profileId?:string;instanceId?:string;model?:string};
      confirmed: true;
    } & (
      | { sourceId: string; sourceThread: string; sourceEvents: string[]; onDemand?: boolean; preview: string; deviceExcerpt?:never }
      | { deviceExcerpt:string; onDemand?:never; sourceId?:never; sourceThread?:never; sourceEvents?:never; preview?:never }
    );
    result: {revision:string};
  };
  "reference.preview":{params:{worktreeId:string;threadId:string;before?:number;event?:string;scope?:string;sourceEvents?:string[]};result:{scope?:string;messages?:{id:string;eventId:number;kind:string;turn:number;text:string}[];content?:string;revision?:string}};
  "desk.edit": {params:DeskEdit;result:{ok:boolean;desk?:Desk;review?:QueueReview;receiverHash?:string;scheduleDestination?:ScheduleDestination;revokedPending?:number;idempotentReplay?:boolean;delivery?:"interrupted"|"interrupted_and_sent"|"queued"|"steered"|"review"|"pending";turn?:number}};
  "chart.share": { params: ChartAction; result: ChartShares };
  "chart.snapshots": { params: ChartScope & {snapshotId?: string}; result: ChartView };
  "continuity.status": { params: { threadId: string }; result: ContinuationStatus };
  "continuity.fetch": { params: ContinuationFetch; result: ContinuationSnapshot };
  "continuity.publish": { params: { access: ContinuationAccess; parent: number; operationId: string; snapshot: ContinuationSnapshot }; result: { revision: number; concurrent: boolean; replayed: boolean } };
  "continuity.dismiss": { params: ContinuationFetch; result: { ok: boolean } };
  "continuity.share": { params: { access: ContinuationAccess; deviceId: string; enabled: boolean }; result: { ok: boolean } };
  "group.list": { params: undefined; result: GroupDirectory };
  "group.change": { params: GroupChange | ReviewLink; result: GroupReceipt };
  "thread.list": {
    params: { worktreeId?: string; repoId?: string } | undefined;
    result: { threads: Thread[];desk?:Desk };
  };
  "thread.get": {
    /** Opt in to a readable timeline even when the approvals index is unavailable. */
    params: { threadId: string; allowPartialDecisions?: boolean };
    result: {
      thread: Thread;
      events: ThreadEvent[];
      /** Short pages can still have a continuation. Older hosts omit this flag. */
      hasMore?: boolean;
      checkpoints: Checkpoint[];
      /** Null only for opt-in partial reads. Keep existing decisions and retry. */
      pendingPermissions: PermissionRequest[] | null;
      pendingQuestions?: QuestionRequest[];
      handoff?: ThreadHandoffStatus;
    };
  };
  "thread.events": {
    params: {
      threadId: string;
      afterEventId?: number;
      limit?: number;
    };
    result: { events: ThreadEvent[]; hasMore?: boolean };
  };
  "plugin.list": {params: PluginScope;result:PluginCatalog};
  "plugin.inspect": {params:{package:string};result:PluginPreview};
  "plugin.manage": {params:{revision:number;id:string;digest:string;action:PluginAction};result:{revision:number}};
  "plugin.session": {params:PluginSession;result:PluginOpened | {renewed:true} | {closed:true}};
  "extension.tools": {params:{worktreeId:string;threadId:string;attempt:string};result:{name:string;description:string;inputSchema:Record<string,unknown>}[]};
  "extension.agent": {params:{worktreeId:string;threadId:string;attempt:string;tool:string;args:Record<string,unknown>};result:unknown};
  "extension.preview": {params:{permissionId:string;threadId:string};result:Record<string,unknown>};
  "extension.access": {params:{worktreeId:string;threadId:string;tool?:string;action?:"revoke"};result:{tool:string;permission:string;risk:string;mode:string}[]};
  "extension.call": {params:{worktreeId:string;threadId?:string;tool:string;args:Record<string,unknown>;requestId?:string};result:unknown};
  "extension.cancel": {params:{requestId:string};result:{acknowledged:boolean}};
  "thread.withdrawPrompt": {
    params: {
      requestId: string;
      threadId: string;
      expectedWorktreeId: string;
      expectedNodeId: string;
      expectedReceiptScope: string;
    };
    result: {
      commandId: string;
      nodeId: string;
      worktreeId: string;
      threadId: string;
    } & ({ status: "withdrawn" } | { status: "accepted"; turn: number });
  };
  "thread.prompt": {
    params: {
      expectedReceiptScope?: string;
      requestId?: string;
      expectedReceiver?: Required<Pick<Thread, "worktreeId"|"provider"|"model"|"instanceId"|"profileId"|"roleId"|"policy"|"reasoningEffort"|"sideChatParentId">>;
      expectedNodeId?: string;
      expectedWorktreeId?: string;
      context?:{workspaceId:string;threadId?:string;values:Record<string,Record<string,unknown>>};
      grillMe?: boolean;
      threadId: string;
      text: string;
      mode?: "plan" | "execute";
      attachments?: ContextAttachment[];
    };
    result: {
      turn: number;
      accepted: boolean;
      commandId?: string;
      status?: "accepted" | "running" | "completed" | "failed" | "uncertain";
      threadId?: string;
    };
  };
  "command.lookup": {
    params: { commandId: string; source?: "interrupt" };
    result: {
      found: boolean;
      receipt?: {
        commandId: string;
        operation: string;
        status: "accepted" | "running" | "completed" | "failed" | "uncertain";
        target: Record<string, unknown>;
        turn?: number;
        effectId?: string;
        result: Record<string, unknown>;
        createdAt: string;
        updatedAt: string;
      };
    };
  };
  "thread.cancel": {
    params: { threadId: string; expectedTurn?: number };
    result: { cancelled: boolean };
  };
  "thread.handoffToTerminal": {
    params: { threadId: string } & (
      | { expectedProvider: AgentProvider; expectedTurn: number }
      | { expectedProvider?: never; expectedTurn?: never }
    );
    result: {
      session: PtySession;
      command: string;
    };
  };
  "thread.setPolicy": {
    params: {
      threadId: string;
      policy: PermissionPolicy;
    };
    result: {
      thread: Thread;
      restartRecommended?: boolean;
      restartReason?: string;
    };
  };
  "thread.restart": {
    params: {
      threadId: string;
      preserveSummary?: boolean;
    };
    result: {
      thread: Thread;
    };
  };
  "agent.listModels": {
    params: { provider: AgentProvider; instanceId?: string; threadId?: string; refresh?: boolean };
    result: {
      models: {
        id: string;
        name?: string;
        profileId?: string;
        profileName?: string;
        instanceId?: string;
        instanceName?: string;
        reasoningEfforts?: string[];
        isDefault?: boolean;
      }[];
      currentModel?: string;
      currentReasoningEffort?: string;
      source?: string;
    };
  };
  "agent.listProviders": {
    params: { refresh?: boolean } | undefined;
    result: {
      providers: AgentInfo[];
      instances?: ProviderInstance[];
      stale?: boolean;
      canManage: boolean;
    };
  };
  "agent.probeDoctor": {
    params: { refresh?: boolean } | undefined;
    result: DoctorReport;
  };
  "session.listExternal": {
    params: { worktreePath?: string; provider?: string; limit?: number; cursor?: string } | undefined;
    result: { sessions: ExternalCliSessionSummary[]; nextCursor?: string; skipped?: number; catalogLimited?: boolean };
  };
  "session.adoptExternal": {
    params: {
      provider: string;
      externalSessionId: string;
      filePath?: string;
      worktreeId: string;
      title?: string;
      expectedRevision: string;
      mode: "copy" | "resume";
    };
    result: { thread: Thread; importedMessages: number; resumed:boolean };
  };
  "agent.saveProvider": { params: CustomProvider & { expectedConfig?: CustomProvider | null }; result: { saved: boolean } };
  "agent.deleteProvider": { params: { id: string; expectedConfig?: CustomProvider }; result: { deleted: boolean } };
  "agent.setCliOverride": {
    params: { providerId: string; path: string; expectedPath?: string };
    result: { saved: boolean; overrides: Record<string, string> };
  };
  "agent.listCommands": {
    params: {
      threadId?: string;
      worktreeId?: string;
      provider: AgentProvider;
    };
    result: {
      commands: AgentCommandItem[];
    };
  };
  "question.list": { params: undefined; result: { questions: QuestionRequest[] } };
  "question.answer": {
    params: DecisionSubmission & {
      questionId: string;
      answers: Record<string, string[]>;
      cancelled?: boolean;
    };
    result: {
      question: QuestionRequest;
      replayed?: boolean;
      commit?: DecisionCommit | null;
    };
  };
  "thread.handoff": {
    params: {
      threadId: string;
      toProvider: AgentProvider;
      toRoleId?: string;
      toProfileId?: string;
      toInstanceId?: string;
      toModel?: string;
      toReasoningEffort?: string;
      instructions?: string;
    };
    result: {
      thread: Thread;
      handoffSummary: string;
    };
  };
  "review.sendInlineComments": {
    params: {
      threadId: string;
      worktreeId: string;
      requestId: string;
      comments: InlineDiffCommentInput[];
    };
    result: { thread: Thread; turn: number; idempotentReplay: boolean };
  };
  "permission.list": {
    params: {
      threadId?: string;
      status?: "pending" | "resolved" | "all";
    } | undefined;
    result: { permissions: PermissionRequest[] };
  };
  "permission.resolve": {
    params: DecisionSubmission & {
      permissionId: string;
      decision: PermissionDecision;
      reason?: string;
    };
    result: { permission: PermissionRequest; replayed?: boolean; commit?: DecisionCommit | null };
  };
  // Rust v2 & Orca-Fusion RPC Methods
  "git.discard": {
    params: { worktreeId: string; paths?: string[]; patch?: string };
    result: { discarded: boolean };
  };
  "review.exportAuditBundle": {
    params: { threadId: string; worktreeId?: string };
    result: { markdown: string; fileName: string };
  };
  "context.compact": {
    params: { threadId: string; reason?: string };
    result: { record: ContextCompactionRecord };
  };
  "context.status": {
    params: { threadId: string };
    result: {
      threadId: string;
      provider: string;
      estimatedTokens: number;
      contextWindow: number;
      usageRatio: number;
      nativeSessionBound: boolean;
      compactionsCount: number;
      cachedInputTokens: number;
    };
  };
  "usage.summary": {
    params: { repoId?: string; threadId?: string; since?: string; sinceHours?: number } | undefined;
    result: UsageSummary;
  };
  "usage.analytics": {
    params: {
      range?: "today" | "7d" | "30d" | "all";
      since?: string;
      until?: string;
      bucket?: "day" | "week" | "month" | "quarter";
      repoId?: string;
      provider?: string;
      model?: string;
      source?: string;
    } | undefined;
    result: UsageAnalyticsResponse;
  };
  "usage.entries": {
    params: {
      range?: "today" | "7d" | "30d" | "all";
      since?: string;
      until?: string;
      repoId?: string;
      threadId?: string;
      provider?: string;
      model?: string;
      source?: string;
      query?: string;
      throughRow?: string;
      limit?: number;
      offset?: number;
    } | undefined;
    result: { entries: UsageEntry[]; total: number; throughRow?: string };
  };
  "usage.setBudget": {
    params: {
      revision?: string;
      dailyBudgetUsd?: number | null;
      pauseOnBudgetExceeded?: boolean;
      compactionProfileId?: string;
      judgeProfileId?: string;
      utilityModel?: UtilityModelConfig;
    };
    result: { saved: boolean; revision?: string; utilityModel?: UtilityModelConfig };
  };
  "policy.getRules": {
    params: undefined;
    result: { rules: PolicyRules };
  };
  "policy.setRules": {
    params: { rules: PolicyRules };
    result: { rules: PolicyRules };
  };
  "verification.preview": {
    params: { worktreeId: string; threadId?: string };
    result: { ticket: string; checks: {name: string; command:string; timeoutSec:number; required:boolean}[] };
  };
  "verification.run": {
    params: { worktreeId: string; threadId?: string; ticket: string };
    result: { report: VerificationReport };
  };
  "needsYou.list": {
    params: undefined;
    result: { items: NeedsYouItem[]; stale?: boolean };
  };
  "orchestrator.listTasks": {
    params: TaskFilter | undefined;
    result: { tasks: OrchestratorTask[] };
  };
  "orchestrator.upsertTask": {
    params: { task: OrchestratorTask };
    result: { task: OrchestratorTask };
  };
  "racing.start": {
    params: {
      repoId: string;
      baseBranch?: string;
      sourceWorktreeId?: string;
      snapshotStamp?: string;
      includePaths?: string[];
      prompt: string;
      requestReview?: boolean;
      candidates: Array<{ provider: string; model?: string; profileId?: string; instanceId?: string; reasoningEffort?: string; label?: string }>;
    };
    result: { session: RacingSession };
  };
  "racing.snapshot": { params: { repoId: string; worktreeId: string }; result: RacingSnapshot };
  "racing.compare": { params: { sessionId: string }; result: RacingComparison };
  "racing.compose": { params: RacingSelection; result: RacingComposition };
  "racing.deliver": {
    params: RacingSelection & { revision: string; previewId: string; confirmed: true };
    result: RacingReceipt;
  };
  "racing.verify": {
    params: RacingSelection & { revision: string; previewId: string; confirmed: true };
    result: RacingValidation;
  };
  "racing.prepareTarget": { params: { sessionId: string; branch: string }; result: { worktree: Worktree } };
  "racing.previewRestore": {
    params: { sessionId: string; receiptId: string };
    result: RacingRestorePreview;
  };
  "racing.restore": {
    params: { sessionId: string; receiptId: string; previewId: string; revision: string; confirmed: true };
    result: RacingRecovery;
  };
  "racing.get": {
    params: { id?: string } | undefined;
    result: { session?: RacingSession; sessions?: RacingSession[] };
  };
  "racing.previewJudge": {
    params: { sessionId: string };
    result: RacingJudgePreview;
  };
  "racing.judge": {
    params: { sessionId: string; confirmJudgeProfileId?: string; ticket?: string };
    result: { session: RacingSession };
  };
  "racing.adopt": {
    params: { sessionId: string; winnerThreadId: string; cleanupLosers?: boolean };
    result: { session: RacingSession };
  };
  "dag.tree": {
    params: { repoId?: string; threadId?: string } | undefined;
    result: DagTree;
  };
  "memory.list": {
    params: { repoId: string };
    result: { memories: RepoMemoryEntry[] };
  };
  "memory.upsert": {
    params: { memory: RepoMemoryEntry };
    result: { memory: RepoMemoryEntry };
  };
  "memory.delete": {
    params: { repoId: string; id: string; expectedRevision?: string };
    result: { deleted: boolean };
  };
  "automation.listTriggers": {
    params: { repoId?: string } | undefined;
    result: { triggers: AutomationTrigger[] };
  };
  "automation.upsertTrigger": {
    params: { trigger: AutomationTrigger; confirmTarget?: boolean; confirmBudgetRemoval?: boolean };
    result: { trigger: AutomationTrigger };
  };
  "automation.pauseTrigger": {
    params: { id: string; expectedRevision: string };
    result: { paused: true };
  };
  "workflow.scheduleStatus": { params: Record<string, never>; result: { schedules: WorkflowClockStatus[] } };
  "workflow.pauseSchedule": {
    params: {workflowId:string;expectedRevision:number};
    result:{paused:true};
  };
  "automation.deleteTrigger": {
    params: { id: string; expectedRevision:string };
    result: { deleted: boolean };
  };
  "connectors.listIssues": {
    params: { provider: "github" | "gitlab" | "linear"; repoId: string; limit?: number };
    result: { issues: ExternalIssue[] };
  };
  "connectors.createPr": {
    params: { provider: "github" | "gitlab"; worktreeId: string; title: string; body: string; base?: string; draft?: boolean; confirmed: true; expectedBranch: string };
    result: { url: string };
  };
  "connectors.pullPrComments": {
    params: { worktreeId: string; prNumber: string };
    result: { comments: PrReviewCommentItem[] };
  };
  "connectors.getPrStatus": {
    params: { worktreeId: string; provider?: "github" | "gitlab"; prNumber?: string };
    result: { pr: PrStatusSnapshot | null; warning?: string };
  };
  "connectors.getCiFailureLogs": {
    params: { worktreeId: string; provider?: "github" | "gitlab"; runId: string; checkName?: string };
    result: { runId: string; logs: string; truncated: boolean };
  };
  "connectors.replyPrComment": {
    params: {
      worktreeId: string;
      provider: "github" | "gitlab";
      prNumber: string;
      commentId?: string;
      body: string;
      confirmed: boolean;
    };
    result: { posted: boolean; url?: string };
  };
  "port.discover": {
    params: undefined;
    result: { ports: DiscoveredPort[] };
  };
  "wol.wake": {
    params: { mac: string; broadcastAddr?: string; hostToProbe?: string; port?: number };
    result: { sent: boolean; reachable?: boolean };
  };

  // --- First-Class Bots & Rover Chief-of-Staff Unified Context Hub ---
  "bot.list": {
    params: Record<string, never> | undefined;
    result: { bots: BotConfig[] };
  };
  "bot.upsert": {
    params: Partial<BotConfig> & { name: string };
    result: { bot: BotConfig };
  };
  "bot.delete": {
    params: { id: string; expectedUpdatedAt?: string };
    result: { deleted: boolean };
  };
  "bot.run": {
    params: { id: string; prompt?: string; requestId?: string; expectedUpdatedAt?: string; newSession?: boolean };
    result: { bot: BotConfig; thread: Thread };
  };
  "bot.webhookConfig": {
    params: { triggerId: string; expectedRevision?: string; action?: "get" | "rotate" | "disable" };
    result: { config: BotWebhookConfig };
  };
  "rover.overview": {
    params: Record<string, never> | undefined;
    result: RoverOverview;
  };
  "rover.contextHub": {
    params: Record<string, never> | undefined;
    result: ContextHubSnapshot;
  };
  "rover.memory.upsert": {
    params: GlobalMemoryWrite;
    result: { memory: GlobalMemoryEntry; mirrored: boolean };
  };
  "rover.memory.delete": {
    params: { id: string; expectedUpdatedAt:string };
    result: { deleted: boolean; mirrored:boolean };
  };
  "rover.thread": {
    params: { provider?: AgentProvider; model?: string; profileId?: string }
      | { initial: {provider:AgentProvider; model?:string; profileId?:string; instanceId?:string; reasoningEffort?:string} }
      | undefined;
    result: { thread: Thread };
  };
  // Ecosystem Absorption v2 RPCs
  "mcp.poolStatus": {
    params: Record<string, never> | undefined;
    result: McpPoolSnapshot;
  };
  "mcp.poolRestart": {
    params: { fingerprint: string };
    result: { entry: McpPoolEntryStatus };
  };
  "mcp.poolEvict": {
    params: { fingerprint: string };
    result: { evicted: boolean };
  };
  "worktree.spaceAnalysis": {
    params: { repoId?: string } | undefined;
    result: { reports: WorktreeSpaceReport[] };
  };
  "worktree.cleanupExecute": {
    params: {
      worktreeId: string;
      mode: "prune_artifacts" | "remove_worktree";
      expectedRevision: string;
      acknowledgedHolds?: string[];
    };
    result: CleanupExecuteResult;
  };
  "vault.search": {
    params: { query: string; sourceKind?: "thread" | "memory" | "external_session"; limit?: number };
    result: { hits: VaultSearchHit[] };
  };
  "vault.reindex": {
    params: { deadlineMs?: number; force?: boolean } | undefined;
    result: VaultReindexResult;
  };
  "vault.stats": {
    params: Record<string, never> | undefined;
    result: VaultFtsStats;
  };
  "thread.handoffExport": {
    params: { threadId: string; targetNode?: string; includeGitChanges?: boolean };
    result: { bundle: PeerThreadHandoffBundle };
  };
  "thread.handoffImport": {
    params: {
      repoId: string; worktreeId: string; bundle: PeerThreadHandoffBundle;
      /** Bind the operator's explicit new-checkout confirmation to the displayed file. */
      confirmGit?: string;
    };
    result: PeerHandoffImportResult;
  };
  "thread.handoffStatus": {
    params: { threadId: string };
    result: ThreadHandoffStatus;
  };
  "thread.handoffAbort": {
    params: { threadId: string; lockedAt: string; markTransferred?: boolean };
    result: ThreadHandoffStatus;
  };
  "review.buildTour": {
    params: { worktreeId: string; staged?: boolean };
    result: ReviewTour;
  };
  "review.markStopRead": {
    params: {
      tourKey: string;
      stopId: string;
      repoId?: string;
      worktreeId?: string;
      headSha?: string;
      read?: boolean;
    };
    result: { tourKey: string; stopId: string; read: boolean };
  };
  "review.askStop": {
    params: { threadId: string; stopId: string; question: string };
    result: { thread: Thread };
  };
  "rateLimit.status": {
    params: Record<string, never> | undefined;
    result: RateLimitGuardStatus;
  };
  "rateLimit.setConfig": {
    params: Partial<RateLimitGuardConfig>;
    result: { config: RateLimitGuardConfig };
  };
  "rateLimit.clearCooldown": {
    params: { targetKey: string; expectedUpdatedAt: string };
    result: { cleared: boolean };
  };
  "diagnostics.telemetry": {
    params: Record<string, never> | undefined;
    result: DiagnosticsSnapshot;
  };
  "diagnostics.breadcrumbs": {
    params: { limit?: number } | undefined;
    result: { breadcrumbs: BreadcrumbEntry[] };
  };
  "diagnostics.dismissPressure": {
    params: { alertKey: string; hours?: number };
    result: { dismissal: { alertKey: string; dismissedAt: string; expiresAt: string } };
  };
  "workflow.list": {
    params: Record<string, never> | undefined;
    result: { workflows: DurableWorkflowView[] };
  };
  "workflow.schedules": { params: Record<string, never>; result: WorkflowSchedules };
  "workflow.schedule": {
    params: WorkflowClockEdit | { op: "pause"; workflowId: string; expectedRevision: number }
      | (Omit<WorkflowPendingWrite, "created"> & { op: "verify"; observed: "seen" | "absent" });
    result: WorkflowSchedules | { consent: string; next: WorkflowSlot[] };
  };
  "workflow.preview": {
    params: { steps: WorkflowStepSpec[]; samples?: Record<string, {baseline?:number|null;current?:number|null}> };
    result: { plan: WorkflowPreviewEntry[] };
  };
  "workflow.upsert": {
    params: {
      id?: string;
      expectedVersion?: number;
      name: string;
      description?: string;
      repoId?: string;
      baseBranch?: string;
      steps: WorkflowStepSpec[];
      enabled?: boolean;
    };
    result: { workflow: DurableWorkflowView };
  };
  "workflow.delete": {
    params: { id: string; expectedVersion: number };
    result: { deleted: boolean };
  };
  "workflow.start": {
    params: {
      workflowId: string;
      expectedVersion?: number;
      worktreeId?: string;
      context?: Record<string, unknown>;
      requestId?: string;
      expectedReceiptScope?: string;
      expectedBranch?: string;
    };
    result: DurableWorkflowRunView;
  };
  "workflow.pending": {
    params: undefined;
    result: { requests: WorkflowRequest[]; total: number };
  };
  "workflow.activity": {
    params: undefined;
    result: { runs: WorkflowActivity[]; definitions: Pick<DurableWorkflowView, "id" | "name" | "repoId">[] };
  };
  "workflow.runs": {
    params: { workflowId?: string; runId?: string; limit?: number } | undefined;
    result: { runs: DurableWorkflowRunView[] };
  };
  "workflow.signal": {
    params: {
      runId: string;
      approved: boolean;
      response?: string;
      requestId: string;
      stepId?: string;
      attempt?: number;
      expectedRevision: number;
      expected?: CommitReview;
      decisionId?: string;
    };
    result: DurableWorkflowRunView;
  };
  "workflow.cancel": {
    params: { runId: string };
    result: DurableWorkflowRunView;
  };
  "mcpApp.readResource": {
    params: { threadId: string; itemId: string; uri?: string };
    result: { uri: string; mimeType: string; text: string; csp: string };
  };
  "mcpApp.callTool": {
    params: {
      threadId: string;
      itemId: string;
      name: string;
      arguments?: Record<string, unknown>;
    };
    result: { result: unknown };
  };
  "mcpApp.updateModelContext": {
    params: {
      threadId: string;
      itemId: string;
      server?: string;
      tool?: string;
      text: string;
      turnSeq?: number;
    };
    result: { entries: FormattedMcpAppContext[] };
  };
  "mcpApp.listContext": {
    params: { threadId: string };
    result: { entries: FormattedMcpAppContext[] };
  };
  "speech.getConfig": {
    params: Record<string, never> | undefined;
    result: SpeechDictationConfig;
  };
  "speech.setConfig": {
    params: SpeechDictationConfig & { expectedProfileUpdatedAt?: string };
    result: SpeechDictationConfig;
  };
  "speech.transcribe": {
    params: { audioBase64: string; mimeType?: string; destinationRevision: string };
    result: { rawText: string; cleanedText: string; backend: string };
  };

  // Universal PrismRover Skills & MCP Hub (P1)
  "skill.list": {
    params: { repoId?: string; includeExternal?: boolean } | undefined;
    result: { skills: ManagedSkill[]; externalCandidates?: ExternalSkillCandidate[] };
  };
  "skill.read": {
    params: { id: string; file?: string; repoId?: string };
    result: { skill: ManagedSkill; content: string; files: string[] };
  };
  "skill.install": {
    params: InstallSkillInput;
    result: { skill: ManagedSkill };
  };
  "skill.remove": {
    params: { id: string; scope?: "global" | "repo"; repoId?: string; expectedUpdatedAt?: string; expectedFilesSha256?: Record<string, string> };
    result: { removed: boolean };
  };
  "skill.toggle": {
    params: { id: string; enabled: boolean; scope?: "global" | "repo"; repoId?: string; expectedUpdatedAt?: string };
    result: { skill: ManagedSkill };
  };
  "skill.importExternal": {
    params: { sourcePath: string; id?: string; scope?: "global" | "repo"; repoId?: string };
    result: { skill: ManagedSkill };
  };
  "mcp.registryList": {
    params: { repoId?: string } | undefined;
    result: { servers: ManagedMcpServer[] };
  };
  "mcp.registryUpsert": {
    /** Null creates only. A string must match the opened record, even after reloading the list. */
    params: { server?: UpsertManagedMcpServerInput; expectedUpdatedAt?: string | null } & Partial<UpsertManagedMcpServerInput>;
    result: { server: ManagedMcpServer };
  };
  "mcp.registryDelete": {
    params: { id: string; expectedUpdatedAt?: string };
    result: { deleted: boolean };
  };
  "mcp.registryTest": {
    params: { id: string; expectedUpdatedAt?: string };
    result: McpRegistryTestResult;
  };
  "hub.agentTool": {
    params: { threadId?: string; worktreeId?: string; tool: string; arguments?: Record<string, unknown> };
    result: { output: unknown };
  };

  // Cross-Framework Agent-to-Agent Invocation (P2)
  "agent.available": {
    params: Record<string, never> | undefined;
    result: {
      providers: Array<{
        id: string;
        name: string;
        kind: string;
        available: boolean;
        defaultModel?: string;
        models?: string[];
      }>;
      instances: Array<{
        id: string;
        driver: string;
        name: string;
        enabled: boolean;
        defaultModel?: string;
      }>;
      profiles: Array<{
        id: string;
        name: string;
        protocol: string;
        model: string;
      }>;
    };
  };
  "agent.invoke": {
    params: AgentInvokeParams;
    result: { delegation: DelegationInvocationResult };
  };
  "agent.sendMessage": {
    params: { threadId: string; text: string; attachments?: ContextAttachment[]; wait?: boolean; timeoutSec?: number };
    result: { delegation: DelegationInvocationResult };
  };
  "agent.status": {
    params: { threadId?: string; threadIds?: string[]; wait?: boolean; timeoutSec?: number };
    result: { delegation?: DelegationInvocationResult; delegations?: DelegationInvocationResult[] };
  };
  "agent.cancel": {
    params: { threadId: string };
    result: { cancelled: boolean; cancelledThreadIds: string[] };
  };

  // Cross-Framework Swarm Collaboration (P3)
  "swarm.list": {
    params: { repoId?: string } | undefined;
    result: { swarms: SwarmSession[] };
  };
  "swarm.get": {
    params: { swarmId: string };
    result: { swarm: SwarmSnapshot };
  };
  "swarm.board": {
    params: { swarmId: string; sinceSeq?: number; limit?: number };
    result: { posts: SwarmBoardPost[] };
  };
  "swarm.create": {
    params: CreateSwarmParams;
    result: { swarm: SwarmSnapshot };
  };
  "swarm.addMember": {
    params: AddSwarmMemberParams;
    result: { member: SwarmMember; swarm: SwarmSnapshot };
  };
  "swarm.post": {
    params: { swarmId: string; fromMember?: string; kind?: SwarmBoardPostKind; text: string; attachments?: string[] };
    result: { post: SwarmBoardPost; wokenMembers: string[] };
  };
  "swarm.upsertTask": {
    params: UpsertSwarmTaskParams;
    result: { task: SwarmTask };
  };
  "swarm.pause": {
    params: { swarmId: string };
    result: { swarm: SwarmSession };
  };
  "swarm.resume": {
    params: { swarmId: string };
    result: { swarm: SwarmSession };
  };
  "swarm.abort": {
    params: { swarmId: string };
    result: { swarm: SwarmSession; cancelledThreadIds: string[] };
  };
  "swarm.mergeMember": {
    params: {
      swarmId: string;
      memberId: string;
      confirmed?: boolean;
      /** Required for confirmation, taken from a ready preview for this actor and both checkouts. */
      previewRevision?: string;
      /** @deprecated No commands run during preflight. */
      runVerification?: boolean;
    };
    result: SwarmMergeMemberResult;
  };

  // Internal/alias RPCs synced with daemon registry
  "core.register": {
    params: { build?: number };
    result: boolean;
  };
  "core.reply": {
    params: { id: string; ok?: boolean; result?: unknown; error?: string };
    result: boolean;
  };
  "core.event": {
    params: { event: string; payload?: unknown };
    result: { ok: boolean };
  };
  "automation.agentTool": {
    params: { threadId: string; tool: string; args?: Record<string, unknown> };
    result: { output: unknown };
  };
  "rover.metaTool": {
    params: { threadId: string; worktreeId?: string; tool: string; args?: Record<string, unknown> };
    result: { output?: unknown; result?: unknown; ok?: boolean };
  };
  "git.branches": {
    params: { repoId: string };
    result: { branches: string[] };
  };
  "git.stageHunk": {
    params: ReviewedHunk;
    result: { ok: boolean };
  };
  "git.unstageHunk": {
    params: ReviewedHunk;
    result: { ok: boolean };
  };
  "git.discardHunk": {
    params: ReviewedHunk;
    result: { ok: boolean };
  };
  "checkpoint.create": {
    params: { threadId: string; worktreeId: string; summary?: string; turn?: 0 };
    result: { checkpoint: Checkpoint };
  };
  "ssh.openPty": {
    params: { targetId: string; connectionId?: string; worktreeId?: string; cols?: number; rows?: number };
    result: { session: PtySession };
  };
  "ssh.remoteService": {
    params: { targetId: string; action: "status" | "start" | "stop" | "upgrade" | "clean" };
    result: { status: string };
  };
  "port.remove": {
    params: { forwardId?: string; id?: string };
    result: { removed: boolean };
  };
  "pair.list": {
    params: Record<string, never> | undefined;
    result: { devices: Array<{ id: string; name: string; access: string }> };
  };
  "pair.update": {
    params: { id: string; access: "view" | "control" | "revoke" };
    result: { ok: boolean };
  };
  "permission.request": {
    params: { threadId: string; toolName?: string; input?: Record<string, unknown>; reason?: string };
    result: { allowed: boolean; reason?: string; decision?: PermissionDecision };
  };
  "question.ask": {
    params: { threadId: string; title?: string; questions: QuestionItem[] };
    result: { answers: Record<string, string[]> };
  };
  "thread.import": {
    params: { worktreeId: string; repoId?: string; title?: string; provider?: AgentProvider; messages?: unknown[] };
    result: { thread: Thread };
  };
  "dag.get": {
    params: { threadId: string };
    result: {
      rootThreadId: string;
      nodes: { thread: Thread; checkpoints: Checkpoint[] }[];
      edges: {
        id: string; parentThreadId: string; parentTurn: number; childThreadId: string;
        checkpointId: string; label: string; createdAt: string;
      }[];
    };
  };
  "racing.list": {
    params: { worktreeId?: string; id?: string } | undefined;
    result: { sessions: RacingSession[]; session?: RacingSession };
  };
  "verification.list": {
    params: { threadId?: string } | undefined;
    result: { reports: VerificationReport[] };
  };
  "task.list": {
    params: TaskFilter | undefined;
    result: { tasks: OrchestratorTask[] };
  };
  "task.upsert": {
    params: { task?: OrchestratorTask } & Partial<OrchestratorTask>;
    result: { task: OrchestratorTask };
  };
  "telemetry.usage": {
    params: { threadId?: string; repoId?: string; sinceHours?: number } | undefined;
    result: UsageSummary;
  };
  "telemetry.updateBudget": {
    params: { dailyBudgetUsd?: number | null; pauseOnBudgetExceeded?: boolean; revision?: string };
    result: { ok: boolean; dailyBudgetUsd?: number | null; pauseOnBudgetExceeded?: boolean };
  };
}

export type RpcMethodName = keyof RpcMethodMap;
export type RpcParams<M extends RpcMethodName> = RpcMethodMap[M]["params"];
export type RpcResult<M extends RpcMethodName> = RpcMethodMap[M]["result"];

// ============================================================================
// 5. Push Event Definitions (Server -> Client Notifications)
// ============================================================================

export interface PushEventMap {
  "folders.changed": Record<string,never>;
  "desk.changed":{version?:number};
  "agent.commandsChanged": { threadId: string };
  "agent.providersChanged": { changed: boolean };
  "device.accessChanged": { access: "view" | "control" };
  "pty.controlChanged": { sessionId: string; controlling: boolean; viewId:string; controlEpoch:number };
  "pty.output": {
    sessionId: string;
    dataBase64: string;
    seq: number;
    droppedBytes?: number;
  };
  "pty.changed": { session: PtySession };
  "pty.exit": {
    sessionId: string;
    exitCode: number;
    signal?: string;
    exitedAt: string;
  };
  "thread.event": {
    event: ThreadEvent;
  };
  "thread.stalled": {
    threadId: string;
    turn: number;
    silentSec: number;
  };
  "permission.requested": {
    permission: PermissionRequest;
  };
  "permission.resolved": {
    commit?: DecisionCommit | null;
    permission: PermissionRequest;
  };
  "question.requested": {
    question: QuestionRequest;
  };
  "question.resolved": {
    commit?: DecisionCommit | null;
    question: QuestionRequest;
  };
  "node.alert": {
    alert: NodeAlert;
  };
  "node.telemetry": {
    telemetry: NodeTelemetry;
  };
  /** Desktop-only invalidation. Inspect the version via the editor before saving. */
  "plugin.catalogChanged": {
    revision: number; id: string; revoked: boolean; project: string | null;
  };
  "extension.documentChanged": {
    worktreeId: string;
    path: string;
    documentId: string;
    targetId: string;
    revision?: string;
  };
  "fs.changed": {
    worktreeId: string;
    paths: string[];
    timestamp: string;
  };
  "context.compacted": ContextCompactionRecord;
  "context.rebuilt": { threadId: string; reason: string };
  "usage.updated": UsageEntry;
  "thread.markChanged": ThreadMark;
  "thread.handoffChanged": { threadId: string };
  "needsYou.updated": { items: NeedsYouItem[]; stale?: boolean };
  "verification.updated": VerificationReport;
  "racing.updated": RacingSession;
  "port.changed": Record<string, never>;
  "port.discovered": { ports: DiscoveredPort[] };
  "automation.frame": {
    sessionId?: string;
    viewId?: string;
    kind?: "browser" | "computer";
    format?: "jpeg" | "png";
    image: string;
    width?: number;
    height?: number;
    url?: string;
    timestamp?: number;
  };
  "providers.updated": {
    reason: string;
    catalogOnly?: boolean;
    instanceId?: string;
    timestamp?: string;
  };
  "chart.changed": Record<string, never>;
  "continuity.changed": Record<string, never>;
  "group.changed": { revision: number };
  "rateLimit.updated": RateLimitGuardStatus;
  "automation.changed": { scope: "workflow" | "trigger" | "bot" };
  "workflow.updated": DurableWorkflowRunView;
  "skills.updated": { reason: string; skillId?: string; scope?: string };
  "mcpRegistry.updated": { reason: string; serverId?: string };
  "delegation.updated": { delegation: DelegationInvocationResult };
  "swarm.updated": { swarm: SwarmSnapshot };
  "swarm.boardPosted": { swarmId: string; post: SwarmBoardPost };
}

export type PushEventName = keyof PushEventMap;
export type PushEventPayload<E extends PushEventName> = PushEventMap[E];

// ============================================================================
// 6. Runtime Method Name Constants & Type Guards
// ============================================================================

export const RpcMethods = {
  SyncHello: "sync.hello",
  SyncReplay: "sync.replay",
  NodeInfo: "node.info",
  NodeTelemetry: "node.telemetry",
  DeviceRequestSsh: "device.requestSsh",
  SshListTargets: "ssh.listTargets",
  SshUpsertTarget: "ssh.upsertTarget",
  SshDeleteTarget: "ssh.deleteTarget",
  SshConnect: "ssh.connect",
  SshBootstrap: "ssh.bootstrap",
  SshManageRemote: "ssh.manageRemote",
  PortForward: "port.forward",
  PortList: "port.list",
  PortUnforward: "port.unforward",
  CoordAuthCitadel: "coord.auth.citadel",
  CoordDeviceRegister: "coord.device.register",
  CoordDeviceList: "coord.device.list",
  CoordDeviceRevoke: "coord.device.revoke",
  CoordTokenCreate: "coord.token.create",
  CoordSignalOffer: "coord.signal.offer",
  CoordSignalAnswer: "coord.signal.answer",
  CoordSignalIce: "coord.signal.ice",
  CoordNotifyBlind: "coord.notify.blind",
  RepoList: "repo.list",
  RepoAdd: "repo.add",
  RepoRemove: "repo.remove",
  RepoTrustSetup: "repo.trustSetup",
  WorktreeCreate: "worktree.create",
  WorktreeList: "worktree.list",
  WorktreeRemove: "worktree.remove",
  GitStatus: "git.status",
  GitDiff: "git.diff",
  GitStage: "git.stage",
  GitUnstage: "git.unstage",
  GitCommit: "git.commit",
  GitDraftCommit: "git.draftCommit",
  GitPush: "git.push",
  FsListTree: "fs.listTree",
  FsSearchFiles: "fs.searchFiles",
  FsSearchText: "fs.searchText",
  FsReadFile: "fs.readFile",
  FsCreateFile:"fs.createFile",
  FsWriteFile: "fs.writeFile",
  CheckpointList: "checkpoint.list",
  CheckpointDiff: "checkpoint.diff",
  CheckpointRollback: "checkpoint.rollback",
  PtyCreate: "pty.create",
  PtyList: "pty.list",
  PtyAttach: "pty.attach",
  PtyTakeControl: "pty.takeControl",
  PtyDetach: "pty.detach",
  PtyInput: "pty.input",
  PtyResize: "pty.resize",
  PtyKill: "pty.kill",
  ProviderListProfiles: "provider.listProfiles",
  ProviderUpsertProfile: "provider.upsertProfile",
  ProviderDeleteProfile: "provider.deleteProfile",
  ProviderTestProfile: "provider.testProfile",
  ProviderProbeProfileModels: "provider.probeProfileModels",
  ProviderListInstances: "provider.listInstances",
  ProviderUpsertInstance: "provider.upsertInstance",
  ProviderDeleteInstance: "provider.deleteInstance",
  AgentProbeDoctor: "agent.probeDoctor",
  SessionListExternal: "session.listExternal",
  SessionAdoptExternal: "session.adoptExternal",
  ThreadFork: "thread.fork",
  ThreadPromote: "thread.promote",
  ThreadSetDone: "thread.setDone",
  ThreadRename: "thread.rename",
  ThreadSummarizeTitle: "thread.summarizeTitle",
  ThreadPredictPrompt: "thread.predictPrompt",
  ThreadCreate: "thread.create",
  ChartShare: "chart.share",
  ChartSnapshots: "chart.snapshots",
  ContinuityStatus: "continuity.status",
  ContinuityFetch: "continuity.fetch",
  ContinuityPublish: "continuity.publish",
  ContinuityDismiss: "continuity.dismiss",
  ContinuityShare: "continuity.share",
  PluginList: "plugin.list",
  PluginInspect: "plugin.inspect",
  PluginManage: "plugin.manage",
  PluginSession: "plugin.session",
  ExtensionTools: "extension.tools",
  ExtensionAgent: "extension.agent",
  ExtensionPreview: "extension.preview",
  ExtensionAccess: "extension.access",
  ExtensionCall: "extension.call",
  ExtensionCancel: "extension.cancel",
  GroupList: "group.list",
  GroupChange: "group.change",
  ThreadList: "thread.list",
  ThreadGet: "thread.get",
  ThreadEvents: "thread.events",
  ReferencePreview: "reference.preview",
  ReferenceAuthorize: "reference.authorize",
  ThreadPrompt: "thread.prompt",
  ThreadWithdrawPrompt: "thread.withdrawPrompt",
  ThreadCancel: "thread.cancel",
  ThreadHandoffToTerminal: "thread.handoffToTerminal",
  ThreadSetPolicy: "thread.setPolicy",
  ThreadRestart: "thread.restart",
  ThreadHandoff: "thread.handoff",
  AgentListModels: "agent.listModels",
  AgentListProviders: "agent.listProviders",
  AgentSaveProvider: "agent.saveProvider",
  AgentDeleteProvider: "agent.deleteProvider",
  AgentSetCliOverride: "agent.setCliOverride",
  AgentListCommands: "agent.listCommands",
  QuestionList: "question.list",
  QuestionAnswer: "question.answer",
  ReviewSendInlineComments: "review.sendInlineComments",
  PermissionList: "permission.list",
  PermissionResolve: "permission.resolve",
  GitDiscard: "git.discard",
  ReviewExportAuditBundle: "review.exportAuditBundle",
  ContextCompact: "context.compact",
  ContextStatus: "context.status",
  UsageSummary: "usage.summary",
  UsageAnalytics: "usage.analytics",
  UsageEntries: "usage.entries",
  UsageSetBudget: "usage.setBudget",
  PolicyGetRules: "policy.getRules",
  PolicySetRules: "policy.setRules",
  VerificationPreview: "verification.preview",
  VerificationRun: "verification.run",
  NeedsYouList: "needsYou.list",
  OrchestratorListTasks: "orchestrator.listTasks",
  OrchestratorUpsertTask: "orchestrator.upsertTask",
  RacingStart: "racing.start",
  RacingSnapshot: "racing.snapshot",
  RacingCompare: "racing.compare",
  RacingCompose: "racing.compose",
  RacingDeliver: "racing.deliver",
  RacingPrepareTarget: "racing.prepareTarget",
  RacingPreviewRestore: "racing.previewRestore",
  RacingRestore: "racing.restore",
  RacingVerify: "racing.verify",
  RacingGet: "racing.get",
  RacingPreviewJudge: "racing.previewJudge",
  RacingJudge: "racing.judge",
  RacingAdopt: "racing.adopt",
  DagTree: "dag.tree",
  MemoryList: "memory.list",
  MemoryUpsert: "memory.upsert",
  MemoryDelete: "memory.delete",
  AutomationListTriggers: "automation.listTriggers",
  AutomationPauseTrigger: "automation.pauseTrigger",
  WorkflowScheduleStatus: "workflow.scheduleStatus",
  WorkflowPauseSchedule: "workflow.pauseSchedule",
  AutomationUpsertTrigger: "automation.upsertTrigger",
  AutomationDeleteTrigger: "automation.deleteTrigger",
  ConnectorsListIssues: "connectors.listIssues",
  ConnectorsCreatePr: "connectors.createPr",
  ConnectorsPullPrComments: "connectors.pullPrComments",
  ConnectorsGetPrStatus: "connectors.getPrStatus",
  ConnectorsGetCiFailureLogs: "connectors.getCiFailureLogs",
  ConnectorsReplyPrComment: "connectors.replyPrComment",
  PortDiscover: "port.discover",
  WolWake: "wol.wake",
  BotList: "bot.list",
  BotUpsert: "bot.upsert",
  BotDelete: "bot.delete",
  BotRun: "bot.run",
  BotWebhookConfig: "bot.webhookConfig",
  RoverOverview: "rover.overview",
  RoverContextHub: "rover.contextHub",
  RoverMemoryUpsert: "rover.memory.upsert",
  RoverMemoryDelete: "rover.memory.delete",
  RoverThread: "rover.thread",
  McpPoolStatus: "mcp.poolStatus",
  McpPoolRestart: "mcp.poolRestart",
  McpPoolEvict: "mcp.poolEvict",
  WorktreeSpaceAnalysis: "worktree.spaceAnalysis",
  WorktreeCleanupExecute: "worktree.cleanupExecute",
  VaultSearch: "vault.search",
  VaultReindex: "vault.reindex",
  VaultStats: "vault.stats",
  ThreadHandoffExport: "thread.handoffExport",
  ThreadHandoffImport: "thread.handoffImport",
  ThreadHandoffStatus: "thread.handoffStatus",
  ThreadHandoffAbort: "thread.handoffAbort",
  ReviewBuildTour: "review.buildTour",
  ReviewMarkStopRead: "review.markStopRead",
  ReviewAskStop: "review.askStop",
  RateLimitStatus: "rateLimit.status",
  RateLimitSetConfig: "rateLimit.setConfig",
  RateLimitClearCooldown: "rateLimit.clearCooldown",
  DiagnosticsTelemetry: "diagnostics.telemetry",
  DiagnosticsBreadcrumbs: "diagnostics.breadcrumbs",
  DiagnosticsDismissPressure: "diagnostics.dismissPressure",
  WorkflowList: "workflow.list",
  WorkflowPreview: "workflow.preview",
  WorkflowSchedules: "workflow.schedules",
  WorkflowSchedule: "workflow.schedule",
  WorkflowUpsert: "workflow.upsert",
  WorkflowDelete: "workflow.delete",
  WorkflowStart: "workflow.start",
  WorkflowPending: "workflow.pending",
  WorkflowActivity: "workflow.activity",
  WorkflowRuns: "workflow.runs",
  WorkflowSignal: "workflow.signal",
  WorkflowCancel: "workflow.cancel",
  McpAppReadResource: "mcpApp.readResource",
  McpAppCallTool: "mcpApp.callTool",
  McpAppUpdateModelContext: "mcpApp.updateModelContext",
  McpAppListContext: "mcpApp.listContext",
  SpeechGetConfig: "speech.getConfig",
  SpeechSetConfig: "speech.setConfig",
  SpeechTranscribe: "speech.transcribe",
  SkillList: "skill.list",
  SkillRead: "skill.read",
  SkillInstall: "skill.install",
  SkillRemove: "skill.remove",
  SkillToggle: "skill.toggle",
  SkillImportExternal: "skill.importExternal",
  McpRegistryList: "mcp.registryList",
  McpRegistryUpsert: "mcp.registryUpsert",
  McpRegistryDelete: "mcp.registryDelete",
  McpRegistryTest: "mcp.registryTest",
  HubAgentTool: "hub.agentTool",
  AgentAvailable: "agent.available",
  AgentInvoke: "agent.invoke",
  AgentSendMessage: "agent.sendMessage",
  AgentStatus: "agent.status",
  AgentCancel: "agent.cancel",
  SwarmList: "swarm.list",
  SwarmGet: "swarm.get",
  SwarmBoard: "swarm.board",
  SwarmCreate: "swarm.create",
  SwarmAddMember: "swarm.addMember",
  SwarmPost: "swarm.post",
  SwarmUpsertTask: "swarm.upsertTask",
  SwarmPause: "swarm.pause",
  SwarmResume: "swarm.resume",
  SwarmAbort: "swarm.abort",
  SwarmMergeMember: "swarm.mergeMember",
  CoreRegister: "core.register",
  CoreReply: "core.reply",
  CoreEvent: "core.event",
  AutomationAgentTool: "automation.agentTool",
  RoverMetaTool: "rover.metaTool",
  GitBranches: "git.branches",
  GitStageHunk: "git.stageHunk",
  GitUnstageHunk: "git.unstageHunk",
  GitDiscardHunk: "git.discardHunk",
  CheckpointCreate: "checkpoint.create",
  SshOpenPty: "ssh.openPty",
  SshRemoteService: "ssh.remoteService",
  PortRemove: "port.remove",
  PairList: "pair.list",
  PairUpdate: "pair.update",
  PermissionRequest: "permission.request",
  QuestionAsk: "question.ask",
  ThreadImport: "thread.import",
  DagGet: "dag.get",
  RacingList: "racing.list",
  VerificationList: "verification.list",
  TaskList: "task.list",
  TaskUpsert: "task.upsert",
  TelemetryUsage: "telemetry.usage",
  TelemetryUpdateBudget: "telemetry.updateBudget",
  CommandLookup: "command.lookup",
} as const satisfies Record<string, RpcMethodName>;

export const PushEvents = {
  FoldersChanged: "folders.changed",
  DeskChanged: "desk.changed",
  AgentCommandsChanged: "agent.commandsChanged",
  AgentProvidersChanged: "agent.providersChanged",
  DeviceAccessChanged: "device.accessChanged",
  PtyControlChanged: "pty.controlChanged",
  PtyOutput: "pty.output",
  PtyChanged: "pty.changed",
  PtyExit: "pty.exit",
  ThreadEvent: "thread.event",
  ThreadStalled: "thread.stalled",
  PermissionRequested: "permission.requested",
  PermissionResolved: "permission.resolved",
  QuestionRequested: "question.requested",
  QuestionResolved: "question.resolved",
  NodeAlert: "node.alert",
  NodeTelemetry: "node.telemetry",
  PluginCatalogChanged: "plugin.catalogChanged",
  ExtensionDocumentChanged: "extension.documentChanged",
  FsChanged: "fs.changed",
  ContextCompacted: "context.compacted",
  ContextRebuilt: "context.rebuilt",
  UsageUpdated: "usage.updated",
  ThreadMarkChanged: "thread.markChanged",
  ThreadHandoffChanged: "thread.handoffChanged",
  NeedsYouUpdated: "needsYou.updated",
  VerificationUpdated: "verification.updated",
  RacingUpdated: "racing.updated",
  PortsChanged: "port.changed",
  PortDiscovered: "port.discovered",
  AutomationFrame: "automation.frame",
  ProvidersUpdated: "providers.updated",
  ChartChanged: "chart.changed",
  ContinuityChanged: "continuity.changed",
  GroupChanged: "group.changed",
  RateLimitUpdated: "rateLimit.updated",
  AutomationChanged: "automation.changed",
  WorkflowUpdated: "workflow.updated",
  SkillsUpdated: "skills.updated",
  McpRegistryUpdated: "mcpRegistry.updated",
  DelegationUpdated: "delegation.updated",
  SwarmUpdated: "swarm.updated",
  SwarmBoardPosted: "swarm.boardPosted",
} as const satisfies Record<string, PushEventName>;

export type SwarmStatus = "active" | "paused" | "completed" | "aborted";
export type SwarmMemberState = "waiting" | "working" | "blocked" | "done" | "killed";
export type SwarmBoardPostKind = "brief" | "post" | "task" | "review" | "merge_request" | "system";
export type SwarmTaskStatus = "pending" | "claimed" | "in_progress" | "review" | "done" | "blocked";

export interface SwarmSession {
  id: string;
  repoId: string;
  baseWorktreeId: string;
  targetBranch: string;
  title: string;
  goal: string;
  coordinatorMemberId: string;
  status: SwarmStatus;
  maxTurns: number;
  maxTokens: number;
  usedTurns: number;
  usedTokens: number;
  createdAt: string;
  updatedAt: string;
}

export interface SwarmMember {
  id: string;
  swarmId: string;
  name: string;
  role: string;
  provider: string;
  model?: string;
  profileId?: string;
  instanceId?: string;
  threadId: string;
  worktreeId: string;
  workspaceMode: "inherit" | "worktree";
  policy: string;
  state: SwarmMemberState;
  lastSeenSeq: number;
  turnCount: number;
  tokenCount: number;
  mergeStatus?: "" | "ready" | "merged" | "conflict" | "abort_failed";
  createdAt: string;
  updatedAt: string;
}

export interface SwarmBoardPost {
  seq: number;
  swarmId: string;
  fromMember: string;
  mentions: string[];
  kind: SwarmBoardPostKind;
  text: string;
  attachments?: string[];
  createdAt: string;
}

export interface SwarmTask {
  id: string;
  swarmId: string;
  title: string;
  description: string;
  status: SwarmTaskStatus;
  ownerMember: string;
  dependsOn: string[];
  resultSummary?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SwarmSnapshot {
  session: SwarmSession;
  members: SwarmMember[];
  tasks: SwarmTask[];
  board: SwarmBoardPost[];
}

export interface CreateSwarmParams {
  /** Bind the reviewed workspace. Only explicitly selected changes are copied. */
  snapshotStamp?: string;
  includePaths?: string[];
  /** Off for legacy clients that use the board to dispatch the first job. */
  startCoordinator?: boolean;
  repoId?: string;
  baseWorktreeId: string;
  title: string;
  goal: string;
  maxTurns?: number;
  maxTokens?: number;
  coordinator?: {
    name?: string;
    role?: string;
    provider: string;
    model?: string;
    profileId?: string;
    /** Exact update stamp approved in the launch preview. */
    profileRevision?: string;
    instanceId?: string;
    policy?: string;
  };
  members?: Array<{
    name: string;
    role: string;
    provider: string;
    model?: string;
    profileId?: string;
    /** Exact update stamp approved in the launch preview. */
    profileRevision?: string;
    instanceId?: string;
    workspaceMode?: "inherit" | "worktree";
    policy?: string;
    brief?: string;
  }>;
}

export interface AddSwarmMemberParams {
  swarmId: string;
  name: string;
  role: string;
  provider: string;
  model?: string;
  profileId?: string;
  instanceId?: string;
  workspaceMode?: "inherit" | "worktree";
  policy?: string;
  brief?: string;
}

export interface UpsertSwarmTaskParams {
  swarmId: string;
  id?: string;
  title: string;
  description?: string;
  status?: SwarmTaskStatus;
  ownerMember?: string;
  dependsOn?: string[];
  resultSummary?: string;
}

export interface SwarmMergeMemberResult {
  merged: boolean;
  dryRun?: boolean;
  memberId: string;
  memberName: string;
  sourceBranch: string;
  targetBranch: string;
  sourceHead?: string;
  targetHead?: string;
  preflight?: "ready" | "dirtySource" | "dirtyTarget" | "conflicts" | "integrated" | "manualReview" | "merged";
  previewRevision?: string;
  commitSha?: string;
  checkpointId?: string;
  /** @deprecated Preflight only checks Git state. */
  verificationOk?: boolean;
  verificationOutput?: string;
  conflictFiles?: string[];
  diffSummary?: string;
  diffPatch?: string;
  message?: string;
}

export interface AgentInvokeParams {
  parentThreadId?: string;
  mode: "consult" | "delegate";
  provider: string;
  model?: string;
  profileId?: string;
  instanceId?: string;
  role?: string;
  prompt: string;
  attachments?: ContextAttachment[];
  policy?: string;
  worktreeId?: string;
  branch?: string;
  timeoutSec?: number;
}

export interface DelegationInvocationResult {
  /** Originating provider owns execution. Its opaque local key is display-only. */
  source?: "codex_native" | "claude_code_native";
  childTurn?: number;
  threadId: string;
  parentThreadId?: string;
  parentProvider?: string;
  worktreeId: string;
  branch?: string;
  mode: "consult" | "delegate";
  provider: string;
  model?: string;
  role?: string;
  policy: string;
  depth: number;
  /** idle requires a completed reply. blocked needs a decision, timed_out only ends
   * the wait, and unavailable retains the original index of a missing recipient. */
  status: string;
  assistantText?: string;
  error?: string;
  additions?: number;
  deletions?: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd?: number;
  durationMs: number;
}

export interface ManagedSkill {
  id: string;
  name: string;
  description: string;
  scope: "global" | "repo";
  repoId?: string;
  enabled: boolean;
  sourceKind: "inline" | "local" | "git" | "imported";
  sourceRef?: string;
  filesSha256: Record<string, string>;
  installedBy?: string;
  installedAt: string;
  updatedAt: string;
  path: string;
}

export interface ExternalSkillCandidate {
  id: string;
  name: string;
  description: string;
  sourceLabel: string;
  sourcePath: string;
  alreadyManaged: boolean;
}

export interface InstallSkillInput {
  createOnly?: boolean;
  sourceKind: "inline" | "local" | "git";
  id?: string;
  name?: string;
  description?: string;
  content?: string;
  localPath?: string;
  gitUrl?: string;
  gitSubpath?: string;
  scope?: "global" | "repo";
  repoId?: string;
  enabled?: boolean;
  installedBy?: string;
}

export interface ManagedMcpServer {
  id: string;
  name: string;
  description?: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  secretKeys: string[];
  enabled: boolean;
  scope: "global" | "repo";
  repoId?: string;
  installedBy?: string;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertManagedMcpServerInput {
  id: string;
  name: string;
  description?: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  secretEnv?: Record<string, string>;
  removeSecretKeys?: string[];
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
  scope?: "global" | "repo";
  repoId?: string;
  installedBy?: string;
}

export interface McpRegistryTestResult {
  ok: boolean;
  toolCount: number;
  tools: string[];
  latencyMs: number;
  error?: string;
}

export function isJsonRpcResponse(
  msg: unknown,
): msg is JsonRpcResponse {
  if (typeof msg !== "object" || msg === null) return false;
  const record = msg as Record<string, unknown>;
  return (
    record.jsonrpc === "2.0" &&
    "id" in record &&
    ("result" in record || "error" in record)
  );
}

export function isJsonRpcNotification(
  msg: unknown,
): msg is JsonRpcNotification {
  if (typeof msg !== "object" || msg === null) return false;
  const record = msg as Record<string, unknown>;
  return (
    record.jsonrpc === "2.0" &&
    typeof record.method === "string" &&
    !("id" in record)
  );
}


export interface AppearanceSnapshot {
  revision: string;
  value: unknown;
  devices?: Record<string, boolean>;
  writable: boolean;
}

// ============================================================================
// 7. Ecosystem Absorption v2 Domain Types
// ============================================================================

export interface McpPoolEntryStatus {
  fingerprint: string;
  name: string;
  command: string;
  args: string[];
  state: "running" | "circuit_open" | "stopped";
  pid?: number;
  totalRequests: number;
  activeRequests: number;
  startedAt: string;
  lastUsedAt: string;
  cooldownRemainingMs: number;
  lastError: string;
}

export interface McpPoolSnapshot {
  entries: McpPoolEntryStatus[];
  failedStartCooldownMs: number;
}

export interface ArtifactDirBreakdown {
  relPath: string;
  bytes: number;
  fileCount: number;
}

export interface WorktreeSafetyHold {
  code: string;
  severity: "hard" | "soft";
  message: string;
}

export interface WorktreeSpaceEntry {
  revision: string;
  worktreeId: string;
  repoId: string;
  name: string;
  branch: string;
  path: string;
  isMain: boolean;
  exists: boolean;
  totalBytes: number;
  artifactBytes: number;
  fileCount: number;
  skippedSharedDirs: string[];
  artifacts: ArtifactDirBreakdown[];
  holds: WorktreeSafetyHold[];
  canPruneArtifacts: boolean;
  canRemoveWorktree: boolean;
}

export interface WorktreeSpaceReport {
  repoId: string;
  defaultBranch: string;
  totalBytes: number;
  totalReclaimableBytes: number;
  entries: WorktreeSpaceEntry[];
}

export interface CleanupExecuteResult {
  worktreeId: string;
  mode: "prune_artifacts" | "remove_worktree";
  reclaimedBytes: number;
  removedPaths: string[];
  removedWorktree: boolean;
}

export interface VaultSearchHit {
  docId: string;
  sourceKind: "thread" | "memory" | "external_session" | string;
  refId: string;
  threadId: string;
  title: string;
  snippet: string;
  filePath: string;
  updatedAt: string;
  rank: number;
}

export interface VaultFtsStats {
  totalDocs: number;
  threadDocs: number;
  memoryDocs: number;
  externalDocs: number;
  lastIndexedAt: string;
}

export interface VaultReindexResult {
  indexed: number;
  skipped: number;
  elapsedMs: number;
  complete: boolean;
  stats: VaultFtsStats;
}

export interface ThreadHandoffStatus {
  threadId: string;
  state: "idle" | "draining_turn" | "locked_read_only" | "transferred";
  targetNode: string;
  lockedAt: string;
  reason: string;
}

export interface PeerThreadHandoffBundle {
  bundleVersion: number;
  sourceNode: string;
  exportedAt: string;
  thread: Thread;
  events: ThreadEvent[];
  handoffSummary: string;
  gitBundle?: {
    branch: string;
    headSha: string;
    stagedPatch: string;
    unstagedPatch: string;
    untrackedFiles: Array<{ relPath: string; contentBase64: string; sizeBytes: number }>;
    skippedFiles: string[];
    lfsBlocked: boolean;
  };
  checksumSha256: string;
}

export interface PeerHandoffImportResult {
  thread: Thread;
  importedEvents: number;
  replayed?: boolean;
  gitApplied?: {
    appliedStaged: boolean;
    appliedUnstaged: boolean;
    restoredUntracked: number;
    warnings: string[];
  };
}

export interface ReviewGuideExcerpt {
  path: string;
  language: string;
  startLine: number;
  header: string;
  lines: string[];
  additions: number;
  deletions: number;
}

export interface ReviewTourStop {
  stopId: string;
  index: number;
  category: string;
  title: string;
  summary: string;
  riskLevel: "high" | "medium" | "low";
  files: string[];
  additions: number;
  deletions: number;
  read: boolean;
  excerpts: ReviewGuideExcerpt[];
}

export interface ReviewTour {
  tourKey: string;
  repoId: string;
  worktreeId: string;
  headSha: string;
  totalFiles: number;
  totalAdditions: number;
  totalDeletions: number;
  readCount: number;
  stops: ReviewTourStop[];
}

export interface RateLimitGuardConfig {
  managedEnvsEnabled: boolean;
  apiAutoFailover: boolean;
  defaultCooldownSecs: number;
}

export interface ActiveCooldownView {
  targetKey: string;
  targetKind: "api_profile" | "cli_instance" | string;
  provider: string;
  cooldownUntil: string;
  remainingSecs: number;
  active: boolean;
  remainingRequests: number;
  remainingTokens: number;
  reason: string;
  updatedAt: string;
}

export interface QuotaWindow {
  kind: string;
  minutes?: number;
  remaining?: number;
  limit?: number;
  remainingPercent?: number;
  resetsAt?: string;
}

export interface QuotaSnapshot {
  targetKey: string;
  provider: string;
  model: string;
  observedAt: string;
  expiresAt: string;
  windows: QuotaWindow[];
}

export interface RateLimitGuardStatus {
  quotas?: QuotaSnapshot[];
  config: RateLimitGuardConfig;
  cooldowns: ActiveCooldownView[];
  passiveOnly: boolean;
  cooldownsAvailable?: boolean;
}

export interface OperationAttribution {
  component: string;
  operation: string;
  calls: number;
  errors: number;
  totalMs: number;
  maxMs: number;
  p95Ms: number;
  logicalBytes: number;
}

export interface BreadcrumbEntry {
  seq: number;
  timestamp: string;
  component: string;
  message: string;
  detail: string;
}

export interface HostPressureAlert {
  alertKey: string;
  severity: "warn" | "critical";
  title: string;
  detail: string;
  value: number;
  threshold: number;
  dismissed: boolean;
}

export interface DiagnosticsSnapshot {
  watchdog: {
    running: boolean;
    stallCount: number;
    maxLagMs: number;
    lastLagMs: number;
    thresholdMs: number;
  };
  diskFreeBytes: number;
  memoryUsedPct: number;
  pressureAlerts: HostPressureAlert[];
  attributions: OperationAttribution[];
}

export type WorkflowSource =
  | { kind: "once"; at: string; zone: string }
  | { kind: "cron"; expression: string; zone: string }
  | { kind: "head" }
  | { kind: "file"; path: string };
export interface WorkflowClockSettings {
  source: WorkflowSource;
  missed: "skip" | "latest";
  maxRunsPerHour: number;
  maxModelCallsPerHour: number;
  releases: string[];
}
export interface WorkflowClockEdit {
  op: "preview" | "arm";
  workflowId: string;
  expectedVersion: number;
  expectedRevision: number;
  worktreeId: string;
  settings: WorkflowClockSettings;
  consent?: string;
}
export type WorkflowSlot = { utc: number; label: string; skipped: number };
export interface WorkflowClock {
  workflowId: string;
  version: number;
  revision: number;
  worktreeId: string;
  state: "active" | "completed" | "paused" | "needsReview";
  note: string;
  settings: WorkflowClockSettings;
  next: WorkflowSlot[];
  updated: number;
  overdue: boolean;
  lastRun: string;
}
export interface WorkflowPendingWrite {
  runId: string; stepId: string; worktreeId: string; output: string; created: number;
}
export type WorkflowClockStatus = Omit<WorkflowClock, "settings">;
export interface WorkflowSchedules { schedules: WorkflowClock[]; pending: WorkflowPendingWrite[] }

export type WorkflowPreviewEntry = {
  id:string;
  status:"local"|"review"|"skipped"|"model"|"write"|"sample"|"command";
  result: Record<string,unknown>;
};
export type WorkflowAction =
  | { type:"measure"; baseline:number|null;current:number|null;unit:string;baselineUnit:string;channel:string }
  | { type:"biRead"; path:string;documentId:string;revision:string;widgetId:string;baselineLabel:string;currentLabel:string;metric:string;dimension:string;unit:string;channel:string }
  | { type:"test";source:string;field:"baseline"|"current"|"dropPercent"|"unit"|"channel"|"comparable";
      op:"gt"|"gte"|"lt"|"lte"|"eq"|"ne"|"isMissing";value:number|boolean|string|null }
  | { type:"join";mode:"all"|"selected" }
  | { type:"analyze"; source:string }
  | { type:"biExport";source:string;filename:string };
export interface WorkflowLinks {
  needs:string[];
  when?:{step:string;outcome:"true"|"false"|"missing"};
  action?:WorkflowAction;
  maxAttempts?:number;
  timeoutSec?:number;
}
export interface WorkflowStepSpec {
  id: string;
  kind: "worktree_create" | "agent_prompt" | "shell_verify" | "human_signal" | "git_commit"
    | "plugin_tool" | "local_artifact" | "condition" | "join";
  flow?:WorkflowLinks;
  title: string;
  prompt?: string;
  command?: string;
  branch?: string;
  signalName?: string;
  signalTimeoutHours?: number;
  commitMessage?: string;
  provider?: string;
  model?: string;
  profileId?: string;
  instanceId?: string;
  targetRevision?: string;
  reasoningEffort?: string;
  baseBranch?: string;
}

export interface DurableWorkflowView {
  id: string;
  name: string;
  description: string;
  repoId: string;
  baseBranch: string;
  steps: WorkflowStepSpec[];
  enabled: boolean;
  version?: number;
  createdAt: string;
  updatedAt: string;
}

/** Optional review in a waiting human step's outputJson. The host computes
 * it from the frozen definition and allowed fields for exactly one action. */
export type WorkflowReview =
  | { kind: "model"; stepId: string; label: string; profileId: string; profileUpdatedAt?: string | null; provider: "api"; model: string;
      prompt: string; fields: { channel: string; sales: number } }
  | { kind: "export"; stepId: string; label: string; path: string; revision: string; filename: string };

export interface DurableWorkflowStepRecord {
  runId: string;
  stepIndex: number;
  stepId: string;
  stepKind: string;
  title: string;
  status: string;
  outputJson: string;
  errorText: string;
  startedAt: string;
  completedAt: string;
}

export interface DurableWorkflowRunRecord {
  id: string;
  workflowId: string;
  workflowName: string;
  repoId: string;
  worktreeId: string;
  status: "running" | "waiting_signal" | "completed" | "failed" | "cancelled";
  currentStep: number;
  contextJson: string;
  waitingSignal: string;
  signalPrompt: string;
  signalDeadline: string;
  lastError: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string;
  definitionVersion?: number;
  runRevision?: number;
  activeRequestId?: string;
  activeAttempt?: number;
  lastDecisionId?: string;
}

/** A pointer into the journal, never a grant or the decision payload. */
export interface WorkflowRequest {
  runId: string;
  workflowId: string;
  workflowName: string;
  repoId: string;
  requestId: string;
  revision: number;
}

/** Summary only. Re-read a specific run before rendering any decision. */
export type WorkflowActivity = Pick<DurableWorkflowRunRecord,
  "id"|"workflowId"|"workflowName"|"repoId"|"status"|"currentStep"|"updatedAt"|
  "definitionVersion"|"runRevision"|"activeRequestId">;
export interface DurableWorkflowRunView {
  run: DurableWorkflowRunRecord;
  steps: DurableWorkflowStepRecord[];
}

export interface FormattedMcpAppContext {
  key: string;
  server: string;
  tool: string;
  text: string;
  updatedAt: string;
}

export interface SpeechDictationConfig {
  /** Only local editors receive this optimistic concurrency token. */
  configRevision?: string;
  destinationRevision?: string;
  mode: "hybrid" | "web_speech" | "whisper_api";
  whisperProfileId: string;
  whisperModel: string;
  language: string;
  fillerCleanup: boolean;
  customWords: Record<string, string>;
}

export interface PrCheckItem {
  name: string;
  status: string;
  conclusion: string;
  state: "passing" | "failing" | "pending" | "neutral";
  url?: string;
  runId?: string;
  workflowName?: string;
}

export interface PrReviewCommentItem {
  id: string;
  author: string;
  path: string;
  line: number;
  body: string;
  createdAt: string;
}

export interface PrStatusSnapshot {
  provider: "github" | "gitlab";
  number: string;
  title: string;
  url: string;
  state: string;
  isDraft: boolean;
  headRefName: string;
  baseRefName: string;
  mergeable: string;
  reviewDecision: string;
  checks: PrCheckItem[];
  comments: PrReviewCommentItem[];
}

export interface BotWebhookConfig {
  triggerId: string;
  url: string;
  headerName: string;
  secretFingerprint: string;
  enabled: boolean;
  secret?: string;
}
