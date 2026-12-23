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
  indexStatus: GitFileChangeCode;
  worktreeStatus: GitFileChangeCode;
  staged: boolean;
  additions: number;
  deletions: number;
  binary?: boolean;
}

export interface GitStatusResult {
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

export interface GitDiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: GitDiffLine[];
}

export interface GitFileDiff {
  path: string;
  oldPath?: string;
  status: "modified" | "added" | "deleted" | "renamed" | "binary";
  additions: number;
  deletions: number;
  language?: string;
  hunks: GitDiffHunk[];
  rawPatch?: string;
  imageDiff?: {
    mimeType: string;
    oldBase64?: string;
    newBase64?: string;
  };
}

export interface GitDiffResult {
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
  | "shell"
  | "file_write"
  | "file_delete"
  | "mcp_tool"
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

export interface QuestionRequest {
  id: string;
  threadId: string;
  worktreeId: string;
  nodeId: string;
  source: "grill_me" | "claude_code" | "codex" | "api";
  title?: string;
  stepIndex: number;
  totalSteps?: number;
  questions: QuestionItem[];
  status: "pending" | "answered" | "cancelled";
  answers?: Record<string, string[]>;
  createdAt: string;
  answeredAt?: string;
}

export type Schedule={id:string;threadId:string;name:string;text:string;mode:"session"|"reuse"|"tree";every:"once"|"daily"|"weekly";next:number;enabled:boolean;running?:boolean;catchUp:boolean;history?:Array<{at:number;result:string;threadId?:string}>};
export type SessionInfo={title?:string; state?:"archived"|"archiving"|"removing"|"trash";removed?:number;queue:Array<{id:string;text:string;sending:boolean;prompt?:RpcMethodMap["thread.prompt"]["params"]}>;paused:boolean};
export type Desk={version:number;sessions:Record<string,SessionInfo>;jobs:Schedule[];retention:number;power:string;awake:boolean;powerFailed:boolean};
export type DeskEdit={action:string;threadId?:string;confirm?:boolean;id?:string;text?:string;job?:Schedule;days?:number;prompt?:RpcMethodMap["thread.prompt"]["params"]};
export interface ContextAttachment {
  refId?:string;mime?:string;
  sourceId?:string;
  sourcePath?:string;
  sourceRevision?:string;
  sourceThread?:string;
  sourceEvent?:string;
  sourceEvents?:string[];

  extension?: { workspaceId: string; key: string; value: Record<string, unknown> };
  type: "extension" | "file" | "terminal" | "diff_comment" | "thread_ref" | "mcp" | "project" | "external" | "grant" | "image";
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
  single?:boolean;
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
  status: "pending" | "resolved";
  decision?: PermissionDecision;
  reason?: string;
  createdAt: string;
  resolvedAt?: string;
}

export interface Thread {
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
  createdAt: string;
  updatedAt: string;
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

export interface UsageEntry {
  id: string;
  threadId: string;
  repoId: string;
  provider: string;
  model: string;
  turn: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  createdAt: string;
}

export interface UsageSummary {
  totalInputTokens: number;
  totalCachedInputTokens: number;
  totalOutputTokens: number;
  cacheHitRate: number;
  totalEstimatedCostUsd: number;
  dailyEstimatedCostUsd: number;
  dailyBudgetUsd: number;
  budgetExceeded: boolean;
  entries: UsageEntry[];
}

export interface PolicyRules {
  allowCommands: string[];
  denyCommands: string[];
  protectedPaths: string[];
  secretScanEnabled: boolean;
  computerUseEnabled?: boolean;
  maxAutoFixRetries: number;
  dailyBudgetUsd: number;
  compactionProfileId?: string;
  judgeProfileId?: string;
}

export interface VerificationCheckResult {
  name: string;
  command: string;
  passed: boolean;
  exitCode: number;
  durationMs: number;
  output: string;
}

export interface VerificationReport {
  id: string;
  worktreeId: string;
  threadId: string;
  turn: number;
  attempt: number;
  passed: boolean;
  checks: VerificationCheckResult[];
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

export interface OrchestratorTask {
  id: string;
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
  provider: string;
  model: string;
  status: string;
  additions: number;
  deletions: number;
  verificationPassed?: boolean;
  estimatedCostUsd?: number;
  judgeScore?: number;
  judgeNotes?: string;
}

export interface RacingSession {
  id: string;
  repoId: string;
  baseBranch: string;
  prompt: string;
  status: "running" | "judged" | "adopted" | "cancelled";
  winnerThreadId?: string;
  judgeSummary?: string;
  candidates: RacingCandidate[];
  createdAt: string;
  updatedAt: string;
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
  relation: "fork" | "sub_worker" | "racing" | "checkpoint";
  createdAt: string;
}

export interface DagTree {
  nodes: DagNode[];
  edges: DagEdge[];
}

export interface RepoMemoryEntry {
  id: string;
  repoId: string;
  fileName: string;
  title: string;
  globs: string[];
  content: string;
  pinned: boolean;
  updatedAt: string;
}

export interface AutomationTrigger {
  id: string;
  repoId?: string;
  worktreeId?: string;
  roleId?: string;
  name: string;
  kind: "cron" | "git_hook" | "file_watch" | "webhook" | "ci_failure";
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

export interface ContextHubSnapshot {
  globalMemories: GlobalMemoryEntry[];
  repoMemories: Array<RepoMemoryEntry & { repoName?: string }>;
  discoveredFiles: DiscoveredContextFile[];
  skills: AgentCommandItem[];
  mcpTools: string[];
  estimatedPinnedTokens: number;
}

export interface ExternalIssue {
  id: string;
  provider: "github" | "gitlab" | "linear";
  number: string;
  title: string;
  state: string;
  url: string;
  labels: string[];
  author?: string;
  body?: string;
}

export interface DiscoveredPort {
  port: number;
  protocol: string;
  pid?: number;
  process?: string;
  url: string;
  source: string;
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
  | "verification_failed"
  | "error"
  | "system";

export interface ThreadEventPayloadMap {
  user_message: {
    text: string;
    grillMe?: boolean;
    mode?: "plan" | "execute";
    triggerProvenance?: string;
    attachments?: ContextAttachment[];
  };
  assistant_message: {
    text: string;
    forkedFrom?: string;
    imported?: boolean;
    isPlan?: boolean;
    model?: string;
    durationMs?: number;
    estimatedCostUSD?: number;
    estimatedCostUsd?: number;
    inputTokens?: number;
    cachedInputTokens?: number;
    outputTokens?: number;
    contextTokens?: number;
    contextWindow?: number;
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
  };
  permission_requested: {
    permission: PermissionRequest;
  };
  permission_resolved: {
    permission: PermissionRequest;
  };
  question_requested: {
    question: QuestionRequest;
  };
  question_resolved: {
    question: QuestionRequest;
  };
  checkpoint: {
    checkpoint: Checkpoint;
  };
  status_changed: {
    previous: ThreadStatus;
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
  context_compacted: ContextCompactionRecord;
  context_rebuilt: {
    reason: string;
    provider: string;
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
  logs?: string[];
  networkErrors?: Array<{ kind?: string; status?: number; url?: string; errorText?: string }>;
  items?: {
    id: string;
    label: string;
    role?: string;
    fill?: boolean;
    redacted?: boolean;
    rect?: [number, number, number, number];
    cx?: number;
    cy?: number;
  }[];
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
export interface RpcMethodMap {
  "automation.run": {
    params: {
      op: string;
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
      target?: string;
      tabId?: string;
      quality?: number;
      text?: string;
      key?: string;
      selector?: string;
      x?: number;
      y?: number;
      button?: "left" | "right" | "middle";
      clickCount?: number;
      deltaY?: number;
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
    };
  };

  // --- Node & Network ---
  "engine.coordinate": { params: { url: string; token?: string; bearer?: string }; result: { coordUrl:string; deviceId:string; stunEndpoints?:string[] } };
  "engine.setRemote": { params: { enabled: boolean }; result: { remote: boolean } };
  "appearance.get": { params: undefined; result: AppearanceSnapshot };
  "appearance.configure": { params: { devices: string[] }; result: AppearanceSnapshot };
  "appearance.save": { params: { revision: string; value: unknown }; result: AppearanceSnapshot };
  "device.invite": { params: undefined; result: { code: string; image: string } };
  "device.access": { params: undefined; result: { access: "control" | "view" } };
  "device.list": { params: undefined; result: { devices: { id: string; name: string; access: "pending" | "view" | "control" }[]; endpoints: string[] } };
  "device.setAccess": { params: { id: string; access: "control" | "view" | "revoke" }; result: { updated: boolean } };
  "engine.status": {
    params: undefined;
    result: {
      core?: { build: number; standby: number; waiting: number; active: string; paused: boolean; error: string };
      build?: string;
      managed: boolean;
      instance: string;
      busy: boolean;
      activeTurns?: number;
      activePtys?: number;
      activeGit?: boolean;
      activeAutomation?: boolean;
      scheduled?: boolean;
      remote: boolean;
    };
  };
  "engine.quit": { params: { instance: string; force: boolean }; result: { accepted: boolean } };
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
    params: {
      targetId: string;
      passphrase?: string;
      autoBootstrap?: boolean;
    };
    result: {
      target: SshTargetConfig;
      connected: boolean;
      remoteUrl?: string;
      rttMs: number;
    };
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
    result: { devices: CoordDevice[] };
  };
  "coord.device.revoke": {
    params: { deviceId: string };
    result: { revoked: boolean };
  };
  "coord.token.create": {
    params: { role?: "host" | "client"; ttlSeconds?: number } | undefined;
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
    };
    result: {
      worktree: Worktree;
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
    params: { worktreeId: string };
    result: GitStatusResult;
  };
  "git.diff": {
    params: {
      worktreeId: string;
      staged?: boolean;
      path?: string;
      baseRef?: string;
      ignoreWhitespace?: boolean;
    };
    result: GitDiffResult;
  };
  "git.stage": {
    params: {
      worktreeId: string;
      paths?: string[];
      unstage?: boolean;
      all?: boolean;
      patch?: string;
    };
    result: GitStatusResult;
  };
  "git.unstage": {
    params: {
      worktreeId: string;
      paths?: string[];
      all?: boolean;
      patch?: string;
    };
    result: GitStatusResult;
  };
  "git.operation": {
    params: {operationId:string};
    result: {state:"running"|"done"|"failed";result?:{commitSha?:string;pushed?:boolean};error?:string};
  };
  "git.commit": {
    params: {
      operationId?: string;
      expected?: {branch:string;headSha:string;indexTree:string};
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
    params: {
      worktreeId: string;
      provider?: AgentProvider;
    };
    result: {
      subject: string;
      body: string;
    };
  };
  "git.push": {
    params: {
      operationId?: string;
      commitSha?: string;
      worktreeId: string;
      remote?: string;
      branch?: string;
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
      expectedRevision?:string;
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
    params: { checkpointId: string };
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
  "pty.takeControl": { params: { sessionId: string }; result: { controlling: boolean } };
  "pty.attach": {
    params: {
      sessionId: string;
      sinceSeq?: number;
    };
    result: {
      session: PtySession;
      controlling?: boolean;
      /** Base64-encoded ring-buffer replay snapshot (up to 8 MiB). */
      snapshotBase64: string;
      seq: number;
      droppedBytes: number;
    };
  };
  "pty.detach": {
    params: { sessionId: string };
    result: { detached: boolean };
  };
  "pty.input": {
    params: {
      sessionId: string;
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
      cols: number;
      rows: number;
    };
    result: { cols: number; rows: number };
  };
  "pty.kill": {
    params: {
      sessionId: string;
      signal?: "SIGTERM" | "SIGKILL" | "SIGINT";
    };
    result: { killed: boolean };
  };

  // --- Named API Profiles (Host-Local 0600, Masked to Clients) ---
  "provider.listProfiles": {
    params: Record<string, never> | undefined;
    result: { profiles: ApiProfile[] };
  };
  "provider.upsertProfile": {
    params: {
      id?: string;
      name: string;
      protocol: ApiProfileProtocol;
      baseUrl: string;
      apiKey?: string;
      model?: string;
      maxTokens?: number;
      contextWindow?: number;
      cliPassthrough?: boolean;
    };
    result: { profile: ApiProfile };
  };
  "provider.deleteProfile": {
    params: { id: string };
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
      modelListed?:boolean;
      model?: string;
      message: string;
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
    params: { instanceId?: string; id?: string };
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
  "thread.rename": {
    params: { threadId: string; title: string };
    result: { thread: Thread };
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
    };
    result: { thread: Thread };
  };
  "reference.preview":{params:{worktreeId:string;path?:string;threadId?:string;before?:number};result:{messages?:{id:string;eventId:number;kind:string;turn:number;text:string}[];content?:string;revision?:string}};
  "desk.edit": {params:DeskEdit;result:{ok:boolean}};
  "thread.list": {
    params: { worktreeId?: string; repoId?: string } | undefined;
    result: { threads: Thread[];desk?:Desk };
  };
  "thread.get": {
    params: { threadId: string };
    result: {
      thread: Thread;
      events: ThreadEvent[];
      checkpoints: Checkpoint[];
      pendingPermissions: PermissionRequest[];
      pendingQuestions?: QuestionRequest[];
    };
  };
  "thread.events": {
    params: {
      threadId: string;
      afterEventId?: number;
      limit?: number;
    };
    result: { events: ThreadEvent[] };
  };
  "extension.access": {params:{worktreeId:string;threadId:string;tool?:string;action?:"remember"|"revoke"};result:{tool:string;permission:string;risk:string;mode:string}[]};
  "extension.call": {params:{worktreeId:string;threadId?:string;tool:string;args:Record<string,unknown>};result:unknown};
  "thread.prompt": {
    params: {
      requestId?: string;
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
    };
  };
  "thread.cancel": {
    params: { threadId: string };
    result: { cancelled: boolean };
  };
  "thread.handoffToTerminal": {
    params: { threadId: string };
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
    params: { worktreePath?: string; provider?: string; limit?: number } | undefined;
    result: { sessions: ExternalCliSessionSummary[] };
  };
  "session.adoptExternal": {
    params: {
      provider: string;
      externalSessionId: string;
      filePath?: string;
      worktreeId: string;
      title?: string;
    };
    result: { thread: Thread; importedMessages: number };
  };
  "agent.saveProvider": { params: CustomProvider; result: { saved: boolean } };
  "agent.deleteProvider": { params: { id: string }; result: { deleted: boolean } };
  "agent.setCliOverride": {
    params: { providerId: string; path: string };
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
    params: {
      questionId: string;
      answers: Record<string, string[]>;
      cancelled?: boolean;
    };
    result: {
      question: QuestionRequest;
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
      comments: InlineDiffCommentInput[];
    };
    result: {
      inlineComments: InlineDiffComment[];
      turn: number;
    };
  };
  "permission.list": {
    params: {
      threadId?: string;
      status?: "pending" | "resolved" | "all";
    } | undefined;
    result: { permissions: PermissionRequest[] };
  };
  "permission.resolve": {
    params: {
      permissionId: string;
      decision: PermissionDecision;
      reason?: string;
    };
    result: { permission: PermissionRequest };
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
    params: { repoId?: string } | undefined;
    result: UsageSummary;
  };
  "usage.setBudget": {
    params: { dailyBudgetUsd: number; compactionProfileId?: string; judgeProfileId?: string };
    result: { saved: boolean };
  };
  "policy.getRules": {
    params: undefined;
    result: { rules: PolicyRules };
  };
  "policy.setRules": {
    params: { rules: PolicyRules };
    result: { rules: PolicyRules };
  };
  "verification.run": {
    params: { worktreeId: string; threadId?: string; turn?: number; attempt?: number };
    result: { report: VerificationReport };
  };
  "needsYou.list": {
    params: undefined;
    result: { items: NeedsYouItem[] };
  };
  "orchestrator.listTasks": {
    params: { roleId?: string } | undefined;
    result: { tasks: OrchestratorTask[] };
  };
  "orchestrator.upsertTask": {
    params: { task: OrchestratorTask };
    result: { task: OrchestratorTask };
  };
  "racing.start": {
    params: {
      repoId: string;
      baseBranch: string;
      prompt: string;
      candidates: Array<{ provider: string; model?: string; profileId?: string }>;
    };
    result: { session: RacingSession };
  };
  "racing.get": {
    params: { id?: string } | undefined;
    result: { session?: RacingSession; sessions?: RacingSession[] };
  };
  "racing.judge": {
    params: { sessionId: string };
    result: { session: RacingSession };
  };
  "racing.adopt": {
    params: { sessionId: string; winnerThreadId: string; cleanupLosers?: boolean };
    result: { session: RacingSession };
  };
  "dag.tree": {
    params: { repoId?: string } | undefined;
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
    params: { repoId: string; id: string };
    result: { deleted: boolean };
  };
  "automation.listTriggers": {
    params: { repoId?: string } | undefined;
    result: { triggers: AutomationTrigger[] };
  };
  "automation.upsertTrigger": {
    params: { trigger: AutomationTrigger };
    result: { trigger: AutomationTrigger };
  };
  "automation.deleteTrigger": {
    params: { id: string };
    result: { deleted: boolean };
  };
  "connectors.listIssues": {
    params: { provider: "github" | "gitlab" | "linear"; repoId?: string; limit?: number };
    result: { issues: ExternalIssue[] };
  };
  "connectors.createPr": {
    params: { provider: "github" | "gitlab"; worktreeId: string; title: string; body: string; base?: string; draft?: boolean };
    result: { url: string };
  };
  "connectors.pullPrComments": {
    params: { worktreeId: string; prNumber: string };
    result: { comments: Array<{ path?: string; line?: number; author: string; body: string }> };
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
    params: { id: string };
    result: { deleted: boolean };
  };
  "bot.run": {
    params: { id: string; prompt?: string };
    result: { bot: BotConfig; thread: Thread };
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
    params: Partial<GlobalMemoryEntry> & { title: string; content: string };
    result: { memory: GlobalMemoryEntry };
  };
  "rover.memory.delete": {
    params: { id: string };
    result: { deleted: boolean };
  };
  "rover.thread": {
    params: { provider?: AgentProvider; model?: string; profileId?: string } | undefined;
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
    params: { repoId: string; worktreeId: string; bundle: PeerThreadHandoffBundle };
    result: PeerHandoffImportResult;
  };
  "thread.handoffStatus": {
    params: { threadId: string };
    result: ThreadHandoffStatus;
  };
  "thread.handoffAbort": {
    params: { threadId: string; markTransferred?: boolean };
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
    params: { targetKey: string };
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
  "workflow.upsert": {
    params: {
      id?: string;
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
    params: { id: string };
    result: { deleted: boolean };
  };
  "workflow.start": {
    params: { workflowId: string; worktreeId?: string; context?: Record<string, unknown> };
    result: DurableWorkflowRunView;
  };
  "workflow.runs": {
    params: { workflowId?: string; limit?: number } | undefined;
    result: { runs: DurableWorkflowRunView[] };
  };
  "workflow.signal": {
    params: { runId: string; approved: boolean; response?: string };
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
      userApproved?: boolean;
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
    params: SpeechDictationConfig;
    result: SpeechDictationConfig;
  };
  "speech.transcribe": {
    params: { audioBase64: string; mimeType?: string; profileId?: string };
    result: { rawText: string; cleanedText: string; backend: string };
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
    params: { threadId: string; tool: string; args?: Record<string, unknown> };
    result: { output?: unknown; result?: unknown; ok?: boolean };
  };
  "git.branches": {
    params: { repoId: string };
    result: { branches: string[] };
  };
  "git.stageHunk": {
    params: { worktreeId: string; path: string; hunkIndex: number };
    result: { ok: boolean };
  };
  "git.unstageHunk": {
    params: { worktreeId: string; path: string; hunkIndex: number };
    result: { ok: boolean };
  };
  "git.discardHunk": {
    params: { worktreeId: string; path: string; hunkIndex: number };
    result: { ok: boolean };
  };
  "checkpoint.create": {
    params: { threadId: string; worktreeId: string; summary?: string; turn?: number };
    result: { checkpoint: Checkpoint };
  };
  "ssh.openPty": {
    params: { targetId: string; worktreeId?: string; cols?: number; rows?: number };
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
    result: { devices: Array<{ id: string; name: string; digest?: string; fingerprint?: string; access: string }> };
  };
  "pair.update": {
    params: { id: string; name?: string; digest?: string; fingerprint?: string; access?: "view" | "control" };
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
    result: DagTree;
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
    params: { repoId?: string; status?: string } | undefined;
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
    params: { dailyBudgetUsd?: number | null; pauseOnBudgetExceeded?: boolean; compactionThresholdRatio?: number };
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
  "pty.controlChanged": { sessionId: string; controlling: boolean };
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
    permission: PermissionRequest;
  };
  "question.requested": {
    question: QuestionRequest;
  };
  "question.resolved": {
    question: QuestionRequest;
  };
  "node.alert": {
    alert: NodeAlert;
  };
  "node.telemetry": {
    telemetry: NodeTelemetry;
  };
  "fs.changed": {
    worktreeId: string;
    paths: string[];
    timestamp: string;
  };
  "context.compacted": ContextCompactionRecord;
  "context.rebuilt": { threadId: string; reason: string };
  "usage.updated": UsageEntry;
  "needsYou.updated": { items: NeedsYouItem[] };
  "verification.updated": VerificationReport;
  "racing.updated": RacingSession;
  "port.discovered": { ports: DiscoveredPort[] };
  "automation.frame": {
    kind?: "browser" | "computer";
    format?: "jpeg" | "png";
    image: string;
    width?: number;
    height?: number;
    timestamp?: number;
  };
  "providers.updated": {
    reason: string;
    catalogOnly?: boolean;
    instanceId?: string;
    timestamp?: string;
  };
  "rateLimit.updated": RateLimitGuardStatus;
  "workflow.updated": DurableWorkflowRunView;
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
  FsReadFile: "fs.readFile",
  FsCreateFile:"fs.createFile",
  FsWriteFile: "fs.writeFile",
  CheckpointList: "checkpoint.list",
  CheckpointDiff: "checkpoint.diff",
  CheckpointRollback: "checkpoint.rollback",
  PtyCreate: "pty.create",
  PtyList: "pty.list",
  PtyAttach: "pty.attach",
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
  ThreadRename: "thread.rename",
  ThreadCreate: "thread.create",
  ThreadList: "thread.list",
  ThreadGet: "thread.get",
  ThreadEvents: "thread.events",
  ThreadPrompt: "thread.prompt",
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
  UsageSetBudget: "usage.setBudget",
  PolicyGetRules: "policy.getRules",
  PolicySetRules: "policy.setRules",
  VerificationRun: "verification.run",
  NeedsYouList: "needsYou.list",
  OrchestratorListTasks: "orchestrator.listTasks",
  OrchestratorUpsertTask: "orchestrator.upsertTask",
  RacingStart: "racing.start",
  RacingGet: "racing.get",
  RacingJudge: "racing.judge",
  RacingAdopt: "racing.adopt",
  DagTree: "dag.tree",
  MemoryList: "memory.list",
  MemoryUpsert: "memory.upsert",
  MemoryDelete: "memory.delete",
  AutomationListTriggers: "automation.listTriggers",
  AutomationUpsertTrigger: "automation.upsertTrigger",
  AutomationDeleteTrigger: "automation.deleteTrigger",
  ConnectorsListIssues: "connectors.listIssues",
  ConnectorsCreatePr: "connectors.createPr",
  ConnectorsPullPrComments: "connectors.pullPrComments",
  PortDiscover: "port.discover",
  WolWake: "wol.wake",
  BotList: "bot.list",
  BotUpsert: "bot.upsert",
  BotDelete: "bot.delete",
  BotRun: "bot.run",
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
  WorkflowUpsert: "workflow.upsert",
  WorkflowDelete: "workflow.delete",
  WorkflowStart: "workflow.start",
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
  FsChanged: "fs.changed",
  ContextCompacted: "context.compacted",
  ContextRebuilt: "context.rebuilt",
  UsageUpdated: "usage.updated",
  NeedsYouUpdated: "needsYou.updated",
  VerificationUpdated: "verification.updated",
  RacingUpdated: "racing.updated",
  PortDiscovered: "port.discovered",
  AutomationFrame: "automation.frame",
  ProvidersUpdated: "providers.updated",
  RateLimitUpdated: "rateLimit.updated",
  WorkflowUpdated: "workflow.updated",
} as const satisfies Record<string, PushEventName>;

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

export interface RateLimitGuardStatus {
  config: RateLimitGuardConfig;
  cooldowns: ActiveCooldownView[];
  passiveOnly: boolean;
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

export interface WorkflowStepSpec {
  id: string;
  kind: "worktree_create" | "agent_prompt" | "shell_verify" | "human_signal" | "git_commit";
  title: string;
  prompt?: string;
  command?: string;
  branch?: string;
  signalName?: string;
  signalTimeoutHours?: number;
  commitMessage?: string;
  provider?: string;
  model?: string;
}

export interface DurableWorkflowView {
  id: string;
  name: string;
  description: string;
  repoId: string;
  baseBranch: string;
  steps: WorkflowStepSpec[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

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
}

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
  mode: "hybrid" | "web_speech" | "whisper_api";
  whisperProfileId: string;
  whisperModel: string;
  language: string;
  fillerCleanup: boolean;
  customWords: Record<string, string>;
}
