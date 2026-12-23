//! Protocol version, JSON-RPC 2.0 error codes, RPC method names, and push event names.

pub const JSONRPC_VERSION: &str = "2.0";
pub const PROTOCOL_VERSION: &str = "1.0.0";
pub const DEFAULT_DAEMON_PORT: u16 = 7420;
pub const DEFAULT_PTY_BUFFER_BYTES: usize = 8 * 1024 * 1024; // 8 MiB

// Standard JSON-RPC 2.0 and PrismRover application error codes.
pub const ERR_CODE_PARSE_ERROR: i32 = -32700;
pub const ERR_CODE_INVALID_REQUEST: i32 = -32600;
pub const ERR_CODE_METHOD_NOT_FOUND: i32 = -32601;
pub const ERR_CODE_INVALID_PARAMS: i32 = -32602;
pub const ERR_CODE_INTERNAL_ERROR: i32 = -32603;
pub const ERR_CODE_UNAUTHORIZED: i32 = -32001;
pub const ERR_CODE_NOT_FOUND: i32 = -32004;
pub const ERR_CODE_CONFLICT: i32 = -32009;
pub const ERR_CODE_NOT_IMPLEMENTED: i32 = -32010;
pub const ERR_CODE_PERMISSION_DENIED: i32 = -32013;
pub const ERR_CODE_PTY_ERROR: i32 = -32020;
pub const ERR_CODE_SSH_ERROR: i32 = -32030;
pub const ERR_CODE_BOOTSTRAP_FAILED: i32 = -32031;
pub const ERR_CODE_GIT_ERROR: i32 = -32040;
pub const ERR_CODE_AGENT_ERROR: i32 = -32050;
pub const ERR_CODE_FILESYSTEM_ERROR: i32 = -32060;

// Client -> Server RPC methods (v1 parity)
pub const METHOD_SYNC_HELLO: &str = "sync.hello";
pub const METHOD_SYNC_REPLAY: &str = "sync.replay";
pub const METHOD_NODE_INFO: &str = "node.info";
pub const METHOD_NODE_TELEMETRY: &str = "node.telemetry";

pub const METHOD_SSH_LIST_TARGETS: &str = "ssh.listTargets";
pub const METHOD_SSH_UPSERT_TARGET: &str = "ssh.upsertTarget";
pub const METHOD_SSH_DELETE_TARGET: &str = "ssh.deleteTarget";
pub const METHOD_SSH_CONNECT: &str = "ssh.connect";
pub const METHOD_SSH_BOOTSTRAP: &str = "ssh.bootstrap";
pub const METHOD_SSH_MANAGE_REMOTE: &str = "ssh.manageRemote";
pub const METHOD_SSH_OPEN_PTY: &str = "ssh.openPty";
pub const METHOD_SSH_REMOTE_SERVICE: &str = "ssh.remoteService";

pub const METHOD_PORT_FORWARD: &str = "port.forward";
pub const METHOD_PORT_LIST: &str = "port.list";
pub const METHOD_PORT_REMOVE: &str = "port.remove";
pub const METHOD_PORT_UNFORWARD: &str = "port.unforward";
pub const METHOD_PORT_DISCOVER: &str = "port.discover";

pub const METHOD_COORD_AUTH_CITADEL: &str = "coord.auth.citadel";
pub const METHOD_COORD_DEVICE_REGISTER: &str = "coord.device.register";
pub const METHOD_COORD_DEVICE_LIST: &str = "coord.device.list";
pub const METHOD_COORD_DEVICE_REVOKE: &str = "coord.device.revoke";
pub const METHOD_COORD_TOKEN_CREATE: &str = "coord.token.create";
pub const METHOD_COORD_SIGNAL_OFFER: &str = "coord.signal.offer";
pub const METHOD_COORD_SIGNAL_ANSWER: &str = "coord.signal.answer";
pub const METHOD_COORD_SIGNAL_ICE: &str = "coord.signal.ice";
pub const METHOD_COORD_NOTIFY_BLIND: &str = "coord.notify.blind";

pub const METHOD_REPO_LIST: &str = "repo.list";
pub const METHOD_REPO_ADD: &str = "repo.add";
pub const METHOD_REPO_REMOVE: &str = "repo.remove";
pub const METHOD_REPO_TRUST_SETUP: &str = "repo.trustSetup";
pub const METHOD_WORKTREE_CREATE: &str = "worktree.create";
pub const METHOD_WORKTREE_LIST: &str = "worktree.list";
pub const METHOD_WORKTREE_REMOVE: &str = "worktree.remove";
pub const METHOD_WORKTREE_LINK_FOLDER: &str = "worktree.linkFolder";

pub const METHOD_GIT_STATUS: &str = "git.status";
pub const METHOD_GIT_DIFF: &str = "git.diff";
pub const METHOD_GIT_BRANCHES: &str = "git.branches";
pub const METHOD_GIT_STAGE: &str = "git.stage";
pub const METHOD_GIT_UNSTAGE: &str = "git.unstage";
pub const METHOD_GIT_STAGE_HUNK: &str = "git.stageHunk";
pub const METHOD_GIT_UNSTAGE_HUNK: &str = "git.unstageHunk";
pub const METHOD_GIT_DISCARD_HUNK: &str = "git.discardHunk";
pub const METHOD_GIT_DISCARD: &str = "git.discard";
pub const METHOD_GIT_COMMIT: &str = "git.commit";
pub const METHOD_GIT_OPERATION: &str = "git.operation";
pub const METHOD_GIT_DRAFT_COMMIT: &str = "git.draftCommit";
pub const METHOD_GIT_PUSH: &str = "git.push";

pub const METHOD_FS_LIST_TREE: &str = "fs.listTree";
pub const METHOD_FS_SEARCH_FILES: &str = "fs.searchFiles";
pub const METHOD_FS_READ_FILE: &str = "fs.readFile";
pub const METHOD_FS_CREATE_FILE: &str = "fs.createFile";
pub const METHOD_FS_WRITE_FILE: &str = "fs.writeFile";

pub const METHOD_CHECKPOINT_LIST: &str = "checkpoint.list";
pub const METHOD_CHECKPOINT_DIFF: &str = "checkpoint.diff";
pub const METHOD_CHECKPOINT_PREVIEW: &str = "checkpoint.preview";
pub const METHOD_CHECKPOINT_CREATE: &str = "checkpoint.create";
pub const METHOD_CHECKPOINT_ROLLBACK: &str = "checkpoint.rollback";

pub const METHOD_PTY_CREATE: &str = "pty.create";
pub const METHOD_PTY_LIST: &str = "pty.list";
pub const METHOD_PTY_ATTACH: &str = "pty.attach";
pub const METHOD_PTY_DETACH: &str = "pty.detach";
pub const METHOD_PTY_INPUT: &str = "pty.input";
pub const METHOD_PTY_RESIZE: &str = "pty.resize";
pub const METHOD_PTY_KILL: &str = "pty.kill";
pub const METHOD_PTY_TAKE_CONTROL: &str = "pty.takeControl";

pub const METHOD_PROVIDER_LIST_PROFILES: &str = "provider.listProfiles";
pub const METHOD_PROVIDER_UPSERT_PROFILE: &str = "provider.upsertProfile";
pub const METHOD_PROVIDER_DELETE_PROFILE: &str = "provider.deleteProfile";
pub const METHOD_PROVIDER_TEST_PROFILE: &str = "provider.testProfile";
pub const METHOD_PROVIDER_PROBE_MODELS: &str = "provider.probeProfileModels";
pub const METHOD_PROVIDER_LIST_INSTANCES: &str = "provider.listInstances";
pub const METHOD_PROVIDER_UPSERT_INSTANCE: &str = "provider.upsertInstance";
pub const METHOD_PROVIDER_DELETE_INSTANCE: &str = "provider.deleteInstance";

pub const METHOD_THREAD_CREATE: &str = "thread.create";
pub const METHOD_THREAD_FORK: &str = "thread.fork";
pub const METHOD_THREAD_PROMOTE: &str = "thread.promote";
pub const METHOD_THREAD_RENAME: &str = "thread.rename";
pub const METHOD_THREAD_LIST: &str = "thread.list";
pub const METHOD_THREAD_GET: &str = "thread.get";
pub const METHOD_THREAD_EVENTS: &str = "thread.events";
pub const METHOD_THREAD_PROMPT: &str = "thread.prompt";
pub const METHOD_THREAD_CANCEL: &str = "thread.cancel";
pub const METHOD_THREAD_HANDOFF_TERMINAL: &str = "thread.handoffToTerminal";
pub const METHOD_THREAD_SET_POLICY: &str = "thread.setPolicy";
pub const METHOD_THREAD_RESTART: &str = "thread.restart";
pub const METHOD_THREAD_HANDOFF: &str = "thread.handoff";
pub const METHOD_THREAD_IMPORT: &str = "thread.import";

pub const METHOD_AGENT_LIST_MODELS: &str = "agent.listModels";
pub const METHOD_AGENT_LIST_PROVIDERS: &str = "agent.listProviders";
pub const METHOD_AGENT_SAVE_PROVIDER: &str = "agent.saveProvider";
pub const METHOD_AGENT_DELETE_PROVIDER: &str = "agent.deleteProvider";
pub const METHOD_AGENT_SET_CLI_OVERRIDE: &str = "agent.setCliOverride";
pub const METHOD_AGENT_LIST_COMMANDS: &str = "agent.listCommands";
pub const METHOD_AGENT_PROBE_DOCTOR: &str = "agent.probeDoctor";
pub const METHOD_SESSION_LIST_EXTERNAL: &str = "session.listExternal";
pub const METHOD_SESSION_ADOPT_EXTERNAL: &str = "session.adoptExternal";

pub const METHOD_QUESTION_ASK: &str = "question.ask";
pub const METHOD_QUESTION_LIST: &str = "question.list";
pub const METHOD_QUESTION_ANSWER: &str = "question.answer";
pub const METHOD_REFERENCE_PREVIEW: &str = "reference.preview";
pub const METHOD_REVIEW_SEND_INLINE_COMMENTS: &str = "review.sendInlineComments";
pub const METHOD_REVIEW_EXPORT_AUDIT: &str = "review.exportAuditBundle";
pub const METHOD_PERMISSION_REQUEST: &str = "permission.request";
pub const METHOD_PERMISSION_LIST: &str = "permission.list";
pub const METHOD_PERMISSION_RESOLVE: &str = "permission.resolve";

// Platform, Lifecycle, Desk, Access & Automation RPC methods
pub const METHOD_ENGINE_STATUS: &str = "engine.status";
pub const METHOD_ENGINE_QUIT: &str = "engine.quit";
pub const METHOD_ENGINE_SET_REMOTE: &str = "engine.setRemote";
pub const METHOD_ENGINE_COORDINATE: &str = "engine.coordinate";
pub const METHOD_CORE_REGISTER: &str = "core.register";
pub const METHOD_CORE_REPLY: &str = "core.reply";
pub const METHOD_CORE_EVENT: &str = "core.event";
pub const METHOD_APPEARANCE_GET: &str = "appearance.get";
pub const METHOD_APPEARANCE_SAVE: &str = "appearance.save";
pub const METHOD_APPEARANCE_CONFIGURE: &str = "appearance.configure";
pub const METHOD_AUTOMATION_RUN: &str = "automation.run";
pub const METHOD_AUTOMATION_AGENT_TOOL: &str = "automation.agentTool";
pub const METHOD_AUTOMATION_LIST_TRIGGERS: &str = "automation.listTriggers";
pub const METHOD_AUTOMATION_UPSERT_TRIGGER: &str = "automation.upsertTrigger";
pub const METHOD_AUTOMATION_DELETE_TRIGGER: &str = "automation.deleteTrigger";
pub const METHOD_DEVICE_ACCESS: &str = "device.access";
pub const METHOD_DEVICE_LIST: &str = "device.list";
pub const METHOD_DEVICE_INVITE: &str = "device.invite";
pub const METHOD_DEVICE_SET_ACCESS: &str = "device.setAccess";
pub const METHOD_PAIR_LIST: &str = "pair.list";
pub const METHOD_PAIR_UPDATE: &str = "pair.update";
pub const METHOD_EXTENSION_ACCESS: &str = "extension.access";
pub const METHOD_EXTENSION_CALL: &str = "extension.call";
pub const METHOD_DESK_EDIT: &str = "desk.edit";

// Rust v2 & Orca-Fusion RPC methods
pub const METHOD_CONTEXT_COMPACT: &str = "context.compact";
pub const METHOD_CONTEXT_STATUS: &str = "context.status";
pub const METHOD_USAGE_SUMMARY: &str = "usage.summary";
pub const METHOD_USAGE_SET_BUDGET: &str = "usage.setBudget";
pub const METHOD_TELEMETRY_USAGE: &str = "telemetry.usage";
pub const METHOD_TELEMETRY_UPDATE_BUDGET: &str = "telemetry.updateBudget";
pub const METHOD_POLICY_RULES_GET: &str = "policy.getRules";
pub const METHOD_POLICY_RULES_SET: &str = "policy.setRules";
pub const METHOD_VERIFICATION_LIST: &str = "verification.list";
pub const METHOD_VERIFICATION_RUN: &str = "verification.run";
pub const METHOD_NEEDS_YOU_LIST: &str = "needsYou.list";
pub const METHOD_ORCHESTRATOR_LIST_TASKS: &str = "orchestrator.listTasks";
pub const METHOD_ORCHESTRATOR_UPSERT_TASK: &str = "orchestrator.upsertTask";
pub const METHOD_TASK_LIST: &str = "task.list";
pub const METHOD_TASK_UPSERT: &str = "task.upsert";
pub const METHOD_RACING_LIST: &str = "racing.list";
pub const METHOD_RACING_START: &str = "racing.start";
pub const METHOD_RACING_GET: &str = "racing.get";
pub const METHOD_RACING_JUDGE: &str = "racing.judge";
pub const METHOD_RACING_ADOPT: &str = "racing.adopt";
pub const METHOD_DAG_GET: &str = "dag.get";
pub const METHOD_DAG_TREE: &str = "dag.tree";
pub const METHOD_MEMORY_LIST: &str = "memory.list";
pub const METHOD_MEMORY_UPSERT: &str = "memory.upsert";
pub const METHOD_MEMORY_DELETE: &str = "memory.delete";
pub const METHOD_CONNECTORS_LIST_ISSUES: &str = "connectors.listIssues";
pub const METHOD_CONNECTORS_CREATE_PR: &str = "connectors.createPr";
pub const METHOD_CONNECTORS_PULL_PR_COMMENTS: &str = "connectors.pullPrComments";
pub const METHOD_WOL_WAKE: &str = "wol.wake";
pub const METHOD_BOT_LIST: &str = "bot.list";
pub const METHOD_BOT_UPSERT: &str = "bot.upsert";
pub const METHOD_BOT_DELETE: &str = "bot.delete";
pub const METHOD_BOT_RUN: &str = "bot.run";
pub const METHOD_ROVER_OVERVIEW: &str = "rover.overview";
pub const METHOD_ROVER_CONTEXT_HUB: &str = "rover.contextHub";
pub const METHOD_ROVER_MEMORY_UPSERT: &str = "rover.memory.upsert";
pub const METHOD_ROVER_MEMORY_DELETE: &str = "rover.memory.delete";
pub const METHOD_ROVER_THREAD: &str = "rover.thread";
pub const METHOD_ROVER_META_TOOL: &str = "rover.metaTool";

// Ecosystem Absorption v2 RPC methods (MCP Pool, Worktree Space/Cleanup, Vault FTS5,
// Peer Handoff, Review Tour, Passive Rate-Limit Guard, Diagnostics/Watchdog,
// Durable Workflows, Interactive MCP Apps, Hybrid Speech Dictation)
pub const METHOD_MCP_POOL_STATUS: &str = "mcp.poolStatus";
pub const METHOD_MCP_POOL_RESTART: &str = "mcp.poolRestart";
pub const METHOD_MCP_POOL_EVICT: &str = "mcp.poolEvict";
pub const METHOD_WORKTREE_SPACE_ANALYSIS: &str = "worktree.spaceAnalysis";
pub const METHOD_WORKTREE_CLEANUP_EXECUTE: &str = "worktree.cleanupExecute";
pub const METHOD_VAULT_SEARCH: &str = "vault.search";
pub const METHOD_VAULT_REINDEX: &str = "vault.reindex";
pub const METHOD_VAULT_STATS: &str = "vault.stats";
pub const METHOD_THREAD_HANDOFF_EXPORT: &str = "thread.handoffExport";
pub const METHOD_THREAD_HANDOFF_IMPORT: &str = "thread.handoffImport";
pub const METHOD_THREAD_HANDOFF_STATUS: &str = "thread.handoffStatus";
pub const METHOD_THREAD_HANDOFF_ABORT: &str = "thread.handoffAbort";
pub const METHOD_REVIEW_BUILD_TOUR: &str = "review.buildTour";
pub const METHOD_REVIEW_MARK_STOP_READ: &str = "review.markStopRead";
pub const METHOD_REVIEW_ASK_STOP: &str = "review.askStop";
pub const METHOD_RATE_LIMIT_STATUS: &str = "rateLimit.status";
pub const METHOD_RATE_LIMIT_SET_CONFIG: &str = "rateLimit.setConfig";
pub const METHOD_RATE_LIMIT_CLEAR_COOLDOWN: &str = "rateLimit.clearCooldown";
pub const METHOD_DIAGNOSTICS_TELEMETRY: &str = "diagnostics.telemetry";
pub const METHOD_DIAGNOSTICS_BREADCRUMBS: &str = "diagnostics.breadcrumbs";
pub const METHOD_DIAGNOSTICS_DISMISS_PRESSURE: &str = "diagnostics.dismissPressure";
pub const METHOD_WORKFLOW_LIST: &str = "workflow.list";
pub const METHOD_WORKFLOW_UPSERT: &str = "workflow.upsert";
pub const METHOD_WORKFLOW_DELETE: &str = "workflow.delete";
pub const METHOD_WORKFLOW_START: &str = "workflow.start";
pub const METHOD_WORKFLOW_RUNS: &str = "workflow.runs";
pub const METHOD_WORKFLOW_SIGNAL: &str = "workflow.signal";
pub const METHOD_WORKFLOW_CANCEL: &str = "workflow.cancel";
pub const METHOD_MCP_APP_READ_RESOURCE: &str = "mcpApp.readResource";
pub const METHOD_MCP_APP_CALL_TOOL: &str = "mcpApp.callTool";
pub const METHOD_MCP_APP_UPDATE_MODEL_CONTEXT: &str = "mcpApp.updateModelContext";
pub const METHOD_MCP_APP_LIST_CONTEXT: &str = "mcpApp.listContext";
pub const METHOD_SPEECH_TRANSCRIBE: &str = "speech.transcribe";
pub const METHOD_SPEECH_GET_CONFIG: &str = "speech.getConfig";
pub const METHOD_SPEECH_SET_CONFIG: &str = "speech.setConfig";

// Server -> Client Push notifications
pub const EVENT_FOLDERS_CHANGED: &str = "folders.changed";
pub const EVENT_AGENT_COMMANDS_CHANGED: &str = "agent.commandsChanged";
pub const EVENT_AGENT_PROVIDERS_CHANGED: &str = "agent.providersChanged";
pub const EVENT_DEVICE_ACCESS_CHANGED: &str = "device.accessChanged";
pub const EVENT_PTY_CONTROL_CHANGED: &str = "pty.controlChanged";
pub const EVENT_PTY_CHANGED: &str = "pty.changed";
pub const EVENT_PTY_OUTPUT: &str = "pty.output";
pub const EVENT_PTY_EXIT: &str = "pty.exit";
pub const EVENT_THREAD_EVENT: &str = "thread.event";
pub const EVENT_THREAD_STALLED: &str = "thread.stalled";
pub const EVENT_PERMISSION_REQUESTED: &str = "permission.requested";
pub const EVENT_PERMISSION_RESOLVED: &str = "permission.resolved";
pub const EVENT_QUESTION_REQUESTED: &str = "question.requested";
pub const EVENT_QUESTION_RESOLVED: &str = "question.resolved";
pub const EVENT_NODE_ALERT: &str = "node.alert";
pub const EVENT_NODE_TELEMETRY: &str = "node.telemetry";
pub const EVENT_FS_CHANGED: &str = "fs.changed";
pub const EVENT_DESK_CHANGED: &str = "desk.changed";
pub const EVENT_CONTEXT_COMPACTED: &str = "context.compacted";
pub const EVENT_CONTEXT_REBUILT: &str = "context.rebuilt";
pub const EVENT_USAGE_UPDATED: &str = "usage.updated";
pub const EVENT_NEEDS_YOU_UPDATED: &str = "needsYou.updated";
pub const EVENT_VERIFICATION_UPDATED: &str = "verification.updated";
pub const EVENT_RACING_UPDATED: &str = "racing.updated";
pub const EVENT_PORTS_DISCOVERED: &str = "port.discovered";
pub const EVENT_PROVIDERS_UPDATED: &str = "providers.updated";
pub const EVENT_AUTOMATION_FRAME: &str = "automation.frame";
pub const EVENT_RATE_LIMIT_UPDATED: &str = "rateLimit.updated";
pub const EVENT_WORKFLOW_UPDATED: &str = "workflow.updated";
