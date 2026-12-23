//! Multi-Agent Control Plane & Native Context Engine for PrismRover.
//!
//! Includes host-local `0600` API Profiles, declarative Policy Rules + Secret
//! Scanner, Token/Cached-Input/Cost/Budget Telemetry, L1 Tool Result Clearing +
//! L2 Semantic Compaction Cascade (with zero-config structured fallback),
//! sandboxed worktree + Platform 1.4 Role tools, Codex `app-server` / Claude Code
//! `stream-json` / ACP / Native API adapters, and the `prover mcp` local MCP Server.

pub mod catalog_cache;
pub mod context_engine;
pub mod instances;
pub mod manager;
pub mod mcp_apps;
pub mod mcp_pool;
pub mod mcp_server;
pub mod peer_handoff;
pub mod policy;
pub mod profiles;
pub mod providers;
pub mod rate_limit_guard;
pub mod sandbox_tools;
pub mod session_adopt;
pub mod speech;
pub mod telemetry;
pub mod vault_indexer;
#[cfg(test)]
mod hardening_tests;

pub use catalog_cache::{
    compute_input_stamp, invalidate_stamped_cache, load_disk_status_cache, save_disk_status_cache,
    DiskProviderStatusCache,
};
pub use context_engine::{
    build_handoff_summary, detect_quota_exhausted, l1_clear_old_tool_results,
    l2_build_structured_summary, ChatMessage, ContextStatus, QuotaFailure,
};
pub use instances::{
    build_instance_env, is_catalog_only_change, runtime_fingerprint, sync_legacy_instances,
    upsert_instance, API_INSTANCE_PREFIX, DEFAULT_CLI_INSTANCE_PREFIX,
};
pub use manager::{
    AgentError, AgentManager, AgentResult, CreateThreadOptions, CustomProviderConfig,
    HandoffOptions, InlineCommentInput, PromptOptions,
};
pub use mcp_server::{local_mcp_tool_list, serve_local_mcp_stdio, McpHostBridge};
pub use policy::{
    evaluate_policy, is_gated, normalize_policy, scan_for_secrets, PolicyDecision, SecretHit,
    ACTION_FILE_DELETE, ACTION_FILE_WRITE, ACTION_GIT_PUSH, ACTION_MCP_TOOL, ACTION_OTHER,
    ACTION_SHELL, DECISION_ALLOW_ALWAYS, DECISION_ALLOW_ONCE, DECISION_DENY, POLICY_AUTO,
    POLICY_REQUEST_REVIEW, POLICY_TURBO,
};
pub use profiles::{mask_api_key, resolve_api_key, ProfileStore, StoredApiProfile, UpsertProfileInput};
pub use providers::{
    discover_provider_models, discover_providers, discover_providers_with_overrides,
    invalidate_model_cache, list_agent_commands, list_provider_models, probe_endpoint_models,
    resolve_provider_binary, run_llm_judge, AutomationToolHook, MetaToolHook, ModelCatalogResult,
    ModelInfo, ProbeModelsResult, ProviderInfo,
};
pub use sandbox_tools::{
    execute_sandbox_tool, is_rover_meta_tool, is_rover_write_tool, parse_grill_me_questions,
    parse_rover_memories, sandbox_tool_definitions,
};
pub use telemetry::{estimate_cost_usd, estimate_tokens};
