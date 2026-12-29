//! Core v1/v1.4 JSON-RPC 2.0 wire types matching `packages/protocol/schema.ts`.

use crate::methods::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use thiserror::Error;

fn is_false(b: &bool) -> bool {
    !*b
}

fn is_zero_i32(v: &i32) -> bool {
    *v == 0
}

fn is_zero_i64(v: &i64) -> bool {
    *v == 0
}

fn is_zero_u64(v: &u64) -> bool {
    *v == 0
}

// ============================================================================
// JSON-RPC 2.0 Envelope
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, Error)]
#[error("rpc error ({code}): {message}")]
pub struct RpcError {
    pub code: i32,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl RpcError {
    pub fn new(code: i32, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            data: None,
        }
    }

    pub fn with_data(code: i32, message: impl Into<String>, data: Value) -> Self {
        Self {
            code,
            message: message.into(),
            data: Some(data),
        }
    }

    pub fn invalid_params(msg: impl Into<String>) -> Self {
        Self::new(ERR_CODE_INVALID_PARAMS, msg)
    }

    pub fn not_found(msg: impl Into<String>) -> Self {
        Self::new(ERR_CODE_NOT_FOUND, msg)
    }

    pub fn conflict(msg: impl Into<String>) -> Self {
        Self::new(ERR_CODE_CONFLICT, msg)
    }

    pub fn permission_denied(msg: impl Into<String>) -> Self {
        Self::new(ERR_CODE_PERMISSION_DENIED, msg)
    }

    pub fn internal(msg: impl Into<String>) -> Self {
        Self::new(ERR_CODE_INTERNAL_ERROR, msg)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Request {
    pub jsonrpc: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<Value>,
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Response {
    pub jsonrpc: String,
    pub id: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

impl Response {
    pub fn ok(id: Value, result: Value) -> Self {
        Self {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: Value, error: RpcError) -> Self {
        Self {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id,
            result: None,
            error: Some(error),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Notification {
    pub jsonrpc: String,
    pub method: String,
    pub params: Value,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub event_id: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub timestamp: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StoredEvent {
    pub event_id: i64,
    pub stream: String,
    pub method: String,
    pub payload: Value,
    pub created_at: String,
}

// ============================================================================
// Node & Telemetry
// ============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NodeCapabilities {
    pub tsnet: bool,
    pub ssh: bool,
    pub pty: bool,
    pub git_worktree: bool,
    pub acp: bool,
    pub p2p: bool,
    pub api_profiles: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NodeInfo {
    pub id: String,
    pub name: String,
    pub hostname: String,
    pub os: String,
    pub arch: String,
    pub version: String,
    pub commit: String,
    pub protocol_version: String,
    pub mode: String,
    pub listen_addr: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub tsnet_url: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub dtls_fingerprint: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub advertised_endpoints: Vec<String>,
    pub started_at: String,
    pub uptime_sec: i64,
    pub capabilities: NodeCapabilities,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NodeTelemetry {
    pub node_id: String,
    pub cpu_percent: f64,
    pub memory_used_bytes: u64,
    pub memory_total_bytes: u64,
    pub goroutines: i32,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub rtt_ms: i64,
    pub active_ptys: i32,
    pub active_threads: i32,
    pub blocked_threads: i32,
    pub pending_permissions: i32,
    pub worktree_count: i32,
    pub collected_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NodeAlert {
    pub id: String,
    pub node_id: String,
    pub severity: String,
    pub title: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub thread_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub permission_id: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncHelloParams {
    pub client_name: String,
    pub client_version: String,
    #[serde(default)]
    pub last_event_id: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncHelloResult {
    pub node: NodeInfo,
    pub latest_event_id: i64,
    pub missed_events: Vec<StoredEvent>,
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scanned_through: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_epoch: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oldest_event_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_required: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReplayParams {
    pub last_event_id: i64,
    #[serde(default)]
    pub limit: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReplayResult {
    pub events: Vec<StoredEvent>,
    pub latest_event_id: i64,
    pub has_more: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scanned_through: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_epoch: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oldest_event_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_required: Option<bool>,
}

// ============================================================================
// SSH & Port Forward
// ============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct SshTargetConfig {
    pub id: String,
    pub name: String,
    pub host: String,
    pub hostname: String,
    pub user: String,
    pub port: i32,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub identity_file: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub proxy_jump: String,
    #[serde(default)]
    pub control_master: bool,
    #[serde(default)]
    pub auto_bootstrap: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub remote_bin_path: String,
    pub source: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub rtt_ms: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub remote_os: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub remote_arch: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub remote_version: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub last_error: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PortForward {
    pub id: String,
    pub target_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub worktree_id: String,
    pub remote_host: String,
    pub remote_port: i32,
    pub local_port: i32,
    pub proxy_url: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub label: String,
    #[serde(default)]
    pub auto_detected: bool,
    /// The owner opted into raw access for paired control devices.
    #[serde(default)]
    pub share_with_devices: bool,
    pub status: String,
    pub created_at: String,
}

// ============================================================================
// Repository, Worktree, Project Config & Checkpoints
// ============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpServerConfig {
    #[serde(default)]
    pub command: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub env: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeProjectConfig {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shared_directories: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub setup_commands: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub env_passthrough: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ports: Vec<i32>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub default_agent: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub base_dir: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentProjectConfig {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub default_provider: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub default_policy: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VerificationCheckConfig {
    pub name: String,
    pub command: String,
    #[serde(default, skip_serializing_if = "is_zero_i32")]
    pub timeout_sec: i32,
    #[serde(default, skip_serializing_if = "is_false")]
    pub required: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VerificationProjectConfig {
    #[serde(default, skip_serializing_if = "is_false")]
    pub run_after_turn: bool,
    #[serde(default, skip_serializing_if = "is_zero_i32")]
    pub max_auto_fix_rounds: i32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub checks: Vec<VerificationCheckConfig>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PolicyRuleSet {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allow_commands: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deny_commands: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub protected_paths: Vec<String>,
    #[serde(default = "default_true")]
    pub secret_scan: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProverProjectConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<WorktreeProjectConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<AgentProjectConfig>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub mcp_servers: HashMap<String, McpServerConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verification: Option<VerificationProjectConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy: Option<PolicyRuleSet>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Repository {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub kind: String,
    pub id: String,
    pub name: String,
    pub path: String,
    pub default_branch: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub remote_url: String,
    pub added_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config: Option<ProverProjectConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SharedDirectoryLink {
    pub relative_path: String,
    pub source_path: String,
    pub link_path: String,
    pub kind: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Worktree {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub capabilities: Vec<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub kind: String,
    pub id: String,
    pub repo_id: String,
    pub name: String,
    pub branch: String,
    pub base_branch: String,
    pub path: String,
    pub target_id: String,
    pub is_main: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shared_links: Vec<SharedDirectoryLink>,
    pub status: String,
    pub ahead: i32,
    pub behind: i32,
    pub additions: i32,
    pub deletions: i32,
    pub created_at: String,
}

impl Worktree {
    pub fn git_enabled(&self) -> bool {
        self.kind.is_empty() || self.kind == "git" || self.kind == "worktree"
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FolderLink {
    pub repo_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub thread_id: String,
    pub target_id: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Checkpoint {
    pub id: String,
    pub thread_id: String,
    pub worktree_id: String,
    pub turn: i32,
    #[serde(rename = "ref")]
    pub git_ref: String,
    pub commit_sha: String,
    pub summary: String,
    pub files_changed: i32,
    pub additions: i32,
    pub deletions: i32,
    pub created_at: String,
}

// ============================================================================
// PTY
// ============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PtySession {
    #[serde(default, skip_serializing_if = "is_false")]
    pub internal_mirror: bool,
    pub id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub worktree_id: String,
    pub target_id: String,
    pub title: String,
    pub shell: String,
    pub cwd: String,
    pub cols: i32,
    pub rows: i32,
    pub pid: i32,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub attached_clients: i32,
    pub buffer_bytes: i32,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub exited_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyOutputNotification {
    pub session_id: String,
    pub data_base64: String,
    pub seq: u64,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub dropped_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyExitNotification {
    pub session_id: String,
    pub exit_code: i32,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub signal: String,
    pub exited_at: String,
}

// ============================================================================
// Threads, Events, Permissions, Questions, API Profiles & Git Diff
// ============================================================================

/// Runtime role ids are <mode>:<parent>[:<display role>]. Match the
/// entire parent segment, even if the optional name itself contains colons.
pub fn delegation_role_for(role_id: &str, parent: &str) -> bool {
    !parent.is_empty()
        && role_id
            .strip_prefix("consult:")
            .or_else(|| role_id.strip_prefix("delegate:"))
            .is_some_and(|role| role.split(':').next() == Some(parent))
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Thread {
    #[serde(skip)]
    pub codex_thread_id: String,
    #[serde(skip)]
    pub claude_session_id: String,
    pub id: String,
    pub worktree_id: String,
    pub repo_id: String,
    pub target_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub parent_thread_id: String,
    pub title: String,
    pub provider: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub role_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub profile_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub instance_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub side_chat_parent_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub adopted_source: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub reasoning_effort: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub view_mode: String,
    pub policy: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub pty_session_id: String,
    pub turn_count: i32,
    pub additions: i32,
    pub deletions: i32,
    pub input_tokens: i64,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub cached_input_tokens: i64,
    pub output_tokens: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimated_cost_usd: Option<f64>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub lifecycle: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub title_locked: bool,
    // Organization is independent from the agent's runtime and lifecycle.
    #[serde(default)]
    pub marked_done: bool,
    #[serde(default)]
    pub done_revision: i64,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub state_version: i64,
    #[serde(default, skip_serializing_if = "is_zero_i32")]
    pub forked_turn: i32,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ThreadMark {
    pub thread_id: String,
    pub marked_done: bool,
    pub done_revision: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DecisionCommit {
    pub thread_id: String,
    pub worktree_id: String,
    pub turn: i32,
    pub state_version: i64,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ThreadEvent {
    pub id: String,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub event_id: i64,
    pub thread_id: String,
    pub turn: i32,
    pub kind: String,
    pub timestamp: String,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ThreadEventNotification {
    pub event: ThreadEvent,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRequest {
    #[serde(default, skip_serializing_if = "is_false")]
    pub single: bool,
    pub id: String,
    pub thread_id: String,
    pub worktree_id: String,
    pub node_id: String,
    pub action_kind: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub command: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub file_path: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub diff_preview: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub tool_name: String,
    pub source: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub decision: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub reason: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub risk_level: String,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub resolved_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QuestionOption {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub recommended: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QuestionItem {
    pub id: String,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub context: String,
    #[serde(default)]
    pub multi_select: bool,
    pub options: Vec<QuestionOption>,
    // The UI accepts custom answers for old requests that omit this field.
    // Explicit false must survive serialization for closed choice lists.
    #[serde(default)]
    pub allow_custom: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QuestionRequest {
    pub id: String,
    pub thread_id: String,
    pub worktree_id: String,
    pub node_id: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub title: String,
    pub step_index: i32,
    #[serde(default, skip_serializing_if = "is_zero_i32")]
    pub total_steps: i32,
    pub questions: Vec<QuestionItem>,
    pub status: String,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub answers: HashMap<String, Vec<String>>,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub answered_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ApiProfile {
    pub id: String,
    pub name: String,
    pub protocol: String,
    pub base_url: String,
    pub api_key_masked: String,
    pub has_api_key: bool,
    pub model: String,
    pub max_tokens: i32,
    pub context_window: i32,
    pub cli_passthrough: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_price_per_mtok: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_input_price_per_mtok: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_price_per_mtok: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_multiplier: Option<f64>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitFileStatus {
    pub path: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub old_path: String,
    /// The two porcelain conflict flags, only for unmerged entries.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub conflict: String,
    pub index_status: String,
    pub worktree_status: String,
    pub staged: bool,
    pub additions: i32,
    pub deletions: i32,
    #[serde(default, skip_serializing_if = "is_false")]
    pub binary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusResult {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub index_tree: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub detached: bool,
    pub worktree_id: String,
    pub branch: String,
    pub head_sha: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub upstream: String,
    pub ahead: i32,
    pub behind: i32,
    pub clean: bool,
    pub files: Vec<GitFileStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffLine {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "is_zero_i32")]
    pub old_line: i32,
    #[serde(default, skip_serializing_if = "is_zero_i32")]
    pub new_line: i32,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffHunk {
    pub header: String,
    pub old_start: i32,
    pub old_count: i32,
    pub new_start: i32,
    pub new_count: i32,
    pub lines: Vec<GitDiffLine>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImageDiffPayload {
    pub mime: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub old_base64: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub new_base64: String,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub old_bytes: u64,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub new_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitFileDiff {
    /// Omitted for an inline patch. A deferred entry may be read by path.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub preview: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub counts_unknown: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub review_revision: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub old_path: String,
    pub status: String,
    pub additions: i32,
    pub deletions: i32,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub language: String,
    pub hunks: Vec<GitDiffHunk>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub raw_patch: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_diff: Option<ImageDiffPayload>,
}

/// Identity of a reviewed Git index. Identical content on another branch
/// or on a newer parent requires a separate human decision.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommitReview {
    pub branch: String,
    pub head_sha: String,
    pub index_tree: String,
}

impl CommitReview {
    pub fn matches(&self, status: &GitStatusResult) -> bool {
        !status.detached && !status.branch.is_empty() && status.branch == self.branch
            && status.head_sha == self.head_sha && !status.index_tree.is_empty()
            && status.index_tree == self.index_tree && status.files.iter().any(|f| f.staged)
            && !status.files.iter().any(|f| !f.conflict.is_empty())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffResult {
    pub worktree_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub base_ref: String,
    pub staged: bool,
    pub files: Vec<GitFileDiff>,
    pub total_additions: i32,
    pub total_deletions: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ToolCatalogEntry {
    pub name: String,
    pub description: String,
    pub channels: Vec<String>,
    pub allowed_in_read_only: bool,
    pub requires_host_approval: bool,
    pub scope: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentCommandItem {
    pub name: String,
    pub provider: String,
    pub category: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub source_path: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub server_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryMessage {
    pub role: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InlineReference {
    pub workspace_id: String,
    pub key: String,
    pub value: Value,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContextAttachment {
    #[serde(default, skip_serializing_if = "is_false")]
    pub on_demand: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extension: Option<InlineReference>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub ref_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub mime: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub source_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub source_path: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub source_revision: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub source_thread: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub source_event: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub source_events: Vec<String>,
    #[serde(rename = "type")]
    pub kind: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub path: String,
    #[serde(default, skip_serializing_if = "is_zero_i32")]
    pub line_start: i32,
    #[serde(default, skip_serializing_if = "is_zero_i32")]
    pub line_end: i32,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub snippet: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairedDevice {
    #[serde(skip)]
    pub fingerprint: String,
    pub id: String,
    pub name: String,
    #[serde(skip)]
    pub digest: String,
    pub access: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceMessage {
    pub id: String,
    pub event_id: i64,
    pub kind: String,
    pub turn: i32,
    pub text: String,
}
