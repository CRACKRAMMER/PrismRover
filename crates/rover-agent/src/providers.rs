//! Provider discovery, model/command catalog, Native API runner (OpenAI-compat,
//! Anthropic, Gemini) with L1/L2 auto-compaction, Codex `app-server` native
//! session/resume/compact adapter, Claude Code `stream-json` `--resume` adapter,
//! and ACP stdio adapter.

use crate::context_engine::{detect_quota_exhausted, l1_clear_old_tool_results, ChatMessage, QuotaFailure};
use crate::policy::{
    evaluate_policy, normalize_policy, PolicyDecision, ACTION_FILE_WRITE, ACTION_SHELL,
    POLICY_AUTO, POLICY_TURBO,
};
use crate::profiles::{
    ProfileStore, StoredApiProfile, API_PROTOCOL_ANTHROPIC, API_PROTOCOL_GEMINI,
};
use crate::sandbox_tools::{execute_sandbox_tool, sandbox_tool_definitions};
use crate::telemetry::estimate_tokens;
use rover_platform::Product;
use rover_protocol::{AgentCommandItem, PolicyRuleSet};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInfo {
    pub id: String,
    pub label: String,
    pub name: String,
    pub protocol: String, // "cli" | "acp" | "api"
    pub kind: String,     // alias of protocol
    pub command: String,
    pub available: bool,
    pub custom: bool,
    pub path: String,
    pub resolved_path: String,
    pub supports_model: bool,
    pub supports_policy: bool,
    pub supports_mcp: bool,
    pub supports_raw_cli: bool,
    pub supports_native_compact: bool,
    pub default_model: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reasoning_efforts: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
    pub provider: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub profile_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub profile_name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub protocol: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reasoning_efforts: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct TurnOutcome {
    pub assistant_text: String,
    pub input_tokens: i64,
    pub cached_input_tokens: i64,
    pub output_tokens: i64,
    pub codex_thread_id: Option<String>,
    pub claude_session_id: Option<String>,
    pub session_rebuilt: bool,
    pub quota_failure: Option<QuotaFailure>,
}

pub type EmitDeltaFn = Arc<dyn Fn(&str) + Send + Sync>;
pub type EmitToolFn = Arc<dyn Fn(&str, &Value, &str, bool) + Send + Sync>;
pub type ApprovalGateFn = Arc<
    dyn Fn(String, String, String, String, String)
            -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send>>
        + Send
        + Sync,
>;

struct BuiltinProviderSpec {
    id: &'static str,
    name: &'static str,
    kind: &'static str,
    bin: &'static str,
    raw_cli: bool,
    supports_policy: bool,
    native_compact: bool,
    def_model: &'static str,
    efforts: &'static [&'static str],
}

pub fn discover_providers(product: &Product, profiles: &ProfileStore) -> Vec<ProviderInfo> {
    let mut out = Vec::new();
    let specs: &[BuiltinProviderSpec] = &[
        BuiltinProviderSpec {
            id: "claude_code",
            name: "Claude Code",
            kind: "cli",
            bin: "claude",
            raw_cli: true,
            supports_policy: true,
            native_compact: true,
            def_model: "claude-sonnet-4-6",
            efforts: &["low", "medium", "high"],
        },
        BuiltinProviderSpec {
            id: "codex",
            name: "OpenAI Codex",
            kind: "cli",
            bin: "codex",
            raw_cli: true,
            supports_policy: true,
            native_compact: true,
            def_model: "gpt-5.3-codex",
            efforts: &["low", "medium", "high", "xhigh"],
        },
        BuiltinProviderSpec {
            id: "opencode",
            name: "OpenCode",
            kind: "acp",
            bin: "opencode",
            raw_cli: true,
            supports_policy: true,
            native_compact: false,
            def_model: "",
            efforts: &[],
        },
        BuiltinProviderSpec {
            id: "pi",
            name: "Pi",
            kind: "acp",
            bin: "pi",
            raw_cli: false,
            supports_policy: true,
            native_compact: false,
            def_model: "",
            efforts: &[],
        },
        BuiltinProviderSpec {
            id: "gemini_cli",
            name: "Gemini CLI",
            kind: "acp",
            bin: "gemini",
            raw_cli: true,
            supports_policy: true,
            native_compact: false,
            def_model: "gemini-2.5-pro",
            efforts: &[],
        },
    ];

    if product.features.coding_agents {
        for s in specs {
            let BuiltinProviderSpec {
                id,
                name,
                kind,
                bin,
                raw_cli,
                supports_policy,
                native_compact,
                def_model,
                efforts,
            } = *s;
            let resolved = find_in_path(bin).unwrap_or_default();
            out.push(ProviderInfo {
                id: id.to_string(),
                label: name.to_string(),
                name: name.to_string(),
                protocol: kind.to_string(),
                kind: kind.to_string(),
                command: bin.to_string(),
                available: !resolved.is_empty(),
                custom: false,
                path: resolved.clone(),
                resolved_path: resolved,
                supports_model: true,
                supports_policy,
                supports_mcp: true,
                supports_raw_cli: raw_cli,
                supports_native_compact: native_compact,
                default_model: def_model.to_string(),
                reasoning_efforts: efforts.iter().map(|s| (*s).to_string()).collect(),
            });
        }
    }

    let api_profiles = profiles.list();
    out.push(ProviderInfo {
        id: "api".to_string(),
        label: "API Profile".to_string(),
        name: "API Profile".to_string(),
        protocol: "api".to_string(),
        kind: "api".to_string(),
        command: String::new(),
        available: !api_profiles.is_empty(),
        custom: false,
        path: String::new(),
        resolved_path: String::new(),
        supports_model: true,
        supports_policy: true,
        supports_mcp: true,
        supports_raw_cli: false,
        supports_native_compact: false,
        default_model: api_profiles
            .first()
            .map(|p| p.model.clone())
            .unwrap_or_default(),
        reasoning_efforts: vec!["low".into(), "medium".into(), "high".into()],
    });
    out
}

pub fn list_provider_models(provider: &str, profiles: &ProfileStore) -> Vec<ModelInfo> {
    let mk = |id: &str, name: &str, prov: &str, efforts: &[&str]| ModelInfo {
        id: id.into(),
        name: name.into(),
        provider: prov.into(),
        profile_id: String::new(),
        profile_name: String::new(),
        protocol: String::new(),
        reasoning_efforts: efforts.iter().map(|s| (*s).to_string()).collect(),
    };
    match provider {
        "api" => profiles
            .list()
            .into_iter()
            .map(|p| ModelInfo {
                id: p.model.clone(),
                name: format!("{} ({})", p.name, p.model),
                provider: "api".to_string(),
                profile_id: p.id,
                profile_name: p.name,
                protocol: p.protocol,
                reasoning_efforts: vec!["low".into(), "medium".into(), "high".into()],
            })
            .collect(),
        "codex" => vec![
            mk("gpt-5.3-codex", "GPT-5.3 Codex", "codex", &["low", "medium", "high", "xhigh"]),
            mk("gpt-5.2-codex", "GPT-5.2 Codex", "codex", &["low", "medium", "high", "xhigh"]),
            mk("gpt-5-codex", "GPT-5 Codex", "codex", &["low", "medium", "high"]),
            mk("o3", "o3", "codex", &["low", "medium", "high"]),
            mk("o4-mini", "o4-mini", "codex", &["low", "medium", "high"]),
        ],
        "claude_code" => vec![
            mk("claude-sonnet-4-6", "Claude Sonnet 4.6", "claude_code", &["low", "medium", "high"]),
            mk("claude-opus-4-6", "Claude Opus 4.6", "claude_code", &["low", "medium", "high"]),
            mk("claude-sonnet-4-5", "Claude Sonnet 4.5", "claude_code", &["low", "medium", "high"]),
            mk("claude-haiku-4-5", "Claude Haiku 4.5", "claude_code", &[]),
        ],
        "gemini_cli" => vec![
            mk("gemini-2.5-pro", "Gemini 2.5 Pro", "gemini_cli", &[]),
            mk("gemini-2.5-flash", "Gemini 2.5 Flash", "gemini_cli", &[]),
        ],
        _ => Vec::new(),
    }
}

pub fn list_agent_commands(worktree_path: &Path, provider: &str) -> Vec<AgentCommandItem> {
    let mut cmds = vec![
        AgentCommandItem {
            name: "!grill-me".into(),
            provider: "prismrover".into(),
            category: "builtin".into(),
            description: "Interactive requirements interview with structured option cards".into(),
            source_path: String::new(),
            server_name: String::new(),
        },
        AgentCommandItem {
            name: "!compact".into(),
            provider: "prismrover".into(),
            category: "builtin".into(),
            description: "Compact session context (native or L1/L2 cascade)".into(),
            source_path: String::new(),
            server_name: String::new(),
        },
        AgentCommandItem {
            name: "!verify".into(),
            provider: "prismrover".into(),
            category: "builtin".into(),
            description: "Run prover.yaml Verification Gates on the active worktree".into(),
            source_path: String::new(),
            server_name: String::new(),
        },
        AgentCommandItem {
            name: "!handoff".into(),
            provider: "prismrover".into(),
            category: "builtin".into(),
            description: "Transfer branch context and progress to another Agent provider".into(),
            source_path: String::new(),
            server_name: String::new(),
        },
        AgentCommandItem {
            name: "!race".into(),
            provider: "prismrover".into(),
            category: "builtin".into(),
            description: "Launch parallel multi-agent racing across isolated worktrees".into(),
            source_path: String::new(),
            server_name: String::new(),
        },
    ];

    // Scan `.claude/commands/*.md` and `.codex/skills/*/SKILL.md`
    let claude_cmds = worktree_path.join(".claude/commands");
    if let Ok(rd) = std::fs::read_dir(&claude_cmds) {
        for dent in rd.flatten() {
            let p = dent.path();
            if p.extension().and_then(|e| e.to_str()) == Some("md") {
                if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                    cmds.push(AgentCommandItem {
                        name: format!("/{stem}"),
                        provider: if provider.is_empty() {
                            "claude_code".into()
                        } else {
                            provider.to_string()
                        },
                        category: "command".into(),
                        description: format!("Project command from .claude/commands/{stem}.md"),
                        source_path: p.to_string_lossy().into_owned(),
                        server_name: String::new(),
                    });
                }
            }
        }
    }
    let codex_skills = worktree_path.join(".codex/skills");
    if let Ok(rd) = std::fs::read_dir(&codex_skills) {
        for dent in rd.flatten() {
            let p = dent.path().join("SKILL.md");
            if p.is_file() {
                if let Some(name) = dent.file_name().to_str() {
                    cmds.push(AgentCommandItem {
                        name: format!("/{name}"),
                        provider: "codex".into(),
                        category: "skill".into(),
                        description: format!("Skill from .codex/skills/{name}/SKILL.md"),
                        source_path: p.to_string_lossy().into_owned(),
                        server_name: String::new(),
                    });
                }
            }
        }
    }
    cmds
}

pub type AutomationToolHook = Arc<
    dyn Fn(String, String, Value) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>>
        + Send
        + Sync,
>;

pub type MetaToolHook = AutomationToolHook;

/// Runs a full Native API turn (`openai_compat` / `anthropic` / `gemini`) with
/// L1 Tool Result Clearing, 5-tool worktree loop + Browser/Computer Use v2 tools
/// + Rover Chief-of-Staff Meta-Tools, policy/secret-scanner gating, and cached-input token tracking.
#[allow(clippy::too_many_arguments)]
pub async fn run_api_turn(
    profile: &StoredApiProfile,
    thread_id: &str,
    worktree_root: &Path,
    policy: &str,
    rules: Option<&PolicyRuleSet>,
    mut history: Vec<ChatMessage>,
    current_turn: i32,
    on_delta: EmitDeltaFn,
    on_tool: EmitToolFn,
    approve: ApprovalGateFn,
    automation_hook: Option<AutomationToolHook>,
    meta_hook: Option<MetaToolHook>,
) -> Result<TurnOutcome, String> {
    // Run L1 Tool Result Clearing automatically before calling the API if history is large.
    let window = (profile.context_window.max(16_000)) as i64;
    let est: i64 = history.iter().map(|m| estimate_tokens(&m.content)).sum();
    if est > (window * 70) / 100 {
        let _ = l1_clear_old_tool_results(&mut history, current_turn, 2);
    }

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(180))
        .build()
        .map_err(|e| e.to_string())?;
    let api_key = profile.resolved_api_key();

    let mut total_in = 0i64;
    let mut total_cached = 0i64;
    let mut total_out = 0i64;
    let mut final_text = String::new();

    for _step in 0..12 {
        let step_res = match profile.protocol.as_str() {
            API_PROTOCOL_ANTHROPIC => {
                call_anthropic(&client, profile, &api_key, &history).await
            }
            API_PROTOCOL_GEMINI => {
                call_gemini(&client, profile, &api_key, &history).await
            }
            _ => call_openai_compat(&client, profile, &api_key, &history).await,
        };

        let resp = match step_res {
            Ok(r) => r,
            Err(err_msg) => {
                if let Some(qf) = detect_quota_exhausted(&err_msg) {
                    return Ok(TurnOutcome {
                        quota_failure: Some(qf),
                        input_tokens: total_in,
                        cached_input_tokens: total_cached,
                        output_tokens: total_out,
                        ..Default::default()
                    });
                }
                return Err(err_msg);
            }
        };

        total_in += resp.input_tokens;
        total_cached += resp.cached_input_tokens;
        total_out += resp.output_tokens;

        if !resp.text.is_empty() {
            on_delta(&resp.text);
            if !final_text.is_empty() {
                final_text.push('\n');
            }
            final_text.push_str(&resp.text);
        }

        if resp.tool_calls.is_empty() {
            break;
        }

        history.push(ChatMessage {
            role: "assistant".into(),
            content: resp.text,
            tool_name: String::new(),
            tool_call_id: String::new(),
            turn: current_turn,
        });

        for tc in resp.tool_calls {
            if matches!(tc.name.as_str(), "browser_use" | "computer_use" | "desktop_use") {
                let tool_output = match &automation_hook {
                    Some(hook) => hook(thread_id.to_string(), tc.name.clone(), tc.args.clone()).await,
                    None => Err("Automation engine is not attached on this host".into()),
                };
                let (ok, text_out) = match tool_output {
                    Ok(s) => (true, s),
                    Err(e) => (false, format!("Error: {e}")),
                };
                on_tool(&tc.name, &tc.args, &text_out, ok);
                history.push(ChatMessage {
                    role: "tool".into(),
                    content: text_out,
                    tool_name: tc.name,
                    tool_call_id: tc.id,
                    turn: current_turn,
                });
                continue;
            }
            if crate::sandbox_tools::is_rover_meta_tool(&tc.name) {
                let args_preview = serde_json::to_string(&tc.args).unwrap_or_default();
                let tool_output = if crate::sandbox_tools::is_rover_write_tool(&tc.name) {
                    match evaluate_policy(
                        policy,
                        crate::policy::ACTION_MCP_TOOL,
                        &tc.name,
                        "",
                        &args_preview,
                        rules,
                    ) {
                        PolicyDecision::Allow => match &meta_hook {
                            Some(hook) => {
                                hook(thread_id.to_string(), tc.name.clone(), tc.args.clone()).await
                            }
                            None => Err("Rover meta-tool bridge is not attached".into()),
                        },
                        PolicyDecision::Deny { reason } => Err(reason),
                        PolicyDecision::RequireApproval { reason, risk_level } => {
                            match approve(
                                crate::policy::ACTION_MCP_TOOL.to_string(),
                                format!("Rover · {}", tc.name),
                                tc.name.clone(),
                                String::new(),
                                format!("[{risk_level}] {reason}\n{args_preview}"),
                            )
                            .await
                            {
                                Ok(()) => match &meta_hook {
                                    Some(hook) => {
                                        hook(
                                            thread_id.to_string(),
                                            tc.name.clone(),
                                            tc.args.clone(),
                                        )
                                        .await
                                    }
                                    None => Err("Rover meta-tool bridge is not attached".into()),
                                },
                                Err(deny_reason) => Err(format!("Permission denied: {deny_reason}")),
                            }
                        }
                    }
                } else {
                    match &meta_hook {
                        Some(hook) => {
                            hook(thread_id.to_string(), tc.name.clone(), tc.args.clone()).await
                        }
                        None => Err("Rover meta-tool bridge is not attached".into()),
                    }
                };
                let (ok, text_out) = match tool_output {
                    Ok(s) => (true, s),
                    Err(e) => (false, format!("Error: {e}")),
                };
                on_tool(&tc.name, &tc.args, &text_out, ok);
                history.push(ChatMessage {
                    role: "tool".into(),
                    content: text_out,
                    tool_name: tc.name,
                    tool_call_id: tc.id,
                    turn: current_turn,
                });
                continue;
            }
            let action_kind = match tc.name.as_str() {
                "run_shell" => ACTION_SHELL,
                "edit_file" => ACTION_FILE_WRITE,
                _ => "read",
            };
            let cmd_str = tc
                .args
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let path_str = tc
                .args
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let content_preview = tc
                .args
                .get("content")
                .or_else(|| tc.args.get("newText"))
                .and_then(Value::as_str)
                .unwrap_or(cmd_str);

            let tool_output = if action_kind != "read" {
                match evaluate_policy(policy, action_kind, cmd_str, path_str, content_preview, rules)
                {
                    PolicyDecision::Allow => {
                        execute_sandbox_tool(worktree_root, &tc.name, &tc.args).await
                    }
                    PolicyDecision::Deny { reason } => Err(reason),
                    PolicyDecision::RequireApproval { reason, risk_level } => {
                        match approve(
                            action_kind.to_string(),
                            format!("Tool: {}", tc.name),
                            cmd_str.to_string(),
                            path_str.to_string(),
                            format!("[{risk_level}] {reason}"),
                        )
                        .await
                        {
                            Ok(()) => {
                                execute_sandbox_tool(worktree_root, &tc.name, &tc.args).await
                            }
                            Err(deny_reason) => Err(format!("Permission denied: {deny_reason}")),
                        }
                    }
                }
            } else {
                execute_sandbox_tool(worktree_root, &tc.name, &tc.args).await
            };

            let (ok, text_out) = match tool_output {
                Ok(s) => (true, s),
                Err(e) => (false, format!("Error: {e}")),
            };
            on_tool(&tc.name, &tc.args, &text_out, ok);
            history.push(ChatMessage {
                role: "tool".into(),
                content: text_out,
                tool_name: tc.name,
                tool_call_id: tc.id,
                turn: current_turn,
            });
        }
    }

    Ok(TurnOutcome {
        assistant_text: final_text,
        input_tokens: total_in,
        cached_input_tokens: total_cached,
        output_tokens: total_out,
        ..Default::default()
    })
}

/// Calls a lightweight API Profile to produce an L2 semantic compaction summary.
pub async fn run_llm_compaction(
    profile: &StoredApiProfile,
    transcript: &str,
) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(|e| e.to_string())?;
    let api_key = profile.resolved_api_key();
    let msgs = vec![
        ChatMessage {
            role: "system".into(),
            content: "Summarize this coding session concisely in Markdown: Goal, Key Decisions, Modified Files, Pending Tasks, and Pitfalls. Keep under 400 words.".into(),
            tool_name: String::new(),
            tool_call_id: String::new(),
            turn: 0,
        },
        ChatMessage {
            role: "user".into(),
            content: transcript.chars().take(24_000).collect(),
            tool_name: String::new(),
            tool_call_id: String::new(),
            turn: 1,
        },
    ];
    let resp = match profile.protocol.as_str() {
        API_PROTOCOL_ANTHROPIC => call_anthropic(&client, profile, &api_key, &msgs).await?,
        API_PROTOCOL_GEMINI => call_gemini(&client, profile, &api_key, &msgs).await?,
        _ => call_openai_compat(&client, profile, &api_key, &msgs).await?,
    };
    Ok(resp.text)
}

/// Calls the configured Judge API Profile to score parallel racing candidates and return JSON.
pub async fn run_llm_judge(
    profile: &StoredApiProfile,
    evaluation_prompt: &str,
) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(45))
        .build()
        .map_err(|e| e.to_string())?;
    let api_key = profile.resolved_api_key();
    let msgs = vec![
        ChatMessage {
            role: "system".into(),
            content: "You are a strict senior code reviewer judging parallel agent solutions. Return ONLY a JSON array of objects: [{\"threadId\":\"...\",\"score\":0-100,\"notes\":\"concise reason\"}]. No prose outside JSON.".into(),
            tool_name: String::new(),
            tool_call_id: String::new(),
            turn: 0,
        },
        ChatMessage {
            role: "user".into(),
            content: evaluation_prompt.chars().take(28_000).collect(),
            tool_name: String::new(),
            tool_call_id: String::new(),
            turn: 1,
        },
    ];
    let resp = match profile.protocol.as_str() {
        API_PROTOCOL_ANTHROPIC => call_anthropic(&client, profile, &api_key, &msgs).await?,
        API_PROTOCOL_GEMINI => call_gemini(&client, profile, &api_key, &msgs).await?,
        _ => call_openai_compat(&client, profile, &api_key, &msgs).await?,
    };
    Ok(resp.text)
}

struct ApiStepToolCall {
    id: String,
    name: String,
    args: Value,
}

struct ApiStepResponse {
    text: String,
    tool_calls: Vec<ApiStepToolCall>,
    input_tokens: i64,
    cached_input_tokens: i64,
    output_tokens: i64,
}

async fn call_openai_compat(
    client: &reqwest::Client,
    profile: &StoredApiProfile,
    api_key: &str,
    history: &[ChatMessage],
) -> Result<ApiStepResponse, String> {
    let base = profile.base_url.trim_end_matches('/');
    let url = if base.ends_with("/chat/completions") {
        base.to_string()
    } else if base.ends_with("/v1") {
        format!("{base}/chat/completions")
    } else {
        format!("{base}/v1/chat/completions")
    };

    let messages: Vec<Value> = history
        .iter()
        .map(|m| {
            if m.role == "tool" {
                json!({
                    "role": "tool",
                    "tool_call_id": if m.tool_call_id.is_empty() { "call_0" } else { &m.tool_call_id },
                    "content": m.content,
                })
            } else {
                json!({
                    "role": m.role,
                    "content": m.content,
                })
            }
        })
        .collect();

    let body = json!({
        "model": profile.model,
        "messages": messages,
        "max_tokens": profile.max_tokens.max(1024),
        "tools": sandbox_tool_definitions(),
    });

    let mut req = client.post(&url).json(&body);
    if !api_key.is_empty() {
        req = req.bearer_auth(api_key);
    }
    let resp = req.send().await.map_err(|e| format!("openai_compat request: {e}"))?;
    let status = resp.status();
    let raw = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("HTTP {}: {}", status.as_u16(), raw));
    }
    let val: Value = serde_json::from_str(&raw).map_err(|e| format!("parse openai json: {e}"))?;
    let msg = val.pointer("/choices/0/message").cloned().unwrap_or(Value::Null);
    let text = msg
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    let mut tool_calls = Vec::new();
    if let Some(arr) = msg.get("tool_calls").and_then(Value::as_array) {
        for (i, tc) in arr.iter().enumerate() {
            let id = tc
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("call_{i}"));
            let name = tc
                .pointer("/function/name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let args_raw = tc
                .pointer("/function/arguments")
                .and_then(Value::as_str)
                .unwrap_or("{}");
            let args = serde_json::from_str::<Value>(args_raw).unwrap_or_else(|_| json!({}));
            if !name.is_empty() {
                tool_calls.push(ApiStepToolCall { id, name, args });
            }
        }
    }

    let input_tokens = val
        .pointer("/usage/prompt_tokens")
        .and_then(Value::as_i64)
        .unwrap_or_else(|| history.iter().map(|m| estimate_tokens(&m.content)).sum());
    let cached_input_tokens = val
        .pointer("/usage/prompt_tokens_details/cached_tokens")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let output_tokens = val
        .pointer("/usage/completion_tokens")
        .and_then(Value::as_i64)
        .unwrap_or_else(|| estimate_tokens(&text));

    Ok(ApiStepResponse {
        text,
        tool_calls,
        input_tokens,
        cached_input_tokens,
        output_tokens,
    })
}

async fn call_anthropic(
    client: &reqwest::Client,
    profile: &StoredApiProfile,
    api_key: &str,
    history: &[ChatMessage],
) -> Result<ApiStepResponse, String> {
    let base = profile.base_url.trim_end_matches('/');
    let url = if base.ends_with("/v1/messages") {
        base.to_string()
    } else {
        format!("{base}/v1/messages")
    };
    let mut system_parts = Vec::new();
    let mut messages = Vec::new();
    for m in history {
        if m.role == "system" {
            system_parts.push(m.content.clone());
        } else {
            let role = if m.role == "assistant" { "assistant" } else { "user" };
            messages.push(json!({"role": role, "content": m.content}));
        }
    }
    let body = json!({
        "model": profile.model,
        "max_tokens": profile.max_tokens.max(1024),
        "system": system_parts.join("\n\n"),
        "messages": messages,
    });
    let resp = client
        .post(&url)
        .header("x-api-key", api_key)
        .header("anthropic-version", "2023-06-01")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("anthropic request: {e}"))?;
    let status = resp.status();
    let raw = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("HTTP {}: {}", status.as_u16(), raw));
    }
    let val: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let mut text = String::new();
    if let Some(arr) = val.get("content").and_then(Value::as_array) {
        for block in arr {
            if block.get("type").and_then(Value::as_str) == Some("text") {
                if let Some(t) = block.get("text").and_then(Value::as_str) {
                    text.push_str(t);
                }
            }
        }
    }
    let input_tokens = val.pointer("/usage/input_tokens").and_then(Value::as_i64).unwrap_or(0);
    let cached_input_tokens = val
        .pointer("/usage/cache_read_input_tokens")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let output_tokens = val.pointer("/usage/output_tokens").and_then(Value::as_i64).unwrap_or(0);
    Ok(ApiStepResponse {
        text,
        tool_calls: Vec::new(),
        input_tokens,
        cached_input_tokens,
        output_tokens,
    })
}

async fn call_gemini(
    client: &reqwest::Client,
    profile: &StoredApiProfile,
    api_key: &str,
    history: &[ChatMessage],
) -> Result<ApiStepResponse, String> {
    let base = profile.base_url.trim_end_matches('/');
    let url = format!(
        "{base}/v1beta/models/{}:generateContent?key={api_key}",
        profile.model
    );
    let contents: Vec<Value> = history
        .iter()
        .filter(|m| m.role != "system")
        .map(|m| {
            json!({
                "role": if m.role == "assistant" { "model" } else { "user" },
                "parts": [{"text": m.content}]
            })
        })
        .collect();
    let body = json!({ "contents": contents });
    let resp = client
        .post(&url)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("gemini request: {e}"))?;
    let status = resp.status();
    let raw = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("HTTP {}: {}", status.as_u16(), raw));
    }
    let val: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let text = val
        .pointer("/candidates/0/content/parts/0/text")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let input_tokens = val
        .pointer("/usageMetadata/promptTokenCount")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let cached_input_tokens = val
        .pointer("/usageMetadata/cachedContentTokenCount")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let output_tokens = val
        .pointer("/usageMetadata/candidatesTokenCount")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    Ok(ApiStepResponse {
        text,
        tool_calls: Vec::new(),
        input_tokens,
        cached_input_tokens,
        output_tokens,
    })
}

/// Runs a native Codex `app-server` turn over `stdio://`, supporting `thread/resume`
/// (with explicit `session_rebuilt` flag if rollout was deleted), per-turn `turn/start`
/// Resolves sibling `prover` CLI binary next to the current executable, falling back to `PATH`.
pub fn resolve_prover_binary() -> Option<String> {
    let exe_name = format!("prover{}", std::env::consts::EXE_SUFFIX);
    if let Ok(cur) = std::env::current_exe() {
        if let Some(dir) = cur.parent() {
            let sibling = dir.join(&exe_name);
            if sibling.is_file() {
                return Some(sibling.to_string_lossy().into_owned());
            }
        }
    }
    find_in_path("prover")
}

/// Runs a native Codex turn via `codex app-server --listen stdio://` with
/// `thread/resume`, bidirectional tool approval bridging, live tool events,
/// reverse MCP (`prover mcp`) auto-injection, and streaming deltas.
#[allow(clippy::too_many_arguments)]
pub async fn run_codex_turn(
    cwd: &Path,
    thread_id: &str,
    worktree_id: &str,
    model: &str,
    policy: &str,
    existing_codex_thread_id: &str,
    prompt_text: &str,
    fallback_context: &str,
    extra_env: &HashMap<String, String>,
    on_delta: EmitDeltaFn,
    on_tool: EmitToolFn,
    approve: ApprovalGateFn,
) -> Result<TurnOutcome, String> {
    let bin = find_in_path("codex").ok_or_else(|| "codex CLI not found in PATH".to_string())?;
    let mut cmd = Command::new(bin);
    cmd.args(["app-server", "--listen", "stdio://"]);
    if let Some(prover_bin) = resolve_prover_binary() {
        cmd.args([
            "-c",
            &format!("mcp_servers.prismrover.command={}", json!(prover_bin)),
            "-c",
            r#"mcp_servers.prismrover.args=["mcp"]"#,
        ]);
    }
    cmd.current_dir(cwd)
        .env("PRISM_ROVER_THREAD_ID", thread_id)
        .env("PRISM_ROVER_WORKTREE_ID", worktree_id)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    let mut child = cmd.spawn().map_err(|e| format!("spawn codex app-server: {e}"))?;
    let mut stdin = child.stdin.take().ok_or("codex stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("codex stdout unavailable")?;
    let mut reader = BufReader::new(stdout);

    let (approval_policy, sandbox) = match normalize_policy(policy) {
        POLICY_AUTO => ("on-request", "workspace-write"),
        POLICY_TURBO => ("never", "danger-full-access"),
        _ => ("untrusted", "workspace-write"),
    };

    // 1. initialize
    send_json_line(
        &mut stdin,
        &json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"prismrover","version":"0.2.0"}}}),
    )
    .await?;
    let _ = read_rpc_reply(&mut reader, 1).await?;
    send_json_line(&mut stdin, &json!({"jsonrpc":"2.0","method":"initialized"})).await?;

    // 2. thread/resume (if bound) else thread/start
    let mut session_rebuilt = false;
    let mut thread_params = json!({
        "cwd": cwd.to_string_lossy(),
        "sandbox": sandbox,
        "approvalPolicy": approval_policy,
    });
    if !model.is_empty() {
        thread_params["model"] = json!(model);
    }

    let codex_tid = if !existing_codex_thread_id.is_empty() {
        let mut res_p = thread_params.clone();
        res_p["threadId"] = json!(existing_codex_thread_id);
        send_json_line(
            &mut stdin,
            &json!({"jsonrpc":"2.0","id":2,"method":"thread/resume","params":res_p}),
        )
        .await?;
        match read_rpc_reply(&mut reader, 2).await {
            Ok(res) => res
                .pointer("/thread/id")
                .and_then(Value::as_str)
                .unwrap_or(existing_codex_thread_id)
                .to_string(),
            Err(err) if err.contains("no rollout found") || err.contains("thread not found") => {
                session_rebuilt = true;
                send_json_line(
                    &mut stdin,
                    &json!({"jsonrpc":"2.0","id":3,"method":"thread/start","params":thread_params}),
                )
                .await?;
                let started = read_rpc_reply(&mut reader, 3).await?;
                started
                    .pointer("/thread/id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string()
            }
            Err(err) => {
                let _ = child.kill().await;
                return Err(err);
            }
        }
    } else {
        send_json_line(
            &mut stdin,
            &json!({"jsonrpc":"2.0","id":2,"method":"thread/start","params":thread_params}),
        )
        .await?;
        let started = read_rpc_reply(&mut reader, 2).await?;
        started
            .pointer("/thread/id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };

    // 3. turn/start (with compact rebuilt context if session was rebuilt)
    let input_text = if session_rebuilt && !fallback_context.is_empty() {
        format!("[Session context rebuilt after local rollout reset]\n{fallback_context}\n\nUser request:\n{prompt_text}")
    } else {
        prompt_text.to_string()
    };
    send_json_line(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "turn/start",
            "params": {
                "threadId": codex_tid,
                "approvalPolicy": approval_policy,
                "sandbox": sandbox,
                "input": [{ "type": "text", "text": input_text }],
            }
        }),
    )
    .await?;

    let mut outcome = TurnOutcome {
        codex_thread_id: Some(codex_tid),
        session_rebuilt,
        ..Default::default()
    };
    let mut line = String::new();
    while reader.read_line(&mut line).await.unwrap_or(0) > 0 {
        let trimmed = line.trim();
        if let Ok(frame) = serde_json::from_str::<Value>(trimmed) {
            let method = frame.get("method").and_then(Value::as_str).unwrap_or("");
            // Handle bidirectional Codex server-to-client approval requests!
            if let (Some(req_id), false) = (frame.get("id").cloned(), method.is_empty()) {
                let params = frame.get("params").cloned().unwrap_or_else(|| json!({}));
                let is_exec = method.contains("command") || method.contains("exec");
                let action_kind = if is_exec { ACTION_SHELL } else { ACTION_FILE_WRITE };
                let command_str = params
                    .get("command")
                    .and_then(|v| {
                        v.as_str().map(str::to_string).or_else(|| {
                            v.as_array().map(|arr| {
                                arr.iter()
                                    .filter_map(Value::as_str)
                                    .collect::<Vec<_>>()
                                    .join(" ")
                            })
                        })
                    })
                    .unwrap_or_default();
                let file_path = params
                    .get("path")
                    .or_else(|| params.get("filePath"))
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let reason = params
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or(method)
                    .to_string();
                let title = if !command_str.is_empty() {
                    format!("Codex · {}", command_str.chars().take(60).collect::<String>())
                } else if !file_path.is_empty() {
                    format!("Codex edit · {file_path}")
                } else {
                    format!("Codex approval · {method}")
                };
                let allowed = approve(
                    action_kind.to_string(),
                    title,
                    command_str,
                    file_path,
                    reason,
                )
                .await
                .is_ok();
                let decision = if allowed { "accept" } else { "decline" };
                let _ = send_json_line(
                    &mut stdin,
                    &json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": { "decision": decision }
                    }),
                )
                .await;
                line.clear();
                continue;
            }

            if method == "item/agentMessage/delta" {
                if let Some(delta) = frame.pointer("/params/delta").and_then(Value::as_str) {
                    on_delta(delta);
                    outcome.assistant_text.push_str(delta);
                }
            } else if method == "item/completed" {
                if let Some(item) = frame.pointer("/params/item") {
                    let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
                    if matches!(kind, "commandExecution" | "fileChange" | "mcpToolCall") {
                        let tool_name = match kind {
                            "commandExecution" => "exec",
                            "fileChange" => "patch",
                            _ => item.get("tool").and_then(Value::as_str).unwrap_or("mcp"),
                        };
                        let ok = item.get("status").and_then(Value::as_str) != Some("failed");
                        let out = item
                            .get("aggregatedOutput")
                            .or_else(|| item.get("output"))
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        on_tool(tool_name, item, out, ok);
                    }
                }
            } else if method == "thread/tokenUsage/updated" {
                if let Some(inp) = frame.pointer("/params/tokenUsage/last/inputTokens").and_then(Value::as_i64) {
                    outcome.input_tokens = inp;
                }
                if let Some(cached) = frame.pointer("/params/tokenUsage/last/cachedInputTokens").and_then(Value::as_i64) {
                    outcome.cached_input_tokens = cached;
                }
                if let Some(out) = frame.pointer("/params/tokenUsage/last/outputTokens").and_then(Value::as_i64) {
                    outcome.output_tokens = out;
                }
            } else if method == "turn/completed" {
                if let Some(err_msg) = frame.pointer("/params/turn/error/message").and_then(Value::as_str) {
                    if let Some(qf) = detect_quota_exhausted(err_msg) {
                        outcome.quota_failure = Some(qf);
                    }
                }
                break;
            }
        }
        line.clear();
    }

    let _ = child.kill().await;
    let _ = child.wait().await;
    Ok(outcome)
}

/// Runs a native Claude Code turn via `claude -p --output-format stream-json --verbose`,
/// preserving `--resume`, auto-injecting `prover mcp` via temporary `0600` `--mcp-config`,
/// routing non-turbo permission prompts to `mcp__prismrover__request_approval`, and streaming tool events!
#[allow(clippy::too_many_arguments)]
pub async fn run_claude_turn(
    cwd: &Path,
    thread_id: &str,
    worktree_id: &str,
    model: &str,
    policy: &str,
    existing_claude_session_id: &str,
    prompt_text: &str,
    extra_env: &HashMap<String, String>,
    on_delta: EmitDeltaFn,
    on_tool: EmitToolFn,
) -> Result<TurnOutcome, String> {
    let bin = find_in_path("claude").ok_or_else(|| "claude CLI not found in PATH".to_string())?;
    let mut args = vec![
        "-p".to_string(),
        prompt_text.to_string(),
        "--output-format".to_string(),
        "stream-json".to_string(),
        "--verbose".to_string(),
    ];
    if !existing_claude_session_id.is_empty() {
        args.push("--resume".to_string());
        args.push(existing_claude_session_id.to_string());
    }
    if !model.is_empty() {
        args.push("--model".to_string());
        args.push(model.to_string());
    }

    // Write temporary private MCP config injecting `prover mcp` if binary is present.
    let mut _mcp_tmp: Option<tempfile::TempDir> = None;
    let prover_bin = resolve_prover_binary();
    if let Some(ref pbin) = prover_bin {
        if let Ok(td) = tempfile::tempdir() {
            let cfg_path = td.path().join("mcp-config.json");
            let mcp_json = json!({
                "mcpServers": {
                    "prismrover": {
                        "command": pbin,
                        "args": ["mcp"],
                        "env": {
                            "PRISM_ROVER_THREAD_ID": thread_id,
                            "PRISM_ROVER_WORKTREE_ID": worktree_id,
                        }
                    }
                }
            });
            if rover_crypto::atomic::replace_private(
                &cfg_path,
                serde_json::to_string_pretty(&mcp_json)
                    .unwrap_or_default()
                    .as_bytes(),
            )
            .is_ok()
            {
                args.push("--mcp-config".to_string());
                args.push(cfg_path.to_string_lossy().into_owned());
                _mcp_tmp = Some(td);
            }
        }
    }

    match normalize_policy(policy) {
        POLICY_TURBO => {
            args.push("--dangerously-skip-permissions".to_string());
        }
        POLICY_AUTO => {
            args.push("--permission-mode".to_string());
            args.push("acceptEdits".to_string());
            if _mcp_tmp.is_some() {
                args.push("--permission-prompt-tool".to_string());
                args.push("mcp__prismrover__request_approval".to_string());
            }
        }
        _ => {
            args.push("--permission-mode".to_string());
            args.push("default".to_string());
            if _mcp_tmp.is_some() {
                args.push("--permission-prompt-tool".to_string());
                args.push("mcp__prismrover__request_approval".to_string());
            }
        }
    }

    let mut cmd = Command::new(bin);
    cmd.args(&args)
        .current_dir(cwd)
        .env("PRISM_ROVER_THREAD_ID", thread_id)
        .env("PRISM_ROVER_WORKTREE_ID", worktree_id)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (k, v) in extra_env {
        cmd.env(k, v);
    }

    let mut child = cmd.spawn().map_err(|e| format!("spawn claude: {e}"))?;
    let stdout = child.stdout.take().ok_or("claude stdout unavailable")?;
    let mut reader = BufReader::new(stdout);
    let mut outcome = TurnOutcome::default();
    let mut pending_tools: HashMap<String, (String, Value)> = HashMap::new();
    let mut line = String::new();
    while reader.read_line(&mut line).await.unwrap_or(0) > 0 {
        if let Ok(val) = serde_json::from_str::<Value>(line.trim()) {
            if let Some(sid) = val.get("session_id").and_then(Value::as_str) {
                if !sid.is_empty() {
                    outcome.claude_session_id = Some(sid.to_string());
                }
            }
            match val.get("type").and_then(Value::as_str).unwrap_or("") {
                "assistant" => {
                    if let Some(arr) = val.pointer("/message/content").and_then(Value::as_array) {
                        for block in arr {
                            match block.get("type").and_then(Value::as_str).unwrap_or("") {
                                "text" => {
                                    if let Some(t) = block.get("text").and_then(Value::as_str) {
                                        on_delta(t);
                                        outcome.assistant_text.push_str(t);
                                    }
                                }
                                "tool_use" => {
                                    let id = block.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                                    let name = block.get("name").and_then(Value::as_str).unwrap_or("tool").to_string();
                                    let input = block.get("input").cloned().unwrap_or_else(|| json!({}));
                                    pending_tools.insert(id, (name, input));
                                }
                                _ => {}
                            }
                        }
                    }
                }
                "user" => {
                    if let Some(arr) = val.pointer("/message/content").and_then(Value::as_array) {
                        for block in arr {
                            if block.get("type").and_then(Value::as_str) == Some("tool_result") {
                                let tid = block.get("tool_use_id").and_then(Value::as_str).unwrap_or("");
                                let ok = block.get("is_error").and_then(Value::as_bool) != Some(true);
                                let out = block
                                    .get("content")
                                    .and_then(|c| {
                                        c.as_str()
                                            .map(str::to_string)
                                            .or_else(|| serde_json::to_string(c).ok())
                                    })
                                    .unwrap_or_default();
                                if let Some((name, input)) = pending_tools.remove(tid) {
                                    on_tool(&name, &input, &out, ok);
                                }
                            }
                        }
                    }
                }
                "result" => {
                    if let Some(res_txt) = val.get("result").and_then(Value::as_str) {
                        if let Some(qf) = detect_quota_exhausted(res_txt) {
                            outcome.quota_failure = Some(qf);
                        }
                        if outcome.assistant_text.is_empty() && !res_txt.is_empty() {
                            on_delta(res_txt);
                            outcome.assistant_text.push_str(res_txt);
                        }
                    }
                    outcome.input_tokens = val
                        .pointer("/usage/input_tokens")
                        .and_then(Value::as_i64)
                        .unwrap_or(outcome.input_tokens);
                    outcome.cached_input_tokens = val
                        .pointer("/usage/cache_read_input_tokens")
                        .and_then(Value::as_i64)
                        .unwrap_or(outcome.cached_input_tokens);
                    outcome.output_tokens = val
                        .pointer("/usage/output_tokens")
                        .and_then(Value::as_i64)
                        .unwrap_or(outcome.output_tokens);
                }
                _ => {}
            }
        }
        line.clear();
    }
    let status = child.wait().await.map_err(|e| e.to_string())?;
    if !status.success() && outcome.assistant_text.is_empty() {
        return Err(format!("claude exited with status {}", status.code().unwrap_or(-1)));
    }
    Ok(outcome)
}

/// Runs any standard ACP (Agent Client Protocol, JSON-RPC 2.0 over stdio) agent
/// such as OpenCode, Pi, Cursor CLI, Gemini CLI, or user-configured custom ACP binaries.
#[allow(clippy::too_many_arguments)]
pub async fn run_acp_turn(
    command: &str,
    extra_args: &[String],
    cwd: &Path,
    thread_id: &str,
    worktree_id: &str,
    prompt_text: &str,
    extra_env: &HashMap<String, String>,
    on_delta: EmitDeltaFn,
    on_tool: EmitToolFn,
    approve: ApprovalGateFn,
) -> Result<TurnOutcome, String> {
    let bin = if Path::new(command).is_file() {
        command.to_string()
    } else {
        find_in_path(command).ok_or_else(|| format!("ACP CLI '{command}' not found in PATH"))?
    };
    let mut cmd = Command::new(bin);
    cmd.args(extra_args)
        .current_dir(cwd)
        .env("PRISM_ROVER_THREAD_ID", thread_id)
        .env("PRISM_ROVER_WORKTREE_ID", worktree_id)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    let mut child = cmd.spawn().map_err(|e| format!("spawn ACP {command}: {e}"))?;
    let mut stdin = child.stdin.take().ok_or("ACP stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("ACP stdout unavailable")?;
    let mut reader = BufReader::new(stdout);

    // 1. ACP initialize
    send_json_line(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": 1,
                "clientCapabilities": { "fs": { "readTextFile": true, "writeTextFile": true } },
                "clientInfo": { "name": "prismrover", "version": env!("CARGO_PKG_VERSION") }
            }
        }),
    )
    .await?;
    let _ = read_rpc_reply(&mut reader, 1).await?;

    // 2. ACP session/new with reverse MCP server (`prover mcp`) injected
    let mut mcp_servers = Vec::new();
    if let Some(prover_bin) = resolve_prover_binary() {
        mcp_servers.push(json!({
            "name": "prismrover",
            "command": prover_bin,
            "args": ["mcp"],
            "env": [
                { "name": "PRISM_ROVER_THREAD_ID", "value": thread_id },
                { "name": "PRISM_ROVER_WORKTREE_ID", "value": worktree_id }
            ]
        }));
    }
    send_json_line(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "session/new",
            "params": {
                "cwd": cwd.to_string_lossy(),
                "mcpServers": mcp_servers,
            }
        }),
    )
    .await?;
    let sess = read_rpc_reply(&mut reader, 2).await?;
    let session_id = sess
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or("default")
        .to_string();

    // 3. ACP session/prompt
    send_json_line(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "session/prompt",
            "params": {
                "sessionId": session_id,
                "prompt": [{ "type": "text", "text": prompt_text }],
            }
        }),
    )
    .await?;

    let mut outcome = TurnOutcome::default();
    let mut line = String::new();
    while reader.read_line(&mut line).await.unwrap_or(0) > 0 {
        let trimmed = line.trim();
        if let Ok(frame) = serde_json::from_str::<Value>(trimmed) {
            if frame.get("id").and_then(Value::as_u64) == Some(3) {
                if let Some(err) = frame.get("error") {
                    let msg = err
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("ACP prompt error");
                    if let Some(qf) = detect_quota_exhausted(msg) {
                        outcome.quota_failure = Some(qf);
                    } else {
                        let _ = child.kill().await;
                        return Err(msg.to_string());
                    }
                }
                break;
            }
            let method = frame.get("method").and_then(Value::as_str).unwrap_or("");
            if method == "session/request_permission" {
                let req_id = frame.get("id").cloned().unwrap_or(Value::Null);
                let title = frame
                    .pointer("/params/toolCall/title")
                    .and_then(Value::as_str)
                    .unwrap_or("ACP tool permission")
                    .to_string();
                let kind = frame
                    .pointer("/params/toolCall/kind")
                    .and_then(Value::as_str)
                    .unwrap_or("other");
                let action_kind = if kind == "execute" {
                    ACTION_SHELL
                } else if kind == "edit" {
                    ACTION_FILE_WRITE
                } else {
                    crate::policy::ACTION_MCP_TOOL
                };
                let allowed = approve(
                    action_kind.to_string(),
                    title.clone(),
                    String::new(),
                    String::new(),
                    title,
                )
                .await
                .is_ok();
                let option_id = if allowed { "allow_once" } else { "reject_once" };
                let _ = send_json_line(
                    &mut stdin,
                    &json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": { "outcome": { "outcome": "selected", "optionId": option_id } }
                    }),
                )
                .await;
            } else if method == "session/update" {
                if let Some(upd) = frame.pointer("/params/update") {
                    let kind = upd
                        .get("sessionUpdate")
                        .or_else(|| upd.get("type"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    match kind {
                        "agent_message_chunk" => {
                            if let Some(txt) = upd
                                .pointer("/content/text")
                                .or_else(|| upd.get("text"))
                                .and_then(Value::as_str)
                            {
                                on_delta(txt);
                                outcome.assistant_text.push_str(txt);
                            }
                        }
                        "tool_call" | "tool_call_update" => {
                            let name = upd
                                .get("title")
                                .or_else(|| upd.get("toolName"))
                                .and_then(Value::as_str)
                                .unwrap_or("acp_tool");
                            let status = upd.get("status").and_then(Value::as_str).unwrap_or("completed");
                            if status == "completed" || status == "failed" {
                                let out = upd
                                    .get("output")
                                    .and_then(Value::as_str)
                                    .unwrap_or("");
                                on_tool(name, upd, out, status != "failed");
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        line.clear();
    }

    let _ = child.kill().await;
    let _ = child.wait().await;
    Ok(outcome)
}

async fn send_json_line(stdin: &mut tokio::process::ChildStdin, val: &Value) -> Result<(), String> {
    let mut s = serde_json::to_string(val).map_err(|e| e.to_string())?;
    s.push('\n');
    stdin.write_all(s.as_bytes()).await.map_err(|e| e.to_string())?;
    stdin.flush().await.map_err(|e| e.to_string())
}

async fn read_rpc_reply(
    reader: &mut BufReader<tokio::process::ChildStdout>,
    expected_id: u64,
) -> Result<Value, String> {
    let mut line = String::new();
    while reader.read_line(&mut line).await.unwrap_or(0) > 0 {
        if let Ok(val) = serde_json::from_str::<Value>(line.trim()) {
            if val.get("id").and_then(Value::as_u64) == Some(expected_id) {
                if let Some(err) = val.get("error") {
                    let msg = err
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("rpc error");
                    return Err(msg.to_string());
                }
                return Ok(val.get("result").cloned().unwrap_or(Value::Null));
            }
        }
        line.clear();
    }
    Err("process closed before replying".into())
}

pub fn find_in_path(bin: &str) -> Option<String> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let cand: PathBuf = dir.join(bin);
        if cand.is_file() {
            return Some(cand.to_string_lossy().into_owned());
        }
        #[cfg(windows)]
        {
            for ext in ["exe", "cmd", "bat"] {
                let with_ext = dir.join(format!("{bin}.{ext}"));
                if with_ext.is_file() {
                    return Some(with_ext.to_string_lossy().into_owned());
                }
            }
        }
    }
    None
}
