//! Rust v2 & Orca-fusion domain types: Context Compaction, Token/Cache/Budget
//! Telemetry, Verification Gates, Needs-You Triage, Parallel Racing & Judge,
//! Session DAG, Repo Memory, Design Mode Element Pick, and Connectors.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ContextCompactionRecord {
    pub id: String,
    pub thread_id: String,
    pub turn: i32,
    /// "native_compact" | "l1_tool_clear" | "l2_llm_summary" | "l2_structured_fallback" | "session_rebuilt"
    pub strategy: String,
    pub reason: String,
    pub before_tokens: i64,
    pub after_tokens: i64,
    pub summary_markdown: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageEntry {
    pub id: String,
    pub thread_id: String,
    pub repo_id: String,
    pub provider: String,
    pub model: String,
    pub turn: i32,
    pub input_tokens: i64,
    pub cached_input_tokens: i64,
    #[serde(default)]
    pub cache_creation_tokens: i64,
    pub output_tokens: i64,
    #[serde(default)]
    pub reasoning_tokens: i64,
    pub estimated_cost_usd: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reported_cost_usd: Option<f64>,
    #[serde(default = "default_usage_source")]
    pub source: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub worktree_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub profile_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub instance_id: String,
    #[serde(default)]
    pub duration_ms: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub thread_title: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub repo_name: String,
    pub created_at: String,
}

fn default_usage_source() -> String {
    "turn".to_string()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageTotals {
    pub input_tokens: i64,
    pub cached_input_tokens: i64,
    pub cache_creation_tokens: i64,
    pub output_tokens: i64,
    pub reasoning_tokens: i64,
    pub total_tokens: i64,
    pub cache_hit_rate: f64,
    pub estimated_cost_usd: f64,
    pub cache_savings_usd: f64,
    pub request_count: i64,
    /// Entries lacking both a reported charge and a positive price estimate.
    #[serde(default)]
    pub unpriced_request_count: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    pub total_input_tokens: i64,
    pub total_cached_input_tokens: i64,
    #[serde(default)]
    pub total_cache_creation_tokens: i64,
    pub total_output_tokens: i64,
    #[serde(default)]
    pub total_reasoning_tokens: i64,
    pub cache_hit_rate: f64,
    pub total_cost_usd: f64,
    #[serde(default)]
    pub today_cost_usd: f64,
    #[serde(default)]
    pub cache_savings_usd: f64,
    pub daily_budget_usd: Option<f64>,
    pub budget_exceeded: bool,
    pub by_provider: Vec<ProviderUsageBreakdown>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUsageBreakdown {
    pub provider: String,
    pub input_tokens: i64,
    pub cached_input_tokens: i64,
    #[serde(default)]
    pub cache_creation_tokens: i64,
    pub output_tokens: i64,
    #[serde(default)]
    pub reasoning_tokens: i64,
    pub cache_hit_rate: f64,
    pub estimated_cost_usd: f64,
    #[serde(default)]
    pub request_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageDimensionRow {
    pub key: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub secondary: String,
    pub input_tokens: i64,
    pub cached_input_tokens: i64,
    pub cache_creation_tokens: i64,
    pub output_tokens: i64,
    pub reasoning_tokens: i64,
    pub total_tokens: i64,
    pub cache_hit_rate: f64,
    pub estimated_cost_usd: f64,
    pub request_count: i64,
    /// Entries lacking both a reported charge and a positive price estimate.
    #[serde(default)]
    pub unpriced_request_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageSeriesPoint {
    pub bucket: String,
    pub input_tokens: i64,
    pub cached_input_tokens: i64,
    pub output_tokens: i64,
    pub reasoning_tokens: i64,
    pub total_tokens: i64,
    pub estimated_cost_usd: f64,
    pub request_count: i64,
    /// Entries lacking both a reported charge and a positive price estimate.
    #[serde(default)]
    pub unpriced_request_count: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageAnalyticsResponse {
    pub range: String,
    pub bucket: String,
    pub totals: UsageTotals,
    pub today: UsageTotals,
    pub daily_budget_usd: f64,
    pub budget_exceeded: bool,
    pub series: Vec<UsageSeriesPoint>,
    pub by_provider: Vec<UsageDimensionRow>,
    pub by_model: Vec<UsageDimensionRow>,
    pub by_repo: Vec<UsageDimensionRow>,
    pub by_source: Vec<UsageDimensionRow>,
    pub top_threads: Vec<UsageDimensionRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NeedsYouItem {
    pub id: String,
    /// "permission" | "question" | "quota_429" | "verification_failed" | "budget_paused"
    pub kind: String,
    pub thread_id: String,
    pub worktree_id: String,
    pub repo_id: String,
    pub title: String,
    pub detail: String,
    pub severity: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VerificationCheckOutcome {
    pub name: String,
    pub command: String,
    pub passed: bool,
    pub exit_code: i32,
    pub duration_ms: i64,
    pub output_tail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VerificationReport {
    pub id: String,
    pub worktree_id: String,
    pub thread_id: String,
    pub turn: i32,
    pub passed: bool,
    pub auto_fix_round: i32,
    pub checks: Vec<VerificationCheckOutcome>,
    /// Empty for legacy reports and checks that did not run on a stable race candidate.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub candidate_revision: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RacingCandidate {
    pub thread_id: String,
    pub worktree_id: String,
    pub branch: String,
    pub provider: String,
    pub model: String,
    pub status: String,
    pub additions: i32,
    pub deletions: i32,
    pub verification_passed: Option<bool>,
    pub duration_ms: i64,
    pub estimated_cost_usd: f64,
    pub judge_score: Option<f64>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub judge_report_id: String,
    pub judge_notes: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RacingSession {
    pub id: String,
    pub repo_id: String,
    pub prompt: String,
    pub status: String, // "running" | "ready_to_judge" | "judged" | "adopted" | "cancelled"
    pub winner_thread_id: String,
    pub candidates: Vec<RacingCandidate>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DagEdge {
    pub id: String,
    pub parent_thread_id: String,
    pub parent_turn: i32,
    pub child_thread_id: String,
    pub checkpoint_id: String,
    pub label: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RepoMemoryEntry {
    pub id: String,
    pub repo_id: String,
    #[serde(default)]
    pub file_name: String,
    /// "decision" | "command" | "pitfall" | "convention"
    #[serde(default = "memory_category")]
    pub category: String,
    pub title: String,
    pub content: String,
    #[serde(default, alias = "globs", alias = "path_globs")]
    pub path_globs: Vec<String>,
    pub pinned: bool,
    #[serde(default = "memory_enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub updated_at: String,
    /// Damaged metadata. The file stays on disk, outside the editor and agent context.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub metadata_invalid: bool,
    /// Revision of the exact Markdown bytes read on the host.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub revision: String,
}

fn memory_category() -> String { "convention".into() }
fn memory_enabled() -> bool { true }

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct OrchestratorTask {
    pub repo_id: String,
    pub summary: String,
    pub priority: i64,
    pub revision: i64,
    pub id: String,
    pub owner_id: String, // bot / role / repo id
    pub number: i64,
    pub title: String,
    /// "needs_you" | "in_progress" | "planned" | "closed"
    pub status: String,
    pub thread_id: String,
    pub worktree_id: String,
    pub external_ref: String, // e.g. "github:org/repo#42" or "linear:ENG-482"
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AutomationTrigger {
    #[serde(default)]
    pub instance_id:String,
    #[serde(default)]
    pub reasoning_effort:String,
    #[serde(skip)]
    pub receiver_digest:String,
    #[serde(skip)]
    pub source_cursor:String,
    #[serde(default)]
    pub next_due:i64,
    #[serde(default)]
    pub created_at:String,
    /// Opaque host-issued version of the target, definition and enablement.
    #[serde(default)]
    pub revision: String,
    #[serde(default)]
    pub thread_id: String,
    #[serde(default)]
    pub profile_id: String,
    #[serde(default)]
    pub model: String,
    pub id: String,
    pub owner_id: String,
    pub name: String,
    /// "cron" | "git_hook" | "file_watch" | "webhook" | "ci_failure"
    pub trigger_kind: String,
    pub schedule_or_pattern: String,
    pub prompt: String,
    pub enabled: bool,
    pub max_budget_usd: Option<String>,
    pub last_run_at: String,
    pub last_status: String,
    #[serde(default)]
    pub repo_id: String,
    #[serde(default)]
    pub worktree_id: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub missed_policy: String,
    #[serde(default)]
    pub target_status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BotWebhookConfig {
    pub trigger_id: String,
    pub url: String,
    pub header_name: String,
    pub secret_fingerprint: String,
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesignElementPick {
    pub url: String,
    pub selector: String,
    pub tag_name: String,
    pub outer_html: String,
    pub computed_css: String,
    pub screenshot_base64: String,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredPort {
    pub port: i32,
    pub host: String,
    pub pid: i32,
    pub process_name: String,
    pub worktree_id: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalIssue {
    pub provider: String, // "github" | "gitlab" | "linear"
    pub key: String,
    pub title: String,
    pub url: String,
    pub state: String,
    pub labels: Vec<String>,
    pub body: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BotConfig {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub icon: String,
    #[serde(default)]
    pub system_prompt: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub repo_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub base_branch: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub model: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub profile_id: String,
    #[serde(default)]
    pub policy: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub schedule_every: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub trigger_kind: String,
    #[serde(default = "default_bot_enabled")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub thread_id: String,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
}

fn default_bot_enabled() -> bool {
    true
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GlobalMemoryEntry {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub source: String,
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredContextFile {
    pub repo_id: String,
    pub repo_name: String,
    pub path: String,
    pub kind: String,
    pub preview: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInstance {
    /// Omitted on creation. The host assigns a fresh ID after validation.
    #[serde(default)]
    pub id: String,
    pub driver: String,
    pub name: String,
    #[serde(default = "default_bot_enabled")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub accent_color: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub binary_override: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub config_home: String,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub env: std::collections::BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub api_profile_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub default_model: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub custom_models: Vec<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub created_at: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DoctorFixAction {
    /// "run_terminal" | "set_cli_override" | "open_settings" | "refresh"
    pub kind: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub command: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub provider_id: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DoctorCheckItem {
    pub id: String,
    /// "path" | "cli" | "git" | "auth" | "network"
    pub category: String,
    pub title: String,
    /// "ok" | "warn" | "error"
    pub status: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub detail: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub resolved_path: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub resolution_source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fix_action: Option<DoctorFixAction>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DoctorReport {
    pub generated_at: String,
    pub os: String,
    pub arch: String,
    pub hydrated_path_dirs: usize,
    pub login_shell_status: String,
    pub login_shell_elapsed_ms: u64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub login_shell_used: String,
    pub items: Vec<DoctorCheckItem>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalCliSessionSummary {
    pub provider: String,
    pub external_session_id: String,
    pub file_path: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub cwd: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub model: String,
    pub message_count: usize,
    pub updated_at: String,
    pub matched_worktree: bool,
    #[serde(default)]
    pub revision: String,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub can_resume: bool,
}

#[cfg(test)]
mod tests {
    use crate::methods::PROTOCOL_VERSION;
    use crate::types::{NodeCapabilities, NodeInfo, Response, RpcError, Thread};

    #[test]
    fn wire_camel_case_matches_typescript_schema() {
        let info = NodeInfo {
            id: "node_1".into(),
            name: "arch".into(),
            hostname: "archlinux".into(),
            os: "linux".into(),
            arch: "amd64".into(),
            version: "0.2.0".into(),
            commit: "abc1234".into(),
            protocol_version: PROTOCOL_VERSION.into(),
            mode: "local".into(),
            listen_addr: "127.0.0.1:7420".into(),
            tsnet_url: String::new(),
            dtls_fingerprint: "sha-256 AA:BB".into(),
            advertised_endpoints: vec!["https://192.168.1.5:7420".into()],
            started_at: "2026-12-21T00:00:00Z".into(),
            uptime_sec: 42,
            capabilities: NodeCapabilities {
                tsnet: false,
                ssh: true,
                pty: true,
                git_worktree: true,
                acp: true,
                p2p: true,
                api_profiles: true,
            },
        };
        let raw = serde_json::to_value(&info).unwrap();
        assert_eq!(raw["protocolVersion"], "1.0.0");
        assert_eq!(raw["listenAddr"], "127.0.0.1:7420");
        assert_eq!(raw["dtlsFingerprint"], "sha-256 AA:BB");
        assert!(raw.get("tsnetUrl").is_none());
        assert_eq!(raw["capabilities"]["gitWorktree"], true);
        assert_eq!(raw["capabilities"]["apiProfiles"], true);

        let th = Thread {
            codex_thread_id: "secret_codex_id".into(),
            claude_session_id: "secret_claude_id".into(),
            id: "th_1".into(),
            worktree_id: "wt_1".into(),
            repo_id: "repo_1".into(),
            target_id: "local".into(),
            title: "Fix bug".into(),
            provider: "codex".into(),
            model: "gpt-5-codex".into(),
            status: "idle".into(),
            view_mode: "chat".into(),
            policy: "auto".into(),
            ..Default::default()
        };
        let th_json = serde_json::to_value(&th).unwrap();
        // Host-only bindings must NEVER leak across JSON-RPC wire.
        assert!(th_json.get("codexThreadId").is_none());
        assert!(th_json.get("claudeSessionId").is_none());
        assert_eq!(th_json["worktreeId"], "wt_1");

        let resp = Response::err(serde_json::json!(1), RpcError::not_found("missing"));
        assert_eq!(resp.jsonrpc, "2.0");
        assert_eq!(resp.error.unwrap().code, -32004);
    }
}
