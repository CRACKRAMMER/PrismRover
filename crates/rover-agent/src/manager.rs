//! Unified `AgentManager`: thread lifecycle, multi-provider turns, streaming
//! timeline events, interactive permission & `!grill-me` question gating,
//! Chat/Raw CLI dual-view toggle, L1/L2 Context Compaction, 429 Handoff,
//! Token/Budget Telemetry, and post-turn Verification Gates + bounded auto-fix loop.

use crate::context_engine::{
    build_handoff_summary, l2_build_structured_summary, make_compaction_record, ChatMessage,
    ContextStatus,
};
use crate::policy::{
    normalize_policy, DECISION_ALLOW_ALWAYS, DECISION_ALLOW_ONCE, DECISION_DENY, POLICY_AUTO,
};
use crate::profiles::ProfileStore;
use crate::providers::{
    discover_providers_with_overrides, invalidate_model_cache, resolve_provider_binary,
    run_acp_turn, run_api_turn, run_claude_turn, run_codex_turn, run_llm_compaction,
    ApprovalGateFn, AutomationToolHook, EmitDeltaFn, EmitToolFn, MetaToolHook,
};
use crate::sandbox_tools::{parse_grill_me_questions, parse_rover_memories};
use crate::telemetry::{check_daily_budget_exceeded, estimate_tokens, make_usage_entry};
use chrono::Utc;
use rand::RngCore;
use rover_git::{
    format_verification_failure_prompt, load_project_config, load_repo_memories_from_disk,
    match_memories_for_paths, run_verification_gates, DaemonConfig, DiffOptions, GitManager,
};
use rover_net::EventBus;
use rover_platform::Product;
use rover_protocol::{
    BotConfig, ContextAttachment, ContextCompactionRecord, DoctorCheckItem, DoctorFixAction,
    DoctorReport, GlobalMemoryEntry, PermissionRequest, ProviderInstance, QuestionItem,
    QuestionRequest, Thread, ThreadEvent, ThreadEventNotification, Worktree,
    EVENT_CONTEXT_COMPACTED, EVENT_PERMISSION_REQUESTED, EVENT_PERMISSION_RESOLVED,
    EVENT_PROVIDERS_UPDATED, EVENT_QUESTION_REQUESTED, EVENT_QUESTION_RESOLVED,
    EVENT_THREAD_EVENT, EVENT_VERIFICATION_UPDATED,
};
use rover_pty::{CreateOptions as PtyCreateOptions, PtyManager};
use rover_store::{Store, StoreError};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use thiserror::Error;
use tokio::sync::oneshot;

#[derive(Debug, Error)]
pub enum AgentError {
    #[error("agent: not found: {0}")]
    NotFound(String),
    #[error("agent: invalid params: {0}")]
    InvalidParams(String),
    #[error("agent: budget exceeded: {0}")]
    BudgetExceeded(String),
    #[error("agent: {0}")]
    Internal(String),
    #[error(transparent)]
    Store(#[from] StoreError),
}

pub type AgentResult<T> = Result<T, AgentError>;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateThreadOptions {
    pub worktree_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub role_id: String,
    #[serde(default)]
    pub profile_id: String,
    #[serde(default)]
    pub instance_id: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub reasoning_effort: String,
    #[serde(default)]
    pub policy: String,
    #[serde(default)]
    pub view_mode: String,
    #[serde(default)]
    pub parent_thread_id: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptOptions {
    pub thread_id: String,
    pub text: String,
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub trigger_provenance: String,
    #[serde(default)]
    pub attachments: Vec<ContextAttachment>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomProviderConfig {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub protocol: String, // "cli" | "acp" | "pi-rpc"
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub model_flag: String,
    #[serde(default)]
    pub models: Vec<String>,
}

const CUSTOM_PROVIDERS_META_KEY: &str = "rover.custom_providers.v1";
const CLI_OVERRIDES_META_KEY: &str = "rover.cli_overrides.v1";
const BUILTIN_CLI_OVERRIDE_IDS: &[&str] = &["claude_code", "codex", "opencode", "pi", "gemini_cli"];

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffOptions {
    pub thread_id: String,
    pub to_provider: String,
    #[serde(default)]
    pub to_model: Option<String>,
    #[serde(default)]
    pub to_profile_id: Option<String>,
    #[serde(default)]
    pub to_instance_id: Option<String>,
    #[serde(default)]
    pub to_reasoning_effort: Option<String>,
    #[serde(default)]
    pub to_role_id: Option<String>,
    #[serde(default)]
    pub instructions: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InlineCommentInput {
    pub file_path: String,
    pub line_start: i32,
    pub line_end: i32,
    #[serde(default)]
    pub code_snippet: String,
    pub comment: String,
}

struct PendingPermWaiter {
    tx: oneshot::Sender<(String, String)>,
}

struct PendingQuestionWaiter {
    req: QuestionRequest,
    tx: Option<oneshot::Sender<HashMap<String, Vec<String>>>>,
}

pub type BlindPushHook = Arc<dyn Fn(String) + Send + Sync>;

/// RAII guard that guarantees `active_turns` is decremented and `running_tasks`
/// is cleaned up whenever a spawned turn exits — including on `cancel_turn` / abort!
struct ActiveTurnGuard {
    manager: Arc<AgentManager>,
    thread_id: String,
}

impl Drop for ActiveTurnGuard {
    fn drop(&mut self) {
        let prev = self.manager.active_turns.fetch_sub(1, Ordering::AcqRel);
        if prev <= 0 {
            self.manager.active_turns.store(0, Ordering::Release);
        }
        if let Ok(mut tasks) = self.manager.running_tasks.lock() {
            tasks.remove(&self.thread_id);
        }
    }
}

pub struct AgentManager {
    pub store: Arc<Store>,
    pub profiles: Arc<ProfileStore>,
    pub git: Arc<GitManager>,
    pub pty: Arc<PtyManager>,
    pub bus: Arc<EventBus>,
    pub product: Product,
    pub cfg: Mutex<DaemonConfig>,
    pub mcp_pool: Arc<crate::mcp_pool::SharedMcpPool>,
    pub mcp_apps: Arc<crate::mcp_apps::McpAppBridge>,
    pub peer_handoff: Arc<crate::peer_handoff::PeerHandoffCoordinator>,
    pub rate_limits: Arc<crate::rate_limit_guard::RateLimitGuard>,
    pub vault_indexer: Arc<crate::vault_indexer::VaultIndexer>,
    pub speech: Arc<crate::speech::SpeechService>,
    active_turns: AtomicI64,
    admission: Mutex<()>,
    running_tasks: Mutex<HashMap<String, tokio::task::AbortHandle>>,
    pending_perms: Mutex<HashMap<String, PendingPermWaiter>>,
    always_allowed: Mutex<HashSet<String>>, // "<threadId>:<actionKind>"
    pending_questions: Mutex<HashMap<String, PendingQuestionWaiter>>,
    blind_push: Mutex<Option<BlindPushHook>>,
    automation_hook: Mutex<Option<AutomationToolHook>>,
    meta_hook: Mutex<Option<MetaToolHook>>,
}

impl AgentManager {
    pub fn new(
        store: Arc<Store>,
        profiles: Arc<ProfileStore>,
        git: Arc<GitManager>,
        pty: Arc<PtyManager>,
        bus: Arc<EventBus>,
        product: Product,
        cfg: DaemonConfig,
    ) -> Arc<Self> {
        let data_path = PathBuf::from(&cfg.data_dir);
        let data_opt = if cfg.data_dir.trim().is_empty() {
            None
        } else {
            Some(data_path.as_path())
        };
        let mcp_pool = Arc::new(crate::mcp_pool::SharedMcpPool::new());
        let mcp_apps = crate::mcp_apps::McpAppBridge::new(store.clone(), mcp_pool.clone());
        let peer_handoff = Arc::new(crate::peer_handoff::PeerHandoffCoordinator::new());
        let rate_limits = Arc::new(crate::rate_limit_guard::RateLimitGuard::open(
            store.clone(),
            data_opt,
        ));
        let vault_indexer = Arc::new(crate::vault_indexer::VaultIndexer::new(store.clone()));
        let speech = crate::speech::SpeechService::open(profiles.clone(), data_opt);
        Arc::new(Self {
            store,
            profiles,
            git,
            pty,
            bus,
            product,
            cfg: Mutex::new(cfg),
            mcp_pool,
            mcp_apps,
            peer_handoff,
            rate_limits,
            vault_indexer,
            speech,
            active_turns: AtomicI64::new(0),
            admission: Mutex::new(()),
            running_tasks: Mutex::new(HashMap::new()),
            pending_perms: Mutex::new(HashMap::new()),
            always_allowed: Mutex::new(HashSet::new()),
            pending_questions: Mutex::new(HashMap::new()),
            blind_push: Mutex::new(None),
            automation_hook: Mutex::new(None),
            meta_hook: Mutex::new(None),
        })
    }

    pub fn set_blind_push_hook(&self, hook: BlindPushHook) {
        *self.blind_push.lock().expect("blind_push lock") = Some(hook);
    }

    pub fn set_automation_tool_hook(&self, hook: AutomationToolHook) {
        *self.automation_hook.lock().expect("automation_hook lock") = Some(hook);
    }

    pub fn set_meta_tool_hook(&self, hook: MetaToolHook) {
        *self.meta_hook.lock().expect("meta_hook lock") = Some(hook);
    }

    /// Virtual non-git workspace directory for Rover Chief-of-Staff and global unbound Bots.
    pub fn rover_workspace_dir(&self) -> PathBuf {
        let data_dir = self.cfg.lock().expect("cfg lock").data_dir.clone();
        let dir = PathBuf::from(data_dir).join("rover-workspace");
        let _ = std::fs::create_dir_all(&dir);
        dir
    }

    /// Directory where human-readable Markdown mirrors of Global Memories live.
    pub fn rover_memory_dir(&self) -> PathBuf {
        let data_dir = self.cfg.lock().expect("cfg lock").data_dir.clone();
        let dir = PathBuf::from(data_dir).join("rover-memory");
        let _ = std::fs::create_dir_all(&dir);
        dir
    }

    fn resolve_worktree_or_virtual(&self, th: &Thread) -> AgentResult<Worktree> {
        if let Ok(wt) = self.git.get_worktree(&th.worktree_id) {
            return Ok(wt);
        }
        if th.id == "rover_main"
            || th.worktree_id == "wt_rover_main"
            || th.role_id == "rover"
            || th.role_id.starts_with("bot:")
        {
            let dir = self.rover_workspace_dir();
            return Ok(Worktree {
                id: if th.worktree_id.is_empty() {
                    "wt_rover_main".to_string()
                } else {
                    th.worktree_id.clone()
                },
                repo_id: th.repo_id.clone(),
                target_id: "local".to_string(),
                name: "rover-workspace".to_string(),
                path: dir.to_string_lossy().into_owned(),
                branch: "rover".to_string(),
                kind: "folder".to_string(),
                ..Default::default()
            });
        }
        Err(AgentError::NotFound(format!(
            "worktree {} not found",
            th.worktree_id
        )))
    }

    fn pick_default_provider(&self) -> (String, String, String) {
        let profiles = self.profiles.list();
        let cli_overrides = self.list_cli_overrides();
        let providers =
            discover_providers_with_overrides(&self.product, &self.profiles, &cli_overrides, false);
        if let Some(p) = providers
            .iter()
            .find(|p| p.available && p.id == "codex")
            .or_else(|| providers.iter().find(|p| p.available && p.id == "claude_code"))
            .or_else(|| providers.iter().find(|p| p.available && p.id == "api"))
        {
            let profile_id = if p.id == "api" {
                profiles.first().map(|pr| pr.id.clone()).unwrap_or_default()
            } else {
                String::new()
            };
            let model = if p.id == "api" {
                profiles
                    .first()
                    .map(|pr| pr.model.clone())
                    .unwrap_or_else(|| p.default_model.clone())
            } else {
                p.default_model.clone()
            };
            return (p.id.clone(), model, profile_id);
        }
        if !self.product.default_agent.is_empty() {
            return (self.product.default_agent.clone(), String::new(), String::new());
        }
        ("codex".to_string(), String::new(), String::new())
    }

    /// Idempotently retrieves or creates the persistent singleton `rover_main` thread.
    pub fn ensure_rover_thread(
        &self,
        provider: &str,
        model: &str,
        profile_id: &str,
    ) -> AgentResult<Thread> {
        let _ = self.rover_workspace_dir();
        if let Ok(mut existing) = self.store.get_thread("rover_main") {
            let mut changed = false;
            if !provider.trim().is_empty() && existing.provider != provider.trim() {
                existing.provider = provider.trim().to_string();
                existing.codex_thread_id.clear();
                existing.claude_session_id.clear();
                changed = true;
            }
            if !model.trim().is_empty() && existing.model != model.trim() {
                existing.model = model.trim().to_string();
                changed = true;
            }
            if !profile_id.trim().is_empty() && existing.profile_id != profile_id.trim() {
                existing.profile_id = profile_id.trim().to_string();
                changed = true;
            }
            if changed {
                existing.updated_at = Utc::now().to_rfc3339();
                self.store.upsert_thread(existing.clone())?;
                self.publish_thread_updated(&existing);
            }
            return Ok(existing);
        }

        let (def_provider, def_model, def_profile) = self.pick_default_provider();
        let chosen_provider = if !provider.trim().is_empty() {
            provider.trim().to_string()
        } else {
            def_provider
        };
        let chosen_profile = if !profile_id.trim().is_empty() {
            profile_id.trim().to_string()
        } else if chosen_provider == "api" {
            def_profile
        } else {
            String::new()
        };
        let chosen_model = if !model.trim().is_empty() {
            model.trim().to_string()
        } else if chosen_provider == "api" && !chosen_profile.is_empty() {
            self.profiles
                .get_raw(&chosen_profile)
                .map(|p| p.model)
                .unwrap_or(def_model)
        } else {
            def_model
        };

        let now = Utc::now().to_rfc3339();
        let th = Thread {
            id: "rover_main".to_string(),
            worktree_id: "wt_rover_main".to_string(),
            repo_id: String::new(),
            target_id: "local".to_string(),
            title: "Rover · 总控大脑".to_string(),
            provider: chosen_provider,
            role_id: "rover".to_string(),
            profile_id: chosen_profile,
            model: chosen_model,
            status: "idle".to_string(),
            view_mode: "chat".to_string(),
            policy: POLICY_AUTO.to_string(),
            created_at: now.clone(),
            updated_at: now,
            ..Default::default()
        };
        self.store.upsert_thread(th.clone())?;
        self.publish_thread_updated(&th);
        Ok(th)
    }

    /// Creates or reuses a thread bound to a saved reusable Bot (supports repo-bound and global Bots).
    pub fn ensure_bot_thread(&self, bot: &BotConfig) -> AgentResult<Thread> {
        if !bot.thread_id.is_empty() {
            if let Ok(mut th) = self.store.get_thread(&bot.thread_id) {
                let mut changed = false;
                if !bot.provider.is_empty() && th.provider != bot.provider {
                    th.provider = bot.provider.clone();
                    th.codex_thread_id.clear();
                    th.claude_session_id.clear();
                    changed = true;
                }
                if th.model != bot.model {
                    th.model = bot.model.clone();
                    changed = true;
                }
                if th.profile_id != bot.profile_id {
                    th.profile_id = bot.profile_id.clone();
                    changed = true;
                }
                let norm_policy = normalize_policy(&bot.policy).to_string();
                if th.policy != norm_policy {
                    th.policy = norm_policy;
                    changed = true;
                }
                if changed {
                    th.updated_at = Utc::now().to_rfc3339();
                    self.store.upsert_thread(th.clone())?;
                    self.publish_thread_updated(&th);
                }
                return Ok(th);
            }
        }

        let (wt_id, repo_id, target_id) = if !bot.repo_id.is_empty() {
            let wts = self.git.list_worktrees(&bot.repo_id).unwrap_or_default();
            if let Some(wt) = wts.iter().find(|w| w.is_main).or_else(|| wts.first()) {
                (wt.id.clone(), wt.repo_id.clone(), wt.target_id.clone())
            } else {
                let _ = self.rover_workspace_dir();
                ("wt_rover_main".to_string(), bot.repo_id.clone(), "local".to_string())
            }
        } else {
            let _ = self.rover_workspace_dir();
            ("wt_rover_main".to_string(), String::new(), "local".to_string())
        };

        let (def_provider, def_model, def_profile) = self.pick_default_provider();
        let provider = if !bot.provider.trim().is_empty() {
            bot.provider.trim().to_string()
        } else {
            def_provider
        };
        let profile_id = if !bot.profile_id.trim().is_empty() {
            bot.profile_id.trim().to_string()
        } else if provider == "api" {
            def_profile
        } else {
            String::new()
        };
        let model = if !bot.model.trim().is_empty() {
            bot.model.trim().to_string()
        } else if provider == "api" && !profile_id.is_empty() {
            self.profiles
                .get_raw(&profile_id)
                .map(|p| p.model)
                .unwrap_or(def_model)
        } else {
            def_model
        };

        let now = Utc::now().to_rfc3339();
        let th = Thread {
            id: format!("th_bot_{}", rand_hex(5)),
            worktree_id: wt_id,
            repo_id,
            target_id,
            title: format!("Bot · {}", bot.name),
            provider,
            role_id: format!("bot:{}", bot.id),
            profile_id,
            model,
            status: "idle".to_string(),
            view_mode: "chat".to_string(),
            policy: normalize_policy(if bot.policy.is_empty() {
                POLICY_AUTO
            } else {
                &bot.policy
            })
            .to_string(),
            created_at: now.clone(),
            updated_at: now,
            ..Default::default()
        };
        self.store.upsert_thread(th.clone())?;
        self.publish_thread_updated(&th);
        Ok(th)
    }

    fn fire_blind_push(&self, event_type: &str) {
        if let Some(hook) = self.blind_push.lock().expect("blind_push lock").clone() {
            hook(event_type.to_string());
        }
    }

    pub fn has_active_work(&self) -> bool {
        self.active_turns.load(Ordering::Acquire) > 0
    }

    pub fn active_turn_count(&self) -> i64 {
        self.active_turns.load(Ordering::Acquire).max(0)
    }

    pub fn is_thread_running(&self, thread_id: &str) -> bool {
        self.running_tasks
            .lock()
            .map(|m| m.contains_key(thread_id))
            .unwrap_or(false)
    }

    /// Returns all thread IDs with an actively running turn (including archived threads).
    pub fn running_thread_ids(&self) -> HashSet<String> {
        self.running_tasks
            .lock()
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default()
    }

    /// Renames a thread inline and broadcasts `thread.updated`.
    pub fn rename_thread(&self, thread_id: &str, raw_title: &str) -> AgentResult<Thread> {
        let trimmed = raw_title.trim();
        if trimmed.is_empty() {
            return Err(AgentError::InvalidParams("thread title cannot be empty".into()));
        }
        let mut th = self.get_thread(thread_id)?;
        let clean: String = trimmed.chars().take(140).collect();
        if th.title == clean {
            return Ok(th);
        }
        th.title = clean;
        th.updated_at = Utc::now().to_rfc3339();
        self.store.upsert_thread(th.clone())?;
        self.publish_thread_updated(&th);
        Ok(th)
    }

    /// Cancels all running turns & releases pending approval/question waiters (used on forced quit).
    pub fn cancel_all(&self) {
        let _admission = self.admission.lock().expect("turn admission poisoned");
        let handles: Vec<(String, tokio::task::AbortHandle)> = {
            let guard = self.running_tasks.lock().expect("tasks lock poisoned");
            guard
                .iter()
                .map(|(id, h)| (id.clone(), h.clone()))
                .collect()
        };
        for (tid, h) in handles {
            h.abort();
            if let Ok(mut th) = self.store.get_thread(&tid) {
                if th.status == "working" || th.status == "blocked" {
                    th.status = "idle".to_string();
                    th.updated_at = Utc::now().to_rfc3339();
                    let _ = self.store.upsert_thread(th);
                }
            }
        }
        if let Ok(perms) = self.store.list_permissions("", "pending") {
            for p in perms {
                let _ = self.resolve_permission(&p.id, DECISION_DENY, "daemon shutting down");
            }
        }
        for q in self.list_pending_questions() {
            self.end_question(&q.id, "cancelled");
        }
    }

    /// Cleans stale persisted PTY references or stuck `working` status when no live
    /// runtime backs them (e.g., after daemon restart or exited Raw CLI PTY).
    fn sanitize_thread(&self, mut th: Thread) -> Thread {
        let mut changed = false;
        if !th.pty_session_id.is_empty() {
            let live = self
                .pty
                .get(&th.pty_session_id)
                .ok()
                .map(|s| s.metadata().status == "running")
                .unwrap_or(false);
            if !live {
                th.pty_session_id.clear();
                if th.view_mode == "raw_cli" {
                    th.view_mode = "chat".to_string();
                }
                changed = true;
            }
        } else if th.view_mode == "raw_cli" {
            th.view_mode = "chat".to_string();
            changed = true;
        }
        if th.status == "working" && !self.is_thread_running(&th.id) {
            th.status = "idle".to_string();
            changed = true;
        }
        if changed {
            th.updated_at = Utc::now().to_rfc3339();
            let _ = self.store.upsert_thread(th.clone());
        }
        th
    }

    pub fn update_config(&self, cfg: DaemonConfig) {
        *self.cfg.lock().expect("cfg lock poisoned") = cfg;
    }

    pub fn create_thread(&self, opts: CreateThreadOptions) -> AgentResult<Thread> {
        let wt = self
            .git
            .get_worktree(&opts.worktree_id)
            .map_err(|e| AgentError::NotFound(e.to_string()))?;
        let provider = if !opts.provider.trim().is_empty() {
            opts.provider.trim().to_string()
        } else if !self.product.default_agent.is_empty() {
            self.product.default_agent.clone()
        } else {
            "api".to_string()
        };
        let instance_id = opts.instance_id.trim().to_string();
        let inst_opt = if !instance_id.is_empty() {
            self.store.get_provider_instance(&instance_id).ok()
        } else {
            None
        };
        let mut profile_id = opts.profile_id.trim().to_string();
        if profile_id.is_empty() {
            if let Some(ref inst) = inst_opt {
                if !inst.api_profile_id.is_empty() {
                    profile_id = inst.api_profile_id.clone();
                }
            }
        }
        let mut model = opts.model.trim().to_string();
        if model.is_empty() {
            if let Some(ref inst) = inst_opt {
                if !inst.default_model.is_empty() {
                    model = inst.default_model.clone();
                }
            }
        }
        if provider == "api" && model.is_empty() && !profile_id.is_empty() {
            if let Some(p) = self.profiles.get_raw(&profile_id) {
                model = p.model;
            }
        }
        let now = Utc::now().to_rfc3339();
        let th = Thread {
            id: format!("th_{}", rand_hex(6)),
            worktree_id: wt.id.clone(),
            repo_id: wt.repo_id.clone(),
            target_id: wt.target_id.clone(),
            parent_thread_id: opts.parent_thread_id,
            title: if opts.title.trim().is_empty() {
                format!("New {} thread", provider)
            } else {
                opts.title.trim().to_string()
            },
            provider,
            role_id: if opts.role_id.is_empty() {
                self.product.default_role.clone()
            } else {
                opts.role_id
            },
            profile_id,
            instance_id,
            model,
            reasoning_effort: opts.reasoning_effort,
            status: "idle".to_string(),
            view_mode: "chat".to_string(),
            policy: normalize_policy(if opts.policy.is_empty() {
                POLICY_AUTO
            } else {
                &opts.policy
            })
            .to_string(),
            created_at: now.clone(),
            updated_at: now,
            ..Default::default()
        };
        self.store.upsert_thread(th.clone())?;
        self.publish_thread_updated(&th);
        Ok(th)
    }

    pub fn list_threads(&self, worktree_id: &str, repo_id: &str) -> AgentResult<Vec<Thread>> {
        let threads = self.store.list_threads(worktree_id, repo_id)?;
        Ok(threads
            .into_iter()
            .map(|th| self.sanitize_thread(th))
            .collect())
    }

    pub fn get_thread(&self, thread_id: &str) -> AgentResult<Thread> {
        let th = self.store.get_thread(thread_id).map_err(|e| match e {
            StoreError::NotFound => AgentError::NotFound(format!("thread {thread_id} not found")),
            other => AgentError::Store(other),
        })?;
        Ok(self.sanitize_thread(th))
    }

    pub fn thread_events(
        &self,
        thread_id: &str,
        after_event_id: i64,
        limit: i32,
    ) -> AgentResult<Vec<ThreadEvent>> {
        Ok(self
            .store
            .list_thread_events(thread_id, after_event_id, limit)?)
    }

    pub fn set_policy(&self, thread_id: &str, policy: &str) -> AgentResult<Thread> {
        let mut th = self.get_thread(thread_id)?;
        th.policy = normalize_policy(policy).to_string();
        th.updated_at = Utc::now().to_rfc3339();
        self.store.upsert_thread(th.clone())?;
        self.publish_thread_updated(&th);
        Ok(th)
    }

    /// Forks a thread at a given assistant message (or latest turn when `side_chat` is true
    /// and `message_id` is empty). Side-chat threads carry `side_chat_parent_id` so they stay
    /// out of the primary sidebar while sharing the parent's worktree & context snapshot.
    pub fn fork_thread(
        &self,
        parent_id: &str,
        message_id: Option<&str>,
        side_chat: bool,
        title_override: Option<&str>,
    ) -> AgentResult<Thread> {
        let parent = self.get_thread(parent_id)?;
        let default_title = if side_chat {
            format!("Side Chat · {}", parent.title)
        } else {
            parent.title.clone()
        };
        let mut child = Thread {
            id: format!("th_{}", rand_hex(6)),
            worktree_id: parent.worktree_id.clone(),
            repo_id: parent.repo_id.clone(),
            target_id: parent.target_id.clone(),
            parent_thread_id: parent.id.clone(),
            side_chat_parent_id: if side_chat {
                parent.id.clone()
            } else {
                String::new()
            },
            title: title_override
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or(default_title),
            provider: parent.provider.clone(),
            role_id: parent.role_id.clone(),
            profile_id: parent.profile_id.clone(),
            instance_id: parent.instance_id.clone(),
            model: parent.model.clone(),
            reasoning_effort: parent.reasoning_effort.clone(),
            status: "idle".into(),
            view_mode: "chat".into(),
            policy: parent.policy.clone(),
            ..Default::default()
        };

        let explicit_msg = message_id.map(str::trim).filter(|s| !s.is_empty());
        let resolved_msg_id = if let Some(mid) = explicit_msg {
            Some(mid.to_string())
        } else if side_chat {
            self.store
                .list_thread_events(parent_id, 0, 500)
                .unwrap_or_default()
                .into_iter()
                .rev()
                .find(|ev| {
                    ev.kind == "assistant_message"
                        && ev.turn > 0
                        && !ev
                            .payload
                            .get("text")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim()
                            .is_empty()
                })
                .map(|ev| ev.id)
        } else {
            return Err(AgentError::InvalidParams("messageId required".into()));
        };

        if let Some(mid) = resolved_msg_id {
            self.store
                .fork_conversation(&mut child, parent_id, &mid)
                .map_err(|e| AgentError::InvalidParams(e.to_string()))?;
            if side_chat {
                child.side_chat_parent_id = parent.id.clone();
                if let Some(t) = title_override.map(str::trim).filter(|s| !s.is_empty()) {
                    child.title = t.to_string();
                } else {
                    child.title = format!("Side Chat · {}", parent.title);
                }
                self.store.upsert_thread(child.clone())?;
            }
        } else {
            let now = Utc::now().to_rfc3339();
            child.created_at = now.clone();
            child.updated_at = now;
            self.store.upsert_thread(child.clone())?;
        }

        self.publish_thread_updated(&child);
        Ok(child)
    }

    /// Promotes a Side Chat thread into a primary sidebar thread by clearing `side_chat_parent_id`.
    pub fn promote_side_chat(&self, thread_id: &str) -> AgentResult<Thread> {
        let mut th = self.get_thread(thread_id)?;
        if !th.side_chat_parent_id.is_empty() {
            th.side_chat_parent_id.clear();
            if let Some(stripped) = th.title.strip_prefix("Side Chat · ") {
                th.title = format!("↳ {stripped}");
            }
            th.updated_at = Utc::now().to_rfc3339();
            self.store.upsert_thread(th.clone())?;
            self.publish_thread_updated(&th);
        }
        Ok(th)
    }

    /// One-way escape hatch: cancels any active structured turn to release CLI rollout
    /// locks and opens an independent workspace PTY running `codex resume` / `claude --resume`
    /// (or interactive CLI / workspace shell) without mutating the thread into a dual view.
    pub fn handoff_to_terminal(
        &self,
        thread_id: &str,
    ) -> AgentResult<(rover_protocol::PtySession, String)> {
        let mut th = self.get_thread(thread_id)?;
        if self.is_thread_running(&th.id) {
            let _ = self.cancel_turn(&th.id);
        }
        let wt = self.resolve_worktree_or_virtual(&th)?;
        let (effective_overrides, instance_env) = self.resolve_thread_instance_runtime(&th);
        let (command, args, display_cmd) = match th.provider.as_str() {
            "codex" => {
                let bin = resolve_provider_binary("codex", "codex", &effective_overrides)
                    .path
                    .unwrap_or_else(|| "codex".to_string());
                if !th.codex_thread_id.is_empty() {
                    let display = format!("codex resume {}", th.codex_thread_id);
                    (
                        bin,
                        vec!["resume".to_string(), th.codex_thread_id.clone()],
                        display,
                    )
                } else {
                    (bin, Vec::new(), "codex".to_string())
                }
            }
            "claude_code" => {
                let bin = resolve_provider_binary("claude_code", "claude", &effective_overrides)
                    .path
                    .unwrap_or_else(|| "claude".to_string());
                if !th.claude_session_id.is_empty() {
                    let display = format!("claude --resume {}", th.claude_session_id);
                    (
                        bin,
                        vec!["--resume".to_string(), th.claude_session_id.clone()],
                        display,
                    )
                } else {
                    (bin, Vec::new(), "claude".to_string())
                }
            }
            "opencode" => {
                let bin = resolve_provider_binary("opencode", "opencode", &effective_overrides)
                    .path
                    .unwrap_or_else(|| "opencode".to_string());
                (bin, Vec::new(), "opencode".to_string())
            }
            "gemini_cli" | "gemini" => {
                let bin = resolve_provider_binary("gemini_cli", "gemini", &effective_overrides)
                    .path
                    .unwrap_or_else(|| "gemini".to_string());
                (bin, Vec::new(), "gemini".to_string())
            }
            _ => (String::new(), Vec::new(), "shell".to_string()),
        };

        let mut env = instance_env;
        env.insert(
            "PATH".into(),
            rover_platform::cli_env::child_path_for_binary(
                (!command.is_empty()).then_some(command.as_str()),
                false,
            ),
        );
        env.insert("PRISM_ROVER_THREAD_ID".into(), th.id.clone());
        env.insert("PRISM_ROVER_WORKTREE_ID".into(), wt.id.clone());
        let sess = self
            .pty
            .create(PtyCreateOptions {
                worktree_id: wt.id,
                title: format!("CLI · {} · {}", th.provider, th.title),
                cwd: wt.path,
                shell: command,
                args,
                env,
                ..Default::default()
            })
            .map_err(|e| AgentError::Internal(format!("handoff terminal create failed: {e}")))?;
        let meta = sess.metadata();
        th.status = "idle".to_string();
        th.view_mode = "chat".to_string();
        th.pty_session_id.clear();
        th.updated_at = Utc::now().to_rfc3339();
        self.store.upsert_thread(th.clone())?;
        self.emit_thread_event(
            &th.id,
            th.turn_count,
            "handoff",
            json!({
                "fromProvider": th.provider,
                "toProvider": "terminal",
                "summary": format!("Handed off to independent workspace terminal ({display_cmd}, session {})", meta.id),
            }),
        );
        self.publish_thread_updated(&th);
        Ok((meta, display_cmd))
    }

    /// Dispatches a user prompt asynchronously (non-blocking RPC return so live events stream cleanly).
    pub async fn prompt(self: &Arc<Self>, opts: PromptOptions) -> AgentResult<Thread> {
        self.prompt_once(opts, None)
    }

    pub fn prompt_once(
        self: &Arc<Self>,
        opts: PromptOptions,
        request_id: Option<&str>,
    ) -> AgentResult<Thread> {
        if opts.text.trim().is_empty() {
            return Err(AgentError::InvalidParams("prompt text is required".into()));
        }
        if let Err(lock_msg) = self.peer_handoff.check_writable(&opts.thread_id) {
            return Err(AgentError::InvalidParams(lock_msg));
        }
        let _admission = self.admission.lock().expect("turn admission poisoned");
        let mut th = self.get_thread(&opts.thread_id)?;
        let payload = json!({
            "text":opts.text, "mode":opts.mode, "triggerProvenance":opts.trigger_provenance,
            "attachments":opts.attachments, "requestId":request_id,
        });
        if let Some(id) = request_id {
            if id.is_empty() || id.len() > 128 {
                return Err(AgentError::InvalidParams("invalid request ID".into()));
            }
            if let Some(saved) = self.store.accepted_prompt(&th.id, id)? {
                if saved != payload {
                    return Err(AgentError::InvalidParams("request ID already used".into()));
                }
                return Ok(th);
            }
        }
        if self.is_thread_running(&th.id) {
            return Err(AgentError::InvalidParams(
                "thread already has an active turn; cancel or queue instead".into(),
            ));
        }
        let cfg_snap = self.cfg.lock().expect("cfg lock poisoned").clone();
        if cfg_snap.telemetry.pause_on_budget_exceeded
            && check_daily_budget_exceeded(&self.store, cfg_snap.telemetry.daily_budget_usd)
        {
            let msg = "daily USD budget exceeded; raise limit in Telemetry & Policy settings to continue";
            th.status = "blocked".to_string();
            th.updated_at = Utc::now().to_rfc3339();
            let _ = self.store.upsert_thread(th.clone());
            self.emit_thread_event(&th.id, th.turn_count, "error", json!({ "message": msg }));
            self.publish_thread_updated(&th);
            self.bus.publish_ephemeral(
                rover_protocol::EVENT_NODE_ALERT,
                &json!({
                    "alert": {
                        "id": format!("al_{}", rand_hex(5)),
                        "nodeId": cfg_snap.node_id,
                        "severity": "warning",
                        "title": "Daily Budget Limit Reached",
                        "message": msg,
                        "threadId": th.id,
                        "createdAt": Utc::now().to_rfc3339(),
                    }
                }),
            );
            return Err(AgentError::BudgetExceeded(msg.into()));
        }

        th.turn_count += 1;
        let turn = th.turn_count;
        if th.title.starts_with("New ") {
            let short: String = opts.text.trim().chars().take(60).collect();
            if !short.is_empty() {
                th.title = short;
            }
        }
        th.status = "working".to_string();
        th.updated_at = Utc::now().to_rfc3339();
        // No reader may repair working -> idle between the commit and task registration.
        let mut tasks = self.running_tasks.lock().expect("tasks lock poisoned");
        self.bus
            .publish_with_thread(
                &format!("thread:{}", th.id),
                EVENT_THREAD_EVENT,
                &ThreadEventNotification {
                    event: ThreadEvent {
                        id: format!("tev_{}", rand_hex(8)),
                        event_id: 0,
                        thread_id: th.id.clone(),
                        turn,
                        kind: "user_message".into(),
                        timestamp: th.updated_at.clone(),
                        payload,
                    },
                },
                Some(th.clone()),
            )
            .map_err(AgentError::Internal)?;
        self.publish_thread_updated(&th);

        let this = self.clone();
        let tid = th.id.clone();
        let mcp_ctx_prefix = self.mcp_apps.format_prompt_context(&th.id);
        let prompt_text = if mcp_ctx_prefix.is_empty() {
            opts.text.clone()
        } else {
            format!("{mcp_ctx_prefix}{}", opts.text)
        };
        let attachments = opts.attachments.clone();

        self.active_turns.fetch_add(1, Ordering::AcqRel);
        let guard = ActiveTurnGuard {
            manager: self.clone(),
            thread_id: tid.clone(),
        };
        let handle = tokio::spawn(async move {
            let _guard = guard;
            this.execute_turn(&tid, turn, prompt_text, attachments, 0)
                .await;
        });
        tasks.insert(th.id.clone(), handle.abort_handle());
        Ok(th)
    }

    pub async fn cancel_and_wait(&self, thread_id: &str) -> AgentResult<bool> {
        let Some(handle) = self.abort_turn(thread_id) else {
            return Ok(false);
        };
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !handle.is_finished() {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .map_err(|_| AgentError::Internal("turn still stopping".into()))?;
        Ok(true)
    }

    pub fn cancel_turn(&self, thread_id: &str) -> AgentResult<bool> {
        Ok(self.abort_turn(thread_id).is_some())
    }

    fn abort_turn(&self, thread_id: &str) -> Option<tokio::task::AbortHandle> {
        let _admission = self.admission.lock().expect("turn admission poisoned");
        // Only the owning guard releases the slot, after the future is dropped.
        let handle = self
            .running_tasks
            .lock()
            .expect("tasks lock poisoned")
            .get(thread_id)
            .cloned();
        if let Some(h) = &handle {
            h.abort();
        }
        self.cancel_waiters(thread_id);
        if let Ok(mut th) = self.get_thread(thread_id) {
            if th.status == "working" || th.status == "blocked" {
                th.status = "idle".to_string();
                th.updated_at = Utc::now().to_rfc3339();
                let _ = self.store.upsert_thread(th.clone());
                self.publish_thread_updated(&th);
            }
        }
        handle
    }

    async fn execute_turn(
        self: &Arc<Self>,
        thread_id: &str,
        turn: i32,
        prompt_text: String,
        attachments: Vec<ContextAttachment>,
        auto_fix_round: i32,
    ) {
        let started = std::time::Instant::now();
        let Ok(mut th) = self.get_thread(thread_id) else {
            return;
        };
        // Ensure any lingering raw_cli PTY on this thread exits cleanly before starting a
        // Chat UI turn so Codex/Claude does not reject with `already has an active writer`.
        if !th.pty_session_id.is_empty() {
            let old_id = std::mem::take(&mut th.pty_session_id);
            th.view_mode = "chat".to_string();
            if let Ok(sess) = self.pty.get(&old_id) {
                let _ = sess.kill();
                let _ = tokio::time::timeout(
                    std::time::Duration::from_millis(1200),
                    sess.wait_done(),
                )
                .await;
            }
            th.updated_at = Utc::now().to_rfc3339();
            let _ = self.store.upsert_thread(th.clone());
            self.publish_thread_updated(&th);
        }
        let Ok(wt) = self.resolve_worktree_or_virtual(&th) else {
            self.fail_thread(&mut th, turn, "worktree not found");
            return;
        };
        let wt_path = Path::new(&wt.path);
        let project_cfg = load_project_config(wt_path).ok().flatten();

        // Enrich prompt with Rover/Bot directives, Global Pinned Memories, attachments, and matched `.prover/memory/` conventions.
        let mut full_prompt = String::new();
        let is_rover_thread = th.id == "rover_main" || th.role_id == "rover";
        if is_rover_thread {
            let repos = self.store.list_repositories().unwrap_or_default();
            let bots = self.store.list_bots().unwrap_or_default();
            let threads = self.store.list_threads("", "").unwrap_or_default();
            let blocked_count = threads.iter().filter(|t| t.status == "blocked").count();
            let repo_names: Vec<String> = repos
                .iter()
                .take(12)
                .map(|r| format!("{} ({})", r.name, r.path))
                .collect();
            full_prompt.push_str(&format!(
                "[Rover Chief-of-Staff Context]\nYou are Rover, the user's cross-project engineering Chief-of-Staff & unified context brain inside PrismRover.\nWorkbench snapshot: {} repos [{}], {} threads ({} blocked), {} saved bots.\nYou can inspect all projects/context freely using read tools (rover_workbench_overview, rover_list_context, rover_search_threads), and propose actions via approval-gated write tools (rover_save_memory, rover_create_schedule, rover_upsert_bot, rover_dispatch_worker).\nIf the user shares a durable preference, workflow rule, or fact worth remembering across projects and you cannot invoke a tool directly, append a fenced ```prover-memory JSON block: {{\"title\":\"...\",\"category\":\"preference|workflow|fact|daily\",\"content\":\"...\",\"pinned\":true}}.\n\n",
                repos.len(),
                repo_names.join(", "),
                threads.len(),
                blocked_count,
                bots.len(),
            ));
        } else if let Some(bot_id) = th.role_id.strip_prefix("bot:") {
            if let Ok(bot) = self.store.get_bot(bot_id) {
                if !bot.system_prompt.trim().is_empty() {
                    full_prompt.push_str(&format!(
                        "[Bot Profile: {}]\n{}\n\n",
                        bot.name,
                        bot.system_prompt.trim()
                    ));
                }
            }
        }
        full_prompt.push_str(&prompt_text);

        if !attachments.is_empty() {
            full_prompt.push_str("\n\nAttached context:\n");
            for a in &attachments {
                full_prompt.push_str(&format!(
                    "- [{}] {} ({})\n{}\n",
                    a.kind, a.label, a.path, a.snippet
                ));
            }
        }
        if let Ok(global_mems) = self.store.list_global_memories() {
            let pinned_global: Vec<_> = global_mems.into_iter().filter(|m| m.pinned).take(6).collect();
            if !pinned_global.is_empty() {
                full_prompt.push_str("\n\nGlobal Personal Memory (Rover Unified Context):\n");
                for m in pinned_global {
                    full_prompt.push_str(&format!("- [{}] **{}**: {}\n", m.category, m.title, m.content));
                }
            }
        }
        if wt.git_enabled() {
            if let Ok(mems) = load_repo_memories_from_disk(wt_path, &th.repo_id) {
                let att_paths: Vec<String> = attachments
                    .iter()
                    .filter(|a| !a.path.is_empty())
                    .map(|a| a.path.clone())
                    .collect();
                let matched = match_memories_for_paths(&mems, &att_paths);
                if !matched.is_empty() {
                    full_prompt.push_str("\n\nRepository Memory (conventions & pitfalls):\n");
                    for m in matched.into_iter().take(5) {
                        full_prompt.push_str(&format!("- **{}**: {}\n", m.title, m.content));
                    }
                }
            }
        }

        let last_activity_sec = Arc::new(std::sync::atomic::AtomicU64::new(
            Utc::now().timestamp().max(0) as u64,
        ));
        let touch_activity = |atom: &Arc<std::sync::atomic::AtomicU64>| {
            atom.store(
                Utc::now().timestamp().max(0) as u64,
                Ordering::Relaxed,
            );
        };

        let bus_delta = self.bus.clone();
        let tid_delta = th.id.clone();
        let stream_msg_id = format!("stream_{}_{}", th.id, turn);
        let msg_id_delta = stream_msg_id.clone();
        let act_delta = last_activity_sec.clone();
        let on_delta: EmitDeltaFn = Arc::new(move |chunk: &str| {
            if chunk.is_empty() {
                return;
            }
            act_delta.store(Utc::now().timestamp().max(0) as u64, Ordering::Relaxed);
            bus_delta.publish_ephemeral(
                rover_protocol::EVENT_THREAD_EVENT,
                &json!({
                    "event": {
                        "id": format!("delta_{}", rand_hex(6)),
                        "threadId": tid_delta,
                        "turn": turn,
                        "kind": "assistant_delta",
                        "timestamp": Utc::now().to_rfc3339(),
                        "payload": {
                            "messageId": msg_id_delta,
                            "delta": chunk,
                            "done": false,
                        }
                    }
                }),
            );
        });

        let this_tool = self.clone();
        let tid_tool = th.id.clone();
        let act_tool = last_activity_sec.clone();
        let on_tool: EmitToolFn = Arc::new(move |name: &str, args: &Value, output: &str, ok: bool| {
            act_tool.store(Utc::now().timestamp().max(0) as u64, Ordering::Relaxed);
            let call_id = format!("call_{}", rand_hex(6));
            let cmd = args.get("command").and_then(Value::as_str).unwrap_or("");
            let path = args.get("path").and_then(Value::as_str).unwrap_or("");
            let summary = if !cmd.is_empty() {
                cmd.to_string()
            } else if !path.is_empty() {
                path.to_string()
            } else {
                name.to_string()
            };
            this_tool.emit_thread_event(
                &tid_tool,
                turn,
                "tool_call",
                json!({
                    "callId": call_id,
                    "toolName": name,
                    "source": "native",
                    "summary": summary,
                    "command": cmd,
                    "filePath": path,
                    "arguments": args,
                }),
            );
            this_tool.emit_thread_event(
                &tid_tool,
                turn,
                "tool_result",
                json!({
                    "callId": call_id,
                    "ok": ok,
                    "output": output.chars().take(4000).collect::<String>(),
                    "durationMs": 0,
                }),
            );
        });

        let this_perm = self.clone();
        let tid_perm = th.id.clone();
        let wid_perm = th.worktree_id.clone();
        let node_id = self.cfg.lock().expect("cfg lock").node_id.clone();
        let act_perm = last_activity_sec.clone();
        let approve: ApprovalGateFn = Arc::new(move |action_kind, title, command, file_path, desc| {
            let mgr = this_perm.clone();
            let tid = tid_perm.clone();
            let wid = wid_perm.clone();
            let nid = node_id.clone();
            let act = act_perm.clone();
            Box::pin(async move {
                act.store(Utc::now().timestamp().max(0) as u64, Ordering::Relaxed);
                let res = mgr
                    .request_permission(&tid, &wid, &nid, &action_kind, &title, &command, &file_path, &desc)
                    .await;
                act.store(Utc::now().timestamp().max(0) as u64, Ordering::Relaxed);
                res
            })
        });

        // Background 90s silent-stall watchdog (inspired by Orca hang-watchdog).
        // Emits ephemeral `thread.stalled` only while working (never when awaiting user approval).
        struct AbortOnDrop(tokio::task::AbortHandle);
        impl Drop for AbortOnDrop {
            fn drop(&mut self) {
                self.0.abort();
            }
        }
        touch_activity(&last_activity_sec);
        let stall_handle = {
            let act_watch = last_activity_sec.clone();
            let bus_watch = self.bus.clone();
            let store_watch = self.store.clone();
            let tid_watch = th.id.clone();
            tokio::spawn(async move {
                let mut ticker = tokio::time::interval(std::time::Duration::from_secs(15));
                ticker.tick().await;
                loop {
                    ticker.tick().await;
                    let now_sec = Utc::now().timestamp().max(0) as u64;
                    let last = act_watch.load(Ordering::Relaxed);
                    let silent = now_sec.saturating_sub(last);
                    if silent >= 90 {
                        let is_working = store_watch
                            .get_thread(&tid_watch)
                            .map(|t| t.status == "working")
                            .unwrap_or(false);
                        if is_working {
                            bus_watch.publish_ephemeral(
                                rover_protocol::EVENT_THREAD_STALLED,
                                &json!({
                                    "threadId": tid_watch,
                                    "turn": turn,
                                    "silentSec": silent,
                                }),
                            );
                        }
                    }
                }
            })
            .abort_handle()
        };
        let _stall_guard = AbortOnDrop(stall_handle);

        let effective = crate::policy::effective_rules(
            &self.cfg.lock().expect("cfg lock").policy,
            project_cfg.as_ref().and_then(|c| c.policy.as_ref()),
        );
        let rules = Some(&effective);
        let (cli_overrides, instance_env) = self.resolve_thread_instance_runtime(&th);
        let custom_provider = self
            .list_custom_providers()
            .into_iter()
            .find(|p| p.id == th.provider);
        let outcome_res = match th.provider.as_str() {
            "codex" => {
                let history_ev = self.store.recent_conversation(&th.id).unwrap_or_default();
                let fallback = l2_build_structured_summary(&th, &history_ev, None, "");
                run_codex_turn(
                    wt_path,
                    &th.id,
                    &th.worktree_id,
                    &th.model,
                    &th.reasoning_effort,
                    &th.policy,
                    &th.codex_thread_id,
                    &full_prompt,
                    &fallback,
                    &instance_env,
                    cli_overrides.get("codex").map(String::as_str),
                    on_delta.clone(),
                    on_tool.clone(),
                    approve.clone(),
                )
                .await
            }
            "claude_code" => {
                run_claude_turn(
                    wt_path,
                    &th.id,
                    &th.worktree_id,
                    &th.model,
                    &th.policy,
                    &th.claude_session_id,
                    &full_prompt,
                    &instance_env,
                    cli_overrides.get("claude_code").map(String::as_str),
                    on_delta.clone(),
                    on_tool.clone(),
                )
                .await
            }
            "opencode" | "pi" | "cursor" | "gemini" | "gemini_cli" => {
                let (override_key, bin, default_args): (&str, &str, Vec<String>) =
                    match th.provider.as_str() {
                        "opencode" => ("opencode", "opencode", vec!["acp".into()]),
                        "pi" => ("pi", "pi", vec!["--acp".into()]),
                        "cursor" => ("cursor", "cursor-agent", vec!["acp".into()]),
                        _ => ("gemini_cli", "gemini", vec!["--experimental-acp".into()]),
                    };
                run_acp_turn(
                    bin,
                    &default_args,
                    wt_path,
                    &th.id,
                    &th.worktree_id,
                    &full_prompt,
                    &instance_env,
                    cli_overrides.get(override_key).map(String::as_str),
                    on_delta.clone(),
                    on_tool.clone(),
                    approve.clone(),
                )
                .await
            }
            _ if custom_provider.is_some() => {
                let Some(cp) = custom_provider else {
                    unreachable!("guarded by custom_provider.is_some()");
                };
                let mut args = cp.args.clone();
                if !cp.model_flag.is_empty() && !th.model.is_empty() {
                    args.push(cp.model_flag.clone());
                    args.push(th.model.clone());
                }
                run_acp_turn(
                    &cp.command,
                    &args,
                    wt_path,
                    &th.id,
                    &th.worktree_id,
                    &full_prompt,
                    &instance_env,
                    None,
                    on_delta.clone(),
                    on_tool.clone(),
                    approve.clone(),
                )
                .await
            }
            _ => {
                let profile = self
                    .profiles
                    .get_raw(&th.profile_id)
                    .or_else(|| {
                        self.profiles
                            .list()
                            .first()
                            .and_then(|p| self.profiles.get_raw(&p.id))
                    });
                match profile {
                    Some(mut prof) => {
                        if !th.model.trim().is_empty() {
                            prof.model = th.model.trim().to_string();
                        }
                        if prof.model.trim().is_empty() {
                            Err("API profile has no default model; select a model in the picker or configure a default Model ID in Settings -> API Profiles".into())
                        } else {
                            let history = self.build_chat_history(&th, &full_prompt, turn);
                            let auto_hook = self
                                .automation_hook
                                .lock()
                                .expect("automation_hook lock")
                                .clone();
                            let meta_hook = self
                                .meta_hook
                                .lock()
                                .expect("meta_hook lock")
                                .clone();
                            run_api_turn(
                                &prof,
                                &th.id,
                                wt_path,
                                &th.policy,
                                rules,
                                history,
                                turn,
                                on_delta.clone(),
                                on_tool.clone(),
                                approve.clone(),
                                auto_hook,
                                meta_hook,
                            )
                            .await
                        }
                    }
                    None => Err("no API profile configured".into()),
                }
            }
        };

        // Signal end of ephemeral live delta stream before persisting final event/error.
        self.bus.publish_ephemeral(
            rover_protocol::EVENT_THREAD_EVENT,
            &json!({
                "event": {
                    "id": format!("delta_done_{}", rand_hex(5)),
                    "threadId": th.id,
                    "turn": turn,
                    "kind": "assistant_delta",
                    "timestamp": Utc::now().to_rfc3339(),
                    "payload": {
                        "messageId": stream_msg_id,
                        "delta": "",
                        "done": true,
                    }
                }
            }),
        );

        let outcome = match outcome_res {
            Ok(o) => o,
            Err(err_msg) => {
                self.fail_thread(&mut th, turn, &err_msg);
                return;
            }
        };

        if let Some(cid) = outcome.codex_thread_id.clone() {
            th.codex_thread_id = cid;
        }
        if let Some(csid) = outcome.claude_session_id.clone() {
            th.claude_session_id = csid;
        }
        if th.model.is_empty() {
            if let Some(ref eff) = outcome.effective_model {
                th.model = eff.clone();
            }
        }
        if outcome.session_rebuilt {
            self.emit_thread_event(
                &th.id,
                turn,
                "context_rebuilt",
                json!({
                    "reason": "Native session rollout missing; rebuilt from compact PrismRover context",
                }),
            );
        }

        // Handle 429 Quota exhaustion cleanly by marking blocked, passively recording
        // cooldown (zero active OAuth probing), & offering controlled switch options.
        if let Some(qf) = outcome.quota_failure.clone() {
            let mut failover_profile_id: Option<String> = None;
            let mut manual_alternatives: Vec<serde_json::Value> = Vec::new();
            if th.provider == "api" && !th.profile_id.is_empty() {
                let mut hdrs = HashMap::new();
                if !qf.retry_after.trim().is_empty() {
                    hdrs.insert("retry-after".into(), qf.retry_after.clone());
                }
                let _ = self.rate_limits.observe_http_response(
                    &th.profile_id,
                    "api",
                    429,
                    &hdrs,
                );
                if let Some(next_prof) = self
                    .rate_limits
                    .pick_api_failover_profile(&self.profiles, &th.profile_id)
                {
                    failover_profile_id = Some(next_prof.clone());
                    th.profile_id = next_prof;
                }
            } else {
                let target = if th.instance_id.is_empty() {
                    th.provider.as_str()
                } else {
                    th.instance_id.as_str()
                };
                let _ = self
                    .rate_limits
                    .observe_cli_output(target, &th.provider, &qf.reason);
                let all_inst = self.list_provider_instances(&th.provider);
                manual_alternatives = self
                    .rate_limits
                    .manual_cli_alternatives(&all_inst, &th.instance_id, &th.provider)
                    .into_iter()
                    .map(|i| json!({ "id": i.id, "name": i.name, "driver": i.driver }))
                    .collect();
            }
            self.bus.publish_ephemeral(
                rover_protocol::EVENT_RATE_LIMIT_UPDATED,
                &serde_json::to_value(self.rate_limits.status()).unwrap_or_else(|_| json!({})),
            );
            th.status = "blocked".to_string();
            th.updated_at = Utc::now().to_rfc3339();
            let _ = self.store.upsert_thread(th.clone());
            self.emit_thread_event(
                &th.id,
                turn,
                "error",
                json!({
                    "message": qf.reason,
                    "quotaExhausted": true,
                    "httpStatus": qf.http_status,
                    "retryAfter": qf.retry_after,
                    "provider": th.provider,
                    "failoverProfileId": failover_profile_id,
                    "manualAlternatives": manual_alternatives,
                }),
            );
            self.publish_thread_updated(&th);
            self.fire_blind_push("quota_exhausted");
            return;
        }

        // Refresh FTS5 AI Vault entry for this thread in the background.
        {
            let idx = self.vault_indexer.clone();
            let tid_idx = th.id.clone();
            tokio::task::spawn_blocking(move || {
                let _ = idx.index_thread(&tid_idx);
            });
        }

        // Persist token / cached-input / USD cost telemetry.
        let usage = make_usage_entry(
            format!("use_{}", rand_hex(6)),
            &th.id,
            &th.repo_id,
            &th.provider,
            &th.model,
            turn,
            outcome.input_tokens,
            outcome.cached_input_tokens,
            outcome.output_tokens,
        );
        let _ = self.store.record_usage(usage.clone());
        th.input_tokens += usage.input_tokens;
        th.cached_input_tokens += usage.cached_input_tokens;
        th.output_tokens += usage.output_tokens;
        th.estimated_cost_usd = Some(th.estimated_cost_usd.unwrap_or(0.0) + usage.estimated_cost_usd);

        // Emit structured assistant message (with Orca-style work summary duration metadata).
        let elapsed_ms = started.elapsed().as_millis() as i64;
        self.emit_thread_event(
            &th.id,
            turn,
            "assistant_message",
            json!({
                "text": outcome.assistant_text,
                "durationMs": elapsed_ms,
                "inputTokens": usage.input_tokens,
                "cachedInputTokens": usage.cached_input_tokens,
                "outputTokens": usage.output_tokens,
                "estimatedCostUsd": usage.estimated_cost_usd,
            }),
        );

        // Detect `!grill-me` structured questions -> surface QuestionRequest card!
        let questions = parse_grill_me_questions(&outcome.assistant_text);
        if !questions.is_empty() {
            let _ = self.create_question_card(&th, "Clarifying questions", questions);
        }

        // Persist optional `prover-memory` blocks emitted by Rover into Unified Global Memory.
        if is_rover_thread {
            let captured = parse_rover_memories(&outcome.assistant_text);
            let mem_dir = self.rover_memory_dir();
            for (title, category, content, pinned) in captured {
                let id = format!("gmem_{}", rand_hex(6));
                let entry = GlobalMemoryEntry {
                    id: id.clone(),
                    title,
                    category,
                    content,
                    pinned,
                    source: "rover".to_string(),
                    updated_at: Utc::now().to_rfc3339(),
                };
                if self.store.upsert_global_memory(entry.clone()).is_ok() {
                    let md = format!(
                        "# {}\n\n- category: {}\n- pinned: {}\n- source: {}\n- updatedAt: {}\n\n{}\n",
                        entry.title, entry.category, entry.pinned, entry.source, entry.updated_at, entry.content
                    );
                    let _ = rover_crypto::atomic::replace(&mem_dir.join(format!("{id}.md")), md.as_bytes());
                }
            }
        }

        // Create hidden per-turn Git checkpoint (only on git-enabled worktrees).
        if wt.git_enabled() {
            if let Ok(cp) = self
                .git
                .create_checkpoint(&th.id, &wt.id, turn, &format!("Turn {turn}"))
                .await
            {
                if !cp.id.is_empty() {
                    th.additions = cp.additions;
                    th.deletions = cp.deletions;
                    self.emit_thread_event(
                        &th.id,
                        turn,
                        "checkpoint",
                        json!({ "checkpoint": cp }),
                    );
                }
            }

            // Optional post-turn Verification Gates from prover.yaml (+ bounded Auto-Fix loop)!
            if let Some(mut verification) = project_cfg.and_then(|c| c.verification) {
                verification.max_auto_fix_rounds = verification.max_auto_fix_rounds.clamp(0, 3);
                let ver_cfg = &verification;
                if ver_cfg.run_after_turn && !ver_cfg.checks.is_empty() {
                    if let Err(reason) = approve_verification(&th.policy, &effective, ver_cfg, &approve).await {
                        self.emit_thread_event(&th.id, turn, "verification_skipped", json!({ "reason": reason }));
                    } else if let Ok(rep) = run_verification_gates(
                        wt_path,
                        &wt.id,
                        &th.id,
                        turn,
                        auto_fix_round,
                        ver_cfg,
                    )
                    .await
                    {
                        let _ = self.store.save_verification_report(rep.clone());
                        let _ = self.bus.publish_durable(
                            &format!("thread:{}", th.id),
                            EVENT_VERIFICATION_UPDATED,
                            &rep,
                        );
                        if !rep.passed {
                            let fix_prompt = format_verification_failure_prompt(&rep);
                            self.emit_thread_event(
                                &th.id,
                                turn,
                                "verification_failed",
                                json!({ "report": rep, "suggestedPrompt": fix_prompt }),
                            );
                            if ver_cfg.max_auto_fix_rounds > 0
                                && auto_fix_round < ver_cfg.max_auto_fix_rounds
                            {
                                let next_round = auto_fix_round + 1;
                                let next_turn = th.turn_count + 1;
                                th.turn_count = next_turn;
                                th.updated_at = Utc::now().to_rfc3339();
                                let _ = self.store.upsert_thread(th.clone());
                                self.emit_thread_event(
                                    &th.id,
                                    next_turn,
                                    "user_message",
                                    json!({
                                        "text": fix_prompt,
                                        "mode": "auto_fix",
                                        "triggerProvenance": format!("Verification Auto-Fix (attempt {next_round}/{})", ver_cfg.max_auto_fix_rounds),
                                    }),
                                );
                                Box::pin(self.execute_turn(
                                    thread_id,
                                    next_turn,
                                    fix_prompt,
                                    Vec::new(),
                                    next_round,
                                ))
                                .await;
                                return;
                            }
                        }
                    }
                }
            }
        }

        th.status = "idle".to_string();
        th.updated_at = Utc::now().to_rfc3339();
        let _ = self.store.upsert_thread(th.clone());
        self.publish_thread_updated(&th);
    }

    /// Manually or automatically compacts a thread's context using the L1/L2 cascade:
    /// optional Compaction API Profile -> deterministic zero-config structured fallback.
    pub async fn compact_context(
        &self,
        thread_id: &str,
        reason: &str,
    ) -> AgentResult<ContextCompactionRecord> {
        let th = self.get_thread(thread_id)?;
        let events = self.store.list_thread_events(thread_id, 0, 500)?;
        let before_tokens: i64 = events
            .iter()
            .map(|e| estimate_tokens(&e.payload.to_string()))
            .sum();

        let checkpoints = self.store.list_checkpoints(thread_id).unwrap_or_default();
        let latest_cp = checkpoints.last();
        let diff_summary = self
            .git
            .diff(DiffOptions {
                worktree_id: th.worktree_id.clone(),
                ..Default::default()
            })
            .await
            .map(|d| {
                d.files
                    .iter()
                    .map(|f| format!("{} (+{} -{})", f.path, f.additions, f.deletions))
                    .collect::<Vec<_>>()
                    .join(", ")
            })
            .unwrap_or_default();

        let compaction_profile_id = self
            .cfg
            .lock()
            .expect("cfg lock")
            .telemetry
            .compaction_profile_id
            .clone();

        let (strategy, summary_md) = if let Some(prof) = (!compaction_profile_id.is_empty())
            .then(|| self.profiles.get_raw(&compaction_profile_id))
            .flatten()
        {
            let transcript = l2_build_structured_summary(&th, &events, latest_cp, &diff_summary);
            match run_llm_compaction(&prof, &transcript).await {
                Ok(llm_md) if !llm_md.trim().is_empty() => ("l2_llm_summary", llm_md),
                _ => ("l2_structured_fallback", transcript),
            }
        } else {
            (
                "l2_structured_fallback",
                l2_build_structured_summary(&th, &events, latest_cp, &diff_summary),
            )
        };

        let after_tokens = estimate_tokens(&summary_md);
        let rec = make_compaction_record(
            format!("cmp_{}", rand_hex(6)),
            thread_id,
            th.turn_count,
            strategy,
            if reason.is_empty() { "manual" } else { reason },
            before_tokens,
            after_tokens,
            summary_md,
        );
        self.store.save_compaction(rec.clone())?;
        self.emit_thread_event(
            thread_id,
            th.turn_count,
            "context_compacted",
            serde_json::to_value(&rec).unwrap_or_else(|_| json!({})),
        );
        let _ = self.bus.publish_durable(
            &format!("thread:{thread_id}"),
            EVENT_CONTEXT_COMPACTED,
            &rec,
        );
        Ok(rec)
    }

    pub fn context_status(&self, thread_id: &str) -> AgentResult<ContextStatus> {
        let th = self.get_thread(thread_id)?;
        let events = self.store.list_thread_events(thread_id, 0, 500)?;
        let est: i64 = events
            .iter()
            .map(|e| estimate_tokens(&e.payload.to_string()))
            .sum();
        let window = self
            .profiles
            .get_raw(&th.profile_id)
            .map(|p| p.context_window as i64)
            .unwrap_or(200_000);
        let compactions = self.store.list_compactions(thread_id).unwrap_or_default();
        Ok(ContextStatus {
            thread_id: th.id,
            provider: th.provider,
            estimated_tokens: est,
            context_window: window,
            usage_ratio: (est as f64 / window.max(1) as f64).min(1.0),
            native_session_bound: !th.codex_thread_id.is_empty() || !th.claude_session_id.is_empty(),
            compactions_count: compactions.len(),
            cached_input_tokens: th.cached_input_tokens,
        })
    }

    /// Switches provider, model, reasoning effort, or role mid-worktree while preserving
    /// native session state when staying on the same provider or carrying compact handoff
    /// context when changing providers.
    pub async fn handoff(&self, opts: HandoffOptions) -> AgentResult<Thread> {
        let mut th = self.get_thread(&opts.thread_id)?;
        let from_provider = th.provider.clone();
        let next_provider = if opts.to_provider.trim().is_empty() {
            from_provider.clone()
        } else {
            opts.to_provider.trim().to_string()
        };
        let provider_changed = next_provider != from_provider;

        if provider_changed {
            let wt = self.resolve_worktree_or_virtual(&th)?;
            let recent = self.store.recent_conversation(&th.id)?;
            let cps = self.store.list_checkpoints(&th.id).unwrap_or_default();
            let summary = build_handoff_summary(
                &th,
                &wt.name,
                &wt.branch,
                &wt.path,
                &recent,
                cps.last(),
                "",
                &next_provider,
                &opts.instructions,
                None,
            );
            if !th.pty_session_id.is_empty() {
                let _ = self.pty.kill(&th.pty_session_id);
                th.pty_session_id.clear();
                th.view_mode = "chat".to_string();
            }
            th.provider = next_provider;
            th.model = opts
                .to_model
                .as_deref()
                .unwrap_or("")
                .trim()
                .to_string();
            th.profile_id = opts
                .to_profile_id
                .as_deref()
                .unwrap_or("")
                .trim()
                .to_string();
            th.instance_id = opts
                .to_instance_id
                .as_deref()
                .unwrap_or("")
                .trim()
                .to_string();
            th.reasoning_effort = opts
                .to_reasoning_effort
                .as_deref()
                .unwrap_or("")
                .trim()
                .to_string();
            if let Some(rid) = opts.to_role_id {
                th.role_id = rid.trim().to_string();
            }
            th.codex_thread_id.clear();
            th.claude_session_id.clear();
            th.status = "idle".to_string();
            th.updated_at = Utc::now().to_rfc3339();
            self.store.upsert_thread(th.clone())?;

            self.emit_thread_event(
                &th.id,
                th.turn_count,
                "handoff",
                json!({
                    "fromProvider": from_provider,
                    "toProvider": th.provider,
                    "toModel": th.model,
                    "toProfileId": th.profile_id,
                    "toInstanceId": th.instance_id,
                    "toReasoningEffort": th.reasoning_effort,
                    "summary": summary,
                }),
            );
            self.publish_thread_updated(&th);
            return Ok(th);
        }

        // Same provider: update model / profile / instance / reasoning effort / role cleanly.
        // Switching to a different named CLI instance resets native CLI thread binding
        // because each instance may isolate CODEX_HOME / CLAUDE_CONFIG_DIR.
        if let Some(iid) = opts.to_instance_id {
            let trimmed = iid.trim().to_string();
            if trimmed != th.instance_id {
                th.instance_id = trimmed;
                th.codex_thread_id.clear();
                th.claude_session_id.clear();
            }
        }
        th.model = opts
            .to_model
            .as_deref()
            .unwrap_or("")
            .trim()
            .to_string();
        if let Some(pid) = opts.to_profile_id {
            th.profile_id = pid.trim().to_string();
        } else if th.provider == "api" {
            th.profile_id.clear();
        }
        th.reasoning_effort = opts
            .to_reasoning_effort
            .as_deref()
            .unwrap_or("")
            .trim()
            .to_string();
        if let Some(rid) = opts.to_role_id {
            th.role_id = rid.trim().to_string();
        }
        th.updated_at = Utc::now().to_rfc3339();
        self.store.upsert_thread(th.clone())?;
        self.publish_thread_updated(&th);
        Ok(th)
    }

    /// Sends inline Diff review comments back to the thread as a structured prompt.
    pub async fn send_inline_comments(
        self: &Arc<Self>,
        thread_id: &str,
        comments: Vec<InlineCommentInput>,
    ) -> AgentResult<Thread> {
        if comments.is_empty() {
            return Err(AgentError::InvalidParams("at least one inline comment is required".into()));
        }
        let mut body = String::from("Please address the following inline code review comments:\n\n");
        let mut atts = Vec::new();
        for c in comments {
            body.push_str(&format!(
                "- `{}:{}-{}`: {}\n",
                c.file_path, c.line_start, c.line_end, c.comment
            ));
            atts.push(ContextAttachment {
                kind: "diff_comment".to_string(),
                label: format!("{}:{}", c.file_path, c.line_start),
                path: c.file_path,
                line_start: c.line_start,
                line_end: c.line_end,
                snippet: c.code_snippet,
                content: c.comment,
                ..Default::default()
            });
        }
        self.prompt(PromptOptions {
            thread_id: thread_id.to_string(),
            text: body,
            mode: "review".to_string(),
            trigger_provenance: "Inline Diff Review".to_string(),
            attachments: atts,
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn request_permission(
        &self,
        thread_id: &str,
        worktree_id: &str,
        node_id: &str,
        action_kind: &str,
        title: &str,
        command: &str,
        file_path: &str,
        description: &str,
    ) -> Result<(), String> {
        let scope_key = if action_kind == "verification" {
            format!("{thread_id}:verification:{worktree_id}:{description}:{command}")
        } else {
            format!("{thread_id}:{action_kind}")
        };
        if self
            .always_allowed
            .lock()
            .expect("always_allowed poisoned")
            .contains(&scope_key)
        {
            return Ok(());
        }

        let req = PermissionRequest {
            id: format!("perm_{}", rand_hex(6)),
            thread_id: thread_id.to_string(),
            worktree_id: worktree_id.to_string(),
            node_id: node_id.to_string(),
            action_kind: action_kind.to_string(),
            title: title.to_string(),
            description: description.to_string(),
            command: command.to_string(),
            file_path: file_path.to_string(),
            source: "native".to_string(),
            status: "pending".to_string(),
            created_at: Utc::now().to_rfc3339(),
            ..Default::default()
        };
        let (tx, rx) = oneshot::channel();
        {
            // Do not expose a resolvable request before registering its receiver.
            let mut waiters = self.pending_perms.lock().expect("pending_perms poisoned");
            self.store.upsert_permission(req.clone()).map_err(|e| e.to_string())?;
            waiters.insert(req.id.clone(), PendingPermWaiter { tx });
        }
        if let Ok(mut th) = self.get_thread(thread_id) {
            th.status = "blocked".to_string();
            let _ = self.store.upsert_thread(th.clone());
            self.publish_thread_updated(&th);
        }

        let _ = self.bus.publish_durable(
            &format!("thread:{thread_id}"),
            EVENT_PERMISSION_REQUESTED,
            &json!({ "permission": req }),
        );
        self.fire_blind_push("approval_waiting");

        let (decision, reason) = rx.await.unwrap_or((DECISION_DENY.to_string(), "cancelled".into()));
        if decision == DECISION_ALLOW_ALWAYS {
            self.always_allowed
                .lock()
                .expect("always_allowed poisoned")
                .insert(scope_key);
        }
        if let Ok(mut th) = self.get_thread(thread_id) {
            th.status = "working".to_string();
            let _ = self.store.upsert_thread(th.clone());
            self.publish_thread_updated(&th);
        }
        if decision == DECISION_ALLOW_ONCE || decision == DECISION_ALLOW_ALWAYS {
            Ok(())
        } else {
            Err(if reason.is_empty() {
                "denied by user".to_string()
            } else {
                reason
            })
        }
    }

    fn cancel_waiters(&self, thread_id: &str) {
        for q in self
            .list_pending_questions()
            .into_iter()
            .filter(|q| q.thread_id == thread_id)
        {
            self.end_question(&q.id, "cancelled");
        }
        if let Ok(perms) = self.store.list_permissions(thread_id, "pending") {
            for p in perms.into_iter().filter(|p| p.thread_id == thread_id) {
                let _ = self.resolve_permission(&p.id, DECISION_DENY, "cancelled");
            }
        }
    }

    fn end_question(&self, id: &str, status: &str) {
        if let Some(mut w) = self
            .pending_questions
            .lock()
            .expect("pending_questions poisoned")
            .remove(id)
        {
            w.req.status = status.into();
            w.req.answered_at = Utc::now().to_rfc3339();
            let _ = self.bus.publish_durable(
                &format!("thread:{}", w.req.thread_id),
                EVENT_QUESTION_RESOLVED,
                &json!({"question":w.req}),
            );
        }
    }

    pub fn resolve_permission(
        &self,
        permission_id: &str,
        decision: &str,
        reason: &str,
    ) -> AgentResult<PermissionRequest> {
        if !matches!(
            decision,
            DECISION_DENY | DECISION_ALLOW_ONCE | DECISION_ALLOW_ALWAYS
        ) {
            return Err(AgentError::InvalidParams(
                "unknown permission decision".into(),
            ));
        }
        let mut waiters = self.pending_perms.lock().expect("pending_perms poisoned");
        let perms = self.store.list_permissions("", "pending")?;
        let mut perm = perms
            .into_iter()
            .find(|p| p.id == permission_id)
            .ok_or_else(|| AgentError::NotFound(format!("pending permission {permission_id}")))?;
        perm.status = if decision == DECISION_DENY {
            "denied".to_string()
        } else {
            "approved".to_string()
        };
        perm.decision = decision.to_string();
        perm.reason = reason.to_string();
        perm.resolved_at = Utc::now().to_rfc3339();
        self.store.upsert_permission(perm.clone())?;

        if let Some(waiter) = waiters.remove(permission_id) {
            let _ = waiter.tx.send((decision.to_string(), reason.to_string()));
        }
        let _ = self.bus.publish_durable(
            &format!("thread:{}", perm.thread_id),
            EVENT_PERMISSION_RESOLVED,
            &json!({ "permission": perm }),
        );
        Ok(perm)
    }

    pub fn create_question_card(
        &self,
        th: &Thread,
        title: &str,
        questions: Vec<QuestionItem>,
    ) -> QuestionRequest {
        let total = questions.len() as i32;
        let q = QuestionRequest {
            id: format!("q_{}", rand_hex(6)),
            thread_id: th.id.clone(),
            worktree_id: th.worktree_id.clone(),
            node_id: self.cfg.lock().expect("cfg lock").node_id.clone(),
            source: "grill_me".to_string(),
            title: title.to_string(),
            step_index: 0,
            total_steps: total,
            questions,
            status: "pending".to_string(),
            answers: HashMap::new(),
            created_at: Utc::now().to_rfc3339(),
            answered_at: String::new(),
        };
        self.pending_questions
            .lock()
            .expect("pending_questions poisoned")
            .insert(
                q.id.clone(),
                PendingQuestionWaiter {
                    req: q.clone(),
                    tx: None,
                },
            );
        let _ = self.bus.publish_durable(
            &format!("thread:{}", th.id),
            EVENT_QUESTION_REQUESTED,
            &json!({ "question": q }),
        );
        self.fire_blind_push("approval_waiting");
        q
    }

    /// Creates a structured QuestionRequest card (via `prover mcp` `ask_user_question`)
    /// and awaits the user's answer (up to 5 minutes).
    pub async fn ask_question_and_wait(
        &self,
        thread_id: &str,
        title: &str,
        questions: Vec<QuestionItem>,
    ) -> AgentResult<HashMap<String, Vec<String>>> {
        let th = self.get_thread(thread_id)?;
        let total = questions.len() as i32;
        let q = QuestionRequest {
            id: format!("q_{}", rand_hex(6)),
            thread_id: th.id.clone(),
            worktree_id: th.worktree_id.clone(),
            node_id: self.cfg.lock().expect("cfg lock").node_id.clone(),
            source: "mcp".to_string(),
            title: title.to_string(),
            step_index: 0,
            total_steps: total,
            questions,
            status: "pending".to_string(),
            answers: HashMap::new(),
            created_at: Utc::now().to_rfc3339(),
            answered_at: String::new(),
        };
        let (tx, rx) = oneshot::channel();
        self.pending_questions
            .lock()
            .expect("pending_questions poisoned")
            .insert(
                q.id.clone(),
                PendingQuestionWaiter {
                    req: q.clone(),
                    tx: Some(tx),
                },
            );
        let _ = self.bus.publish_durable(
            &format!("thread:{}", th.id),
            EVENT_QUESTION_REQUESTED,
            &json!({ "question": q }),
        );
        self.fire_blind_push("approval_waiting");
        match tokio::time::timeout(std::time::Duration::from_secs(300), rx).await {
            Ok(Ok(answers)) => Ok(answers),
            _ => {
                self.end_question(&q.id, "timed_out");
                Err(AgentError::Internal(
                    "question timed out or cancelled".into(),
                ))
            }
        }
    }

    /// Public approval entry point used by `prover mcp` (`request_approval` for Claude Code
    /// `--permission-prompt-tool` or external automation gates).
    #[allow(clippy::too_many_arguments)]
    pub async fn request_external_approval(
        &self,
        thread_id: &str,
        action_kind: &str,
        title: &str,
        command: &str,
        file_path: &str,
        description: &str,
    ) -> (bool, String) {
        let wid = self
            .store
            .get_thread(thread_id)
            .map(|t| t.worktree_id)
            .unwrap_or_default();
        let node_id = self.cfg.lock().expect("cfg lock").node_id.clone();
        match self
            .request_permission(
                thread_id,
                &wid,
                &node_id,
                action_kind,
                title,
                command,
                file_path,
                description,
            )
            .await
        {
            Ok(()) => (true, "approved".to_string()),
            Err(why) => (false, why),
        }
    }

    pub fn list_pending_questions(&self) -> Vec<QuestionRequest> {
        self.pending_questions
            .lock()
            .expect("pending_questions poisoned")
            .values()
            .map(|w| w.req.clone())
            .collect()
    }

    pub fn answer_question(
        &self,
        question_id: &str,
        answers: HashMap<String, Vec<String>>,
    ) -> AgentResult<QuestionRequest> {
        let mut waiter = self
            .pending_questions
            .lock()
            .expect("pending_questions poisoned")
            .remove(question_id)
            .ok_or_else(|| AgentError::NotFound(format!("question {question_id}")))?;
        waiter.req.status = "answered".to_string();
        waiter.req.answers = answers.clone();
        waiter.req.answered_at = Utc::now().to_rfc3339();
        if let Some(tx) = waiter.tx.take() {
            let _ = tx.send(answers);
        }
        let _ = self.bus.publish_durable(
            &format!("thread:{}", waiter.req.thread_id),
            EVENT_QUESTION_RESOLVED,
            &json!({ "question": waiter.req }),
        );
        Ok(waiter.req)
    }

    pub fn restart_thread(&self, thread_id: &str, preserve_summary: bool) -> AgentResult<Thread> {
        let _ = self.cancel_turn(thread_id);
        let mut th = self.store.get_thread(thread_id)?;
        if preserve_summary {
            let events = self.store.list_thread_events(&th.id, 0, 200).unwrap_or_default();
            let summary = l2_build_structured_summary(&th, &events, None, "Session restarted");
            self.emit_thread_event(
                &th.id,
                th.turn_count,
                "context_rebuilt",
                json!({
                    "reason": "Thread restarted with preserved summary",
                    "summaryMarkdown": summary,
                }),
            );
        }
        if !th.pty_session_id.is_empty() {
            let _ = self.pty.kill(&th.pty_session_id);
            th.pty_session_id.clear();
            th.view_mode = "chat".to_string();
        }
        th.codex_thread_id.clear();
        th.claude_session_id.clear();
        th.status = "idle".to_string();
        th.updated_at = Utc::now().to_rfc3339();
        self.store.upsert_thread(th.clone())?;
        self.publish_thread_updated(&th);
        Ok(th)
    }

    pub fn list_custom_providers(&self) -> Vec<CustomProviderConfig> {
        self.store
            .get_meta(CUSTOM_PROVIDERS_META_KEY)
            .ok()
            .and_then(|raw| serde_json::from_str::<Vec<CustomProviderConfig>>(&raw).ok())
            .unwrap_or_default()
    }

    pub fn save_custom_provider(&self, cfg: CustomProviderConfig) -> AgentResult<()> {
        let id = cfg.id.trim().to_string();
        if id.is_empty() || cfg.command.trim().is_empty() {
            return Err(AgentError::InvalidParams("provider id and command are required".into()));
        }
        let mut list = self.list_custom_providers();
        list.retain(|p| p.id != id);
        list.push(cfg);
        let encoded = serde_json::to_string(&list).unwrap_or_else(|_| "[]".into());
        self.store.set_meta(CUSTOM_PROVIDERS_META_KEY, &encoded)?;
        Ok(())
    }

    pub fn delete_custom_provider(&self, id: &str) -> AgentResult<bool> {
        let mut list = self.list_custom_providers();
        let before = list.len();
        list.retain(|p| p.id != id);
        let removed = list.len() != before;
        if removed {
            let encoded = serde_json::to_string(&list).unwrap_or_else(|_| "[]".into());
            self.store.set_meta(CUSTOM_PROVIDERS_META_KEY, &encoded)?;
        }
        Ok(removed)
    }

    pub fn list_cli_overrides(&self) -> HashMap<String, String> {
        self.store
            .get_meta(CLI_OVERRIDES_META_KEY)
            .ok()
            .and_then(|raw| serde_json::from_str::<HashMap<String, String>>(&raw).ok())
            .unwrap_or_default()
    }

    pub fn set_cli_override(
        &self,
        provider_id: &str,
        raw_path: &str,
    ) -> AgentResult<HashMap<String, String>> {
        let pid = provider_id.trim();
        if !BUILTIN_CLI_OVERRIDE_IDS.contains(&pid) {
            return Err(AgentError::InvalidParams(format!(
                "unsupported built-in CLI provider for path override: {pid}"
            )));
        }
        let mut map = self.list_cli_overrides();
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            map.remove(pid);
        } else {
            let expanded = rover_platform::cli_env::expand_tilde(
                trimmed,
                rover_platform::cli_env::home_dir().as_deref(),
            );
            if !rover_platform::cli_env::is_executable_file(&expanded) {
                return Err(AgentError::InvalidParams(format!(
                    "CLI override path is not an executable file: {}",
                    expanded.display()
                )));
            }
            map.insert(pid.to_string(), expanded.to_string_lossy().into_owned());
        }
        let encoded = serde_json::to_string(&map).unwrap_or_else(|_| "{}".into());
        self.store.set_meta(CLI_OVERRIDES_META_KEY, &encoded)?;
        rover_platform::cli_env::invalidate_cache();
        invalidate_model_cache();
        self.publish_providers_updated("cli_override", false, "");
        Ok(map)
    }

    pub fn publish_providers_updated(&self, reason: &str, catalog_only: bool, instance_id: &str) {
        self.bus.publish_ephemeral(
            EVENT_PROVIDERS_UPDATED,
            &json!({
                "reason": reason,
                "catalogOnly": catalog_only,
                "instanceId": instance_id,
                "timestamp": Utc::now().to_rfc3339(),
            }),
        );
    }

    fn resolve_thread_instance_runtime(
        &self,
        th: &Thread,
    ) -> (HashMap<String, String>, HashMap<String, String>) {
        let mut overrides = self.list_cli_overrides();
        let base_env = self.passthrough_env(&th.profile_id);
        let inst_opt = if !th.instance_id.is_empty() {
            self.store.get_provider_instance(&th.instance_id).ok()
        } else {
            let def_id = format!("{}{}", crate::instances::DEFAULT_CLI_INSTANCE_PREFIX, th.provider);
            self.store.get_provider_instance(&def_id).ok()
        };
        if let Some(mut inst) = inst_opt {
            if !inst.binary_override.trim().is_empty() {
                overrides.insert(th.provider.clone(), inst.binary_override.trim().to_string());
            }
            if !self.rate_limits.config().managed_envs_enabled {
                inst.config_home.clear();
            }
            let merged_env = crate::instances::build_instance_env(&inst, &base_env);
            (overrides, merged_env)
        } else {
            (overrides, base_env)
        }
    }

    pub fn list_provider_instances(&self, driver: &str) -> Vec<ProviderInstance> {
        let cli_overrides = self.list_cli_overrides();
        crate::instances::sync_legacy_instances(&self.store, &self.profiles, &cli_overrides);
        self.store.list_provider_instances(driver).unwrap_or_default()
    }

    pub fn upsert_provider_instance(
        &self,
        inst: ProviderInstance,
    ) -> AgentResult<(ProviderInstance, bool)> {
        let (saved, catalog_only) = crate::instances::upsert_instance(&self.store, inst)
            .map_err(AgentError::InvalidParams)?;
        invalidate_model_cache();
        self.publish_providers_updated("instance_upsert", catalog_only, &saved.id);
        Ok((saved, catalog_only))
    }

    pub fn delete_provider_instance(&self, id: &str) -> AgentResult<bool> {
        let deleted = self.store.delete_provider_instance(id)?;
        if deleted {
            invalidate_model_cache();
            self.publish_providers_updated("instance_delete", false, id);
        }
        Ok(deleted)
    }

    pub fn data_dir_path(&self) -> PathBuf {
        PathBuf::from(self.cfg.lock().expect("cfg lock").data_dir.clone())
    }

    pub async fn discover_models_stamped(
        &self,
        provider: &str,
        instance_id: &str,
        force_refresh: bool,
    ) -> crate::providers::ModelCatalogResult {
        let instances = self.list_provider_instances("");
        let profiles_list = self.profiles.list();
        let data_dir = self.data_dir_path();
        let stamp = crate::catalog_cache::compute_input_stamp(
            Some(&data_dir),
            &instances,
            &profiles_list,
            &[],
        );
        let cache_key = format!("{provider}:{instance_id}");
        if !force_refresh {
            if let Some(hit) = crate::catalog_cache::get_stamped_catalog(&cache_key, &stamp) {
                return hit;
            }
        }
        let custom = self.list_custom_providers();
        let mut cli_overrides = self.list_cli_overrides();
        let selected_inst = if !instance_id.is_empty() {
            instances.iter().find(|i| i.id == instance_id).cloned()
        } else {
            None
        };
        if let Some(ref inst) = selected_inst {
            if !inst.binary_override.trim().is_empty() {
                cli_overrides.insert(provider.to_string(), inst.binary_override.trim().to_string());
            }
        }
        let mut catalog = crate::providers::discover_provider_models(
            provider,
            &self.profiles,
            &custom,
            &cli_overrides,
            force_refresh,
        )
        .await;

        if let Some(ref inst) = selected_inst {
            for m in &mut catalog.models {
                if m.instance_id.is_empty() {
                    m.instance_id = inst.id.clone();
                    m.instance_name = inst.name.clone();
                }
            }
            for cm in inst.custom_models.iter().rev() {
                let mid = cm.trim();
                if !mid.is_empty() && !catalog.models.iter().any(|m| m.id == mid) {
                    catalog.models.insert(
                        0,
                        crate::providers::ModelInfo {
                            id: mid.to_string(),
                            name: mid.to_string(),
                            provider: provider.to_string(),
                            instance_id: inst.id.clone(),
                            instance_name: inst.name.clone(),
                            protocol: "cli".to_string(),
                            is_default: inst.default_model == mid,
                            ..Default::default()
                        },
                    );
                }
            }
            if !inst.default_model.trim().is_empty() {
                let def = inst.default_model.trim().to_string();
                if !catalog.models.iter().any(|m| m.id == def) {
                    catalog.models.insert(
                        0,
                        crate::providers::ModelInfo {
                            id: def.clone(),
                            name: def.clone(),
                            provider: provider.to_string(),
                            instance_id: inst.id.clone(),
                            instance_name: inst.name.clone(),
                            protocol: "cli".to_string(),
                            is_default: true,
                            ..Default::default()
                        },
                    );
                }
                catalog.current_model = def;
            }
        }

        crate::catalog_cache::put_stamped_catalog(&cache_key, &stamp, catalog.clone());
        catalog
    }

    pub fn refresh_disk_status_cache(&self, force_refresh: bool) -> Vec<crate::providers::ProviderInfo> {
        let cli_overrides = self.list_cli_overrides();
        let providers = discover_providers_with_overrides(
            &self.product,
            &self.profiles,
            &cli_overrides,
            force_refresh,
        );
        let instances = self.list_provider_instances("");
        let profiles_list = self.profiles.list();
        let data_dir = self.data_dir_path();
        let stamp = crate::catalog_cache::compute_input_stamp(
            Some(&data_dir),
            &instances,
            &profiles_list,
            &[],
        );
        let prev_catalogs = crate::catalog_cache::load_disk_status_cache(&data_dir)
            .map(|c| c.catalogs)
            .unwrap_or_default();
        let _ = crate::catalog_cache::save_disk_status_cache(
            &data_dir,
            &stamp,
            providers.clone(),
            prev_catalogs,
        );
        providers
    }

    /// Runs a comprehensive non-destructive host diagnostics report ("Environment Doctor"):
    /// PATH hydration, built-in CLI availability & auth hints, Git health, and configured
    /// API Profiles / Provider Instances.
    pub fn probe_doctor(&self, refresh: bool) -> DoctorReport {
        if refresh {
            rover_platform::cli_env::invalidate_cache();
            invalidate_model_cache();
        }
        let snap = rover_platform::cli_env::hydrated_env_snapshot(refresh);
        let cli_overrides = self.list_cli_overrides();
        let providers =
            discover_providers_with_overrides(&self.product, &self.profiles, &cli_overrides, false);
        let home = rover_platform::cli_env::home_dir();

        let mut items: Vec<DoctorCheckItem> = Vec::new();

        // 1. PATH hydration check
        let path_ok = snap.checked_dirs_count >= 2;
        items.push(DoctorCheckItem {
            id: "path_hydration".into(),
            category: "path".into(),
            title: "PATH 环境水合".into(),
            status: if path_ok { "ok".into() } else { "warn".into() },
            summary: format!(
                "已聚合 {} 个可执行目录（登录 Shell: {}, {}ms）",
                snap.checked_dirs_count, snap.login_shell_status, snap.login_shell_elapsed_ms
            ),
            detail: format!(
                "Shell: {} · Inherited PATH length: {} chars",
                snap.login_shell_used.as_deref().unwrap_or("system"),
                snap.inherited_path.len()
            ),
            resolved_path: String::new(),
            resolution_source: snap.login_shell_status.clone(),
            fix_action: Some(DoctorFixAction {
                kind: "refresh".into(),
                label: "重新水合探测".into(),
                command: String::new(),
                provider_id: String::new(),
            }),
        });

        // 2. Built-in CLI & Auth hints
        for p in &providers {
            if p.protocol == "api" {
                continue;
            }
            let (auth_hint, auth_ok, login_cmd) = match p.id.as_str() {
                "codex" => {
                    let has_env = std::env::var("OPENAI_API_KEY")
                        .map(|v| !v.trim().is_empty())
                        .unwrap_or(false);
                    let codex_home = std::env::var_os("CODEX_HOME")
                        .filter(|v| !v.is_empty())
                        .map(PathBuf::from)
                        .or_else(|| home.as_ref().map(|h| h.join(".codex")));
                    let has_auth_file = codex_home
                        .as_ref()
                        .map(|d| d.join("auth.json").is_file() || d.join("config.toml").is_file())
                        .unwrap_or(false);
                    if has_env || has_auth_file {
                        ("已检测到本地凭据 / 配置".to_string(), true, "codex login")
                    } else {
                        (
                            "未检测到 ~/.codex/auth.json 或 OPENAI_API_KEY".to_string(),
                            false,
                            "codex login",
                        )
                    }
                }
                "claude_code" => {
                    let has_env = std::env::var("ANTHROPIC_API_KEY")
                        .map(|v| !v.trim().is_empty())
                        .unwrap_or(false);
                    let claude_dir = std::env::var_os("CLAUDE_CONFIG_DIR")
                        .filter(|v| !v.is_empty())
                        .map(PathBuf::from)
                        .or_else(|| home.as_ref().map(|h| h.join(".claude")));
                    let has_creds = claude_dir
                        .as_ref()
                        .map(|d| {
                            d.join(".credentials.json").is_file()
                                || d.join("settings.json").is_file()
                        })
                        .unwrap_or(false)
                        || home
                            .as_ref()
                            .map(|h| h.join(".claude.json").is_file())
                            .unwrap_or(false);
                    if has_env || has_creds {
                        ("已检测到 Claude 本地凭据 / 配置".to_string(), true, "claude login")
                    } else {
                        (
                            "未检测到 Claude 登录凭据或 ANTHROPIC_API_KEY".to_string(),
                            false,
                            "claude login",
                        )
                    }
                }
                _ => ("".to_string(), true, ""),
            };

            let status = if !p.available || !auth_ok {
                "warn"
            } else {
                "ok"
            };

            let summary = if !p.available {
                format!("未找到 `{}` 可执行文件", p.command)
            } else if !auth_hint.is_empty() {
                format!("已就绪 · {auth_hint}")
            } else {
                format!("已就绪（{}）", p.resolution_source)
            };

            let fix_action = if !p.available {
                Some(DoctorFixAction {
                    kind: "set_cli_override".into(),
                    label: "自定义路径".into(),
                    command: String::new(),
                    provider_id: p.id.clone(),
                })
            } else if !auth_ok && !login_cmd.is_empty() {
                Some(DoctorFixAction {
                    kind: "run_terminal".into(),
                    label: format!("在终端运行 `{login_cmd}`"),
                    command: login_cmd.to_string(),
                    provider_id: p.id.clone(),
                })
            } else if !login_cmd.is_empty() {
                Some(DoctorFixAction {
                    kind: "run_terminal".into(),
                    label: format!("重新登录 (`{login_cmd}`)"),
                    command: login_cmd.to_string(),
                    provider_id: p.id.clone(),
                })
            } else {
                None
            };

            items.push(DoctorCheckItem {
                id: format!("cli_{}", p.id),
                category: "cli".into(),
                title: p.label.clone(),
                status: status.into(),
                summary,
                detail: p.probe_diagnostic.clone(),
                resolved_path: p.resolved_path.clone(),
                resolution_source: p.resolution_source.clone(),
                fix_action,
            });
        }

        // 3. Git executable health
        let git_res = rover_platform::cli_env::resolve_binary("git", None, false);
        let git_ver = git_res.path.as_deref().and_then(|bin| {
            std::process::Command::new(bin)
                .arg("--version")
                .output()
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        });
        items.push(DoctorCheckItem {
            id: "git_health".into(),
            category: "git".into(),
            title: "Git & Worktree 引擎".into(),
            status: if git_ver.is_some() { "ok".into() } else { "error".into() },
            summary: git_ver.unwrap_or_else(|| "未检测到可用 git 命令".into()),
            detail: git_res.diagnostic,
            resolved_path: git_res.path.unwrap_or_default(),
            resolution_source: git_res.source,
            fix_action: None,
        });

        // 4. API Profiles & Named Provider Instances
        let profile_count = self.profiles.list().len();
        let instances = self.list_provider_instances("");
        items.push(DoctorCheckItem {
            id: "instances_summary".into(),
            category: "auth".into(),
            title: "API Profiles 与多实例注册表".into(),
            status: if profile_count > 0 || !instances.is_empty() {
                "ok".into()
            } else {
                "warn".into()
            },
            summary: format!(
                "{profile_count} 个 API Profile · {} 个 Provider 实例",
                instances.len()
            ),
            detail: "所有 API Key 均通过宿主机 DeviceVault (AES-256-GCM) 信封加密存储，api_profiles.json 仅存非敏感元数据且永不外泄。".into(),
            resolved_path: String::new(),
            resolution_source: "local_store".into(),
            fix_action: Some(DoctorFixAction {
                kind: "open_settings".into(),
                label: "管理 API / 实例".into(),
                command: String::new(),
                provider_id: "api".into(),
            }),
        });

        // 5. Device Vault Encryption Backend
        let data_dir = PathBuf::from(self.cfg.lock().expect("cfg lock").data_dir.clone());
        let vault_backend = rover_crypto::detect_vault_backend(&data_dir);
        items.push(DoctorCheckItem {
            id: "vault_encryption".into(),
            category: "auth".into(),
            title: "凭证保险库加密后端 (DeviceVault)".into(),
            status: if vault_backend.is_os_protected() {
                "ok".into()
            } else {
                "warn".into()
            },
            summary: format!("AES-256-GCM · 后端: {}", vault_backend.as_str()),
            detail: if vault_backend.is_os_protected() {
                "本地密钥与凭证由操作系统原生密钥库（Keychain / DPAPI / Secret Service / Android Keystore）保护。".into()
            } else {
                "当前为无头/未检测到系统 Keyring 环境，已降级为 0600 权限文件 KEK（file-fallback）。建议在桌面会话启用 Secret Service / Keychain。".into()
            },
            resolved_path: data_dir.join("secrets.enc.json").display().to_string(),
            resolution_source: vault_backend.as_str().into(),
            fix_action: None,
        });

        DoctorReport {
            generated_at: Utc::now().to_rfc3339(),
            os: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
            hydrated_path_dirs: snap.checked_dirs_count,
            login_shell_status: snap.login_shell_status,
            login_shell_elapsed_ms: snap.login_shell_elapsed_ms,
            login_shell_used: snap.login_shell_used.unwrap_or_default(),
            items,
        }
    }

    pub async fn probe_api_profile_models(
        &self,
        id: &str,
        protocol: &str,
        base_url: &str,
        api_key: &str,
    ) -> crate::ProbeModelsResult {
        let stored = if !id.trim().is_empty() {
            self.profiles.get_raw(id.trim())
        } else {
            None
        };
        let proto = if !protocol.trim().is_empty() {
            protocol.trim().to_string()
        } else {
            stored
                .as_ref()
                .map(|p| p.protocol.clone())
                .unwrap_or_else(|| "openai_compat".into())
        };
        let base = if !base_url.trim().is_empty() {
            base_url.trim().to_string()
        } else {
            stored
                .as_ref()
                .map(|p| p.base_url.clone())
                .unwrap_or_default()
        };
        let raw_key = if !api_key.trim().is_empty() {
            api_key.trim().to_string()
        } else {
            stored.as_ref().map(|p| p.api_key.clone()).unwrap_or_default()
        };
        crate::providers::probe_endpoint_models(&proto, &base, &raw_key).await
    }

    pub async fn test_api_profile(
        &self,
        id: &str,
        protocol: &str,
        base_url: &str,
        api_key: &str,
        model: &str,
    ) -> Value {
        let stored = if !id.is_empty() {
            self.profiles.get_raw(id)
        } else {
            None
        };
        let proto = if !protocol.is_empty() {
            protocol.to_string()
        } else {
            stored
                .as_ref()
                .map(|p| p.protocol.clone())
                .unwrap_or_else(|| "openai_compat".into())
        };
        let base = if !base_url.is_empty() {
            base_url.trim_end_matches('/').to_string()
        } else {
            stored
                .as_ref()
                .map(|p| p.base_url.trim_end_matches('/').to_string())
                .unwrap_or_default()
        };
        let raw_key = if !api_key.is_empty() {
            api_key.to_string()
        } else {
            stored.as_ref().map(|p| p.api_key.clone()).unwrap_or_default()
        };
        let key = crate::profiles::resolve_api_key(&raw_key);
        let target_model = if !model.is_empty() {
            model.to_string()
        } else {
            stored.as_ref().map(|p| p.model.clone()).unwrap_or_default()
        };
        if base.is_empty() {
            return json!({
                "ok": false,
                "rttMs": 0,
                "statusCode": 0,
                "model": target_model,
                "error": "baseUrl is required",
            });
        }

        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        let start = std::time::Instant::now();
        let (url, req) = match proto.as_str() {
            "anthropic" => {
                let u = format!("{base}/v1/models");
                let mut r = client.get(&u).header("anthropic-version", "2023-06-01");
                if !key.is_empty() {
                    r = r.header("x-api-key", &key);
                }
                (u, r)
            }
            "gemini" => {
                let u = if key.is_empty() {
                    format!("{base}/v1beta/models")
                } else {
                    format!("{base}/v1beta/models?key={key}")
                };
                (u.clone(), client.get(&u))
            }
            _ => {
                let u = if base.ends_with("/v1") {
                    format!("{base}/models")
                } else {
                    format!("{base}/v1/models")
                };
                let mut r = client.get(&u);
                if !key.is_empty() {
                    r = r.bearer_auth(&key);
                }
                (u, r)
            }
        };
        let _ = url;
        match req.send().await {
            Ok(resp) => {
                let status = resp.status().as_u16();
                let body = resp.text().await.unwrap_or_default();
                let rtt = start.elapsed().as_millis() as u64;
                let ok = (200..300).contains(&status);
                let listed = !target_model.is_empty() && body.contains(&target_model);
                json!({
                    "ok": ok,
                    "rttMs": rtt,
                    "statusCode": status,
                    "modelListed": listed,
                    "model": target_model,
                    "error": if ok { Value::Null } else { json!(body.chars().take(240).collect::<String>()) },
                })
            }
            Err(e) => json!({
                "ok": false,
                "rttMs": start.elapsed().as_millis() as u64,
                "statusCode": 0,
                "model": target_model,
                "error": e.to_string(),
            }),
        }
    }

    fn build_chat_history(&self, th: &Thread, current_prompt: &str, turn: i32) -> Vec<ChatMessage> {
        let sys_prompt = if th.id == "rover_main" || th.role_id == "rover" {
            "You are Rover, the user's cross-project Chief-of-Staff & unified context brain inside PrismRover. Help unify context across repositories, summarize priorities, remember personal preferences, manage reusable Bots & schedules, and dispatch coding workers safely."
        } else {
            "You are PrismRover's coding agent operating inside an isolated Git worktree. Be concise, accurate, and verify changes."
        };
        let mut msgs = vec![ChatMessage {
            role: "system".into(),
            content: sys_prompt.into(),
            tool_name: String::new(),
            tool_call_id: String::new(),
            turn: 0,
        }];
        let events = self.store.list_thread_events(&th.id, 0, 200).unwrap_or_default();
        // Start after the latest context_compacted event if present so old turns aren't resent!
        let start_idx = events
            .iter()
            .rposition(|e| e.kind == "context_compacted")
            .unwrap_or(0);
        for ev in &events[start_idx..] {
            match ev.kind.as_str() {
                "context_compacted" => {
                    if let Some(md) = ev.payload.get("summaryMarkdown").and_then(Value::as_str) {
                        msgs.push(ChatMessage {
                            role: "system".into(),
                            content: md.to_string(),
                            tool_name: String::new(),
                            tool_call_id: String::new(),
                            turn: ev.turn,
                        });
                    }
                }
                "user_message" if ev.turn < turn => {
                    if let Some(txt) = ev.payload.get("text").and_then(Value::as_str) {
                        msgs.push(ChatMessage {
                            role: "user".into(),
                            content: txt.to_string(),
                            tool_name: String::new(),
                            tool_call_id: String::new(),
                            turn: ev.turn,
                        });
                    }
                }
                "assistant_message" => {
                    if let Some(txt) = ev.payload.get("text").and_then(Value::as_str) {
                        msgs.push(ChatMessage {
                            role: "assistant".into(),
                            content: txt.to_string(),
                            tool_name: String::new(),
                            tool_call_id: String::new(),
                            turn: ev.turn,
                        });
                    }
                }
                "handoff" => {
                    if let Some(s) = ev.payload.get("summary").and_then(Value::as_str) {
                        msgs.push(ChatMessage {
                            role: "system".into(),
                            content: s.to_string(),
                            tool_name: String::new(),
                            tool_call_id: String::new(),
                            turn: ev.turn,
                        });
                    }
                }
                _ => {}
            }
        }
        msgs.push(ChatMessage {
            role: "user".into(),
            content: current_prompt.to_string(),
            tool_name: String::new(),
            tool_call_id: String::new(),
            turn,
        });
        msgs
    }

    fn passthrough_env(&self, profile_id: &str) -> HashMap<String, String> {
        if profile_id.is_empty() {
            return HashMap::new();
        }
        self.profiles
            .get_raw(profile_id)
            .map(|p| p.cli_env_overrides())
            .unwrap_or_default()
    }

    fn emit_thread_event(&self, thread_id: &str, turn: i32, kind: &str, payload: Value) {
        let ev = ThreadEvent {
            id: format!("tev_{}", rand_hex(8)),
            event_id: 0,
            thread_id: thread_id.to_string(),
            turn,
            kind: kind.to_string(),
            timestamp: Utc::now().to_rfc3339(),
            payload,
        };
        let _ = self.bus.publish_durable(
            &format!("thread:{thread_id}"),
            EVENT_THREAD_EVENT,
            &ThreadEventNotification { event: ev },
        );
    }

    fn publish_thread_updated(&self, th: &Thread) {
        self.emit_thread_event(
            &th.id,
            th.turn_count,
            "status_changed",
            json!({
                "current": th.status,
                "status": th.status,
                "thread": th,
            }),
        );
    }

    fn fail_thread(&self, th: &mut Thread, turn: i32, message: &str) {
        th.status = "error".to_string();
        th.updated_at = Utc::now().to_rfc3339();
        let _ = self.store.upsert_thread(th.clone());
        self.emit_thread_event(&th.id, turn, "error", json!({ "message": message }));
        self.publish_thread_updated(th);
    }
}

async fn approve_verification(
    policy: &str,
    rules: &rover_protocol::PolicyRuleSet,
    cfg: &rover_protocol::VerificationProjectConfig,
    approve: &ApprovalGateFn,
) -> Result<(), String> {
    use crate::policy::{evaluate_policy, PolicyDecision, ACTION_SHELL, POLICY_TURBO};
    if cfg.checks.len() > 32 {
        return Err("Too many post-turn checks (maximum 32)".into());
    }
    let mut needs_review = normalize_policy(policy) != POLICY_TURBO;
    for check in &cfg.checks {
        match evaluate_policy(policy, ACTION_SHELL, &check.command, "", "", Some(rules)) {
            PolicyDecision::Deny { reason } => return Err(reason),
            PolicyDecision::RequireApproval { .. } => needs_review = true,
            PolicyDecision::Allow => {}
        }
    }
    if !needs_review {
        return Ok(());
    }
    use sha2::{Digest, Sha256};
    let hash = hex::encode(Sha256::digest(serde_json::to_vec(cfg).map_err(|e| e.to_string())?));
    let commands = cfg.checks.iter().map(|c| c.command.as_str()).collect::<Vec<_>>().join("\n");
    approve(
        "verification".into(),
        "Run project verification checks".into(),
        commands,
        "prover.yaml".into(),
        format!("{} checks, up to {} auto-fix rounds · SHA-256 {hash}", cfg.checks.len(), cfg.max_auto_fix_rounds),
    ).await
}

fn rand_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::context_engine::{detect_quota_exhausted, l1_clear_old_tool_results};
    use crate::mcp_server::{serve_local_mcp_stdio, McpHostBridge};
    use crate::policy::{evaluate_policy, scan_for_secrets, PolicyDecision, ACTION_SHELL};
    use crate::profiles::UpsertProfileInput;
    use rover_protocol::PolicyRuleSet;

    #[tokio::test]
    async fn verification_checks_respect_policy_and_bind_approval_to_preview() {
        use rover_protocol::{VerificationCheckConfig, VerificationProjectConfig};
        let mut cfg = VerificationProjectConfig {
            checks: vec![VerificationCheckConfig {
                command: "cargo test".into(),
                ..Default::default()
            }],
            ..Default::default()
        };
        let log = Arc::new(Mutex::new(Vec::new()));
        let requests = log.clone();
        let gate: ApprovalGateFn = Arc::new(move |kind, _, cmd, path, desc| {
            assert_eq!((kind.as_str(), path.as_str()), ("verification", "prover.yaml"));
            requests.lock().unwrap().push((cmd, desc));
            Box::pin(async { Err("declined".into()) })
        });
        let rules = PolicyRuleSet {
            deny_commands: vec!["blocked".into()],
            ..Default::default()
        };
        assert!(approve_verification("auto", &rules, &cfg, &gate).await.is_err());
        cfg.checks[0].timeout_sec = 30;
        assert!(approve_verification("request_review", &rules, &cfg, &gate).await.is_err());
        assert!(approve_verification("turbo", &rules, &cfg, &gate).await.is_ok());
        cfg.checks[0].command = "blocked".into();
        assert!(approve_verification("turbo", &rules, &cfg, &gate).await.is_err());
        let requests = log.lock().unwrap();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0].0, "cargo test");
        assert_ne!(requests[0].1, requests[1].1);
    }

    #[test]
    fn policy_rules_secret_scanner_l1_clearing_and_quota_detection() {
        let rules = PolicyRuleSet {
            allow_commands: vec!["cargo test*".into()],
            deny_commands: vec!["rm -rf /*".into()],
            protected_paths: vec![".env*".into(), "keystore/**".into()],
            secret_scan: true,
        };
        assert_eq!(
            evaluate_policy("request_review", ACTION_SHELL, "cargo test --workspace", "", "", Some(&rules)),
            PolicyDecision::Allow
        );
        assert!(matches!(
            evaluate_policy("turbo", ACTION_SHELL, "rm -rf /", "", "", Some(&rules)),
            PolicyDecision::Deny { .. }
        ));
        assert!(matches!(
            evaluate_policy("turbo", "file_write", "", ".env.prod", "FOO=1", Some(&rules)),
            PolicyDecision::RequireApproval { .. }
        ));
        // Secret scanner flags AWS / OpenAI keys even in Turbo!
        let fake_aws = format!("export AWS_KEY={}{}", "AKIA", "IOSFODNN7EXAMPLE");
        assert!(!scan_for_secrets(&fake_aws).is_empty());
        assert!(matches!(
            evaluate_policy("turbo", "file_write", "", "src/cfg.rs", &fake_aws, Some(&rules)),
            PolicyDecision::RequireApproval { .. }
        ));

        // L1 tool clearing trims stale verbose outputs while preserving recent turns.
        let mut msgs = vec![
            ChatMessage {
                role: "tool".into(),
                content: "A".repeat(2000),
                tool_name: "read_file".into(),
                tool_call_id: "c1".into(),
                turn: 1,
            },
            ChatMessage {
                role: "tool".into(),
                content: "B".repeat(2000),
                tool_name: "read_file".into(),
                tool_call_id: "c2".into(),
                turn: 4,
            },
        ];
        let (cleared, before, after) = l1_clear_old_tool_results(&mut msgs, 4, 2);
        assert_eq!(cleared, 1);
        assert!(after < before);
        assert!(msgs[0].content.contains("Cleared stale tool output"));
        assert_eq!(msgs[1].content.len(), 2000);

        // 429 quota detection
        let qf = detect_quota_exhausted("HTTP 429 Too Many Requests; retry-after: 30s").unwrap();
        assert_eq!(qf.http_status, 429);
        assert_eq!(qf.retry_after, "30s");

        // Profile masking
        let ps = ProfileStore::open(None).unwrap();
        let saved = ps
            .upsert(UpsertProfileInput {
                name: "Fast".into(),
                protocol: "openai_compat".into(),
                model: "gpt-5-mini".into(),
                api_key: Some("sk-test1234567890abcd".into()),
                ..Default::default()
            })
            .unwrap();
        assert!(saved.has_api_key);
        assert!(!saved.api_key_masked.contains("123456"));
    }

    struct DummyBridge;
    impl McpHostBridge for DummyBridge {
        fn call_tool<'a>(
            &'a self,
            tool_name: &'a str,
            _arguments: Value,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, String>> + Send + 'a>>
        {
            Box::pin(async move { Ok(json!({"called": tool_name})) })
        }
    }

    #[tokio::test]
    async fn reverse_local_mcp_server_handshake_and_tools_call() {
        let input = concat!(
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#, "\n",
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#, "\n",
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#, "\n",
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"create_checkpoint","arguments":{"summary":"snap"}}}"#, "\n",
        );
        let mut output = Vec::new();
        serve_local_mcp_stdio(input.as_bytes(), &mut output, &DummyBridge)
            .await
            .unwrap();
        let out_str = String::from_utf8(output).unwrap();
        let lines: Vec<Value> = out_str
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[0]["result"]["protocolVersion"], "2025-06-18");
        assert!(lines[1]["result"]["tools"].as_array().unwrap().len() >= 7);
        assert!(lines[2]["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("create_checkpoint"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn acp_stdio_handshake_streaming_tool_and_permission_roundtrip() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("mock-acp.py");
        std::fs::write(
            &script,
            r#"#!/usr/bin/env python3
import json, sys
for line in sys.stdin:
    req = json.loads(line)
    m = req.get("method", "")
    rid = req.get("id")
    if m == "initialize":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"protocolVersion":1}}), flush=True)
    elif m == "session/new":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"sessionId":"acp_s1"}}), flush=True)
    elif m == "session/prompt":
        print(json.dumps({"jsonrpc":"2.0","id":99,"method":"session/request_permission","params":{"toolCall":{"title":"run tests","kind":"execute"}}}), flush=True)
        perm_reply = json.loads(sys.stdin.readline())
        opt = perm_reply["result"]["outcome"]["optionId"]
        print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"tool_call_update","title":"cargo test","status":"completed","output":opt}}}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"text":"ACP OK: " + opt}}}}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"stopReason":"end_turn"}}), flush=True)
        break
"#,
        )
        .unwrap();
        let mut perms = std::fs::metadata(&script).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script, perms).unwrap();

        let deltas = Arc::new(Mutex::new(String::new()));
        let d_clone = deltas.clone();
        let tools = Arc::new(Mutex::new(Vec::<String>::new()));
        let t_clone = tools.clone();
        let outcome = run_acp_turn(
            script.to_str().unwrap(),
            &[],
            dir.path(),
            "th_acp",
            "wt_acp",
            "hello acp",
            &HashMap::new(),
            None,
            Arc::new(move |chunk| d_clone.lock().unwrap().push_str(chunk)),
            Arc::new(move |name, _, out, ok| {
                t_clone.lock().unwrap().push(format!("{name}:{out}:{ok}"));
            }),
            Arc::new(|_k, _t, _c, _p, _d| Box::pin(async { Ok(()) })),
        )
        .await
        .unwrap();

        assert_eq!(outcome.assistant_text, "ACP OK: allow_once");
        assert_eq!(*deltas.lock().unwrap(), "ACP OK: allow_once");
        assert_eq!(tools.lock().unwrap().as_slice(), &["cargo test:allow_once:true"]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn view_mode_cleanup_orphan_recovery_and_active_turn_guard() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("rover.db");
        let store = Arc::new(Store::open(&db).unwrap());
        let profiles_path = dir.path().join("profiles.json");
        let profiles = Arc::new(ProfileStore::open(Some(&profiles_path)).unwrap());
        let bus = Arc::new(rover_net::EventBus::new(store.clone()));
        let pty = Arc::new(PtyManager::new(
            64 * 1024,
            "/bin/sh".to_string(),
            rover_pty::PtyCallbacks::default(),
        ));
        let mut cfg = DaemonConfig::default_for_product("prism-rover").unwrap();
        cfg.data_dir = dir.path().to_string_lossy().into_owned();
        let git = Arc::new(GitManager::new(
            store.clone(),
            cfg.clone(),
            Product::default(),
            None,
        ));
        let mgr = AgentManager::new(
            store.clone(),
            profiles,
            git,
            pty.clone(),
            bus,
            Product::default(),
            cfg,
        );

        let th = mgr.ensure_rover_thread("api", "", "").unwrap();
        // 1. Persisted stale pty_session_id & stuck working status recover on startup & get_thread.
        let mut stale = th.clone();
        stale.status = "working".into();
        stale.view_mode = "raw_cli".into();
        stale.pty_session_id = "pty_dead_from_old_run".into();
        stale.codex_thread_id = "01a2971e-075b-71b1-8eb2-b60806226fd0".into();
        store.upsert_thread(stale).unwrap();
        store.mark_orphan_ptys_exited().unwrap();
        let recovered = mgr.get_thread(&th.id).unwrap();
        assert_eq!(recovered.status, "idle");
        assert_eq!(recovered.view_mode, "chat");
        assert!(recovered.pty_session_id.is_empty());

        // 2. One-way handoff_to_terminal opens an independent PTY without binding it to Thread.pty_session_id.
        let (pty_meta, cmd_str) = mgr.handoff_to_terminal(&th.id).unwrap();
        assert!(!pty_meta.id.is_empty());
        assert_eq!(cmd_str, "shell");
        assert_eq!(pty.active_count(), 1);
        let after_handoff = mgr.get_thread(&th.id).unwrap();
        assert_eq!(after_handoff.view_mode, "chat");
        assert!(after_handoff.pty_session_id.is_empty());
        let _ = pty.kill(&pty_meta.id);
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        assert_eq!(pty.active_count(), 0);

        let question = mgr.create_question_card(&th, "pending", vec![]);
        assert!(mgr
            .list_pending_questions()
            .iter()
            .any(|q| q.id == question.id));
        // 3. ActiveTurnGuard decrements active_turns even when aborted.
        mgr.active_turns.fetch_add(1, Ordering::AcqRel);
        let guard = ActiveTurnGuard {
            manager: mgr.clone(),
            thread_id: th.id.clone(),
        };
        let handle = tokio::spawn(async move {
            let _guard = guard;
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        });
        mgr.running_tasks
            .lock()
            .unwrap()
            .insert(th.id.clone(), handle.abort_handle());
        assert_eq!(mgr.active_turn_count(), 1);
        assert!(mgr.cancel_and_wait(&th.id).await.unwrap());
        assert!(!mgr
            .list_pending_questions()
            .iter()
            .any(|q| q.id == question.id));
        assert_eq!(mgr.active_turn_count(), 0);
        assert!(!mgr.has_active_work());

        // 4. Same-provider handoff updates model & effort (and clears model to default) without dropping codex_thread_id.
        let updated = mgr
            .handoff(HandoffOptions {
                thread_id: th.id.clone(),
                to_provider: "api".into(),
                to_model: Some("gpt-6.3-astra".into()),
                to_reasoning_effort: Some("high".into()),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(updated.model, "gpt-6.3-astra");
        assert_eq!(updated.reasoning_effort, "high");
        assert_eq!(updated.codex_thread_id, "01a2971e-075b-71b1-8eb2-b60806226fd0");

        let cleared = mgr
            .handoff(HandoffOptions {
                thread_id: th.id.clone(),
                to_provider: "api".into(),
                to_model: None,
                to_reasoning_effort: None,
                ..Default::default()
            })
            .await
            .unwrap();
        assert!(cleared.model.is_empty());
        assert!(cleared.reasoning_effort.is_empty());

        // 5. ProviderInstance hot-reload isolation & Environment Doctor report.
        let (inst, catalog_only_new) = mgr
            .upsert_provider_instance(ProviderInstance {
                id: "inst_codex_team".into(),
                driver: "codex".into(),
                name: "Team Codex".into(),
                enabled: true,
                config_home: "/tmp/codex-team".into(),
                default_model: "gpt-5.3-codex".into(),
                ..Default::default()
            })
            .unwrap();
        assert!(catalog_only_new);
        assert_eq!(inst.name, "Team Codex");

        let (renamed, catalog_only_rename) = mgr
            .upsert_provider_instance(ProviderInstance {
                name: "Team Codex Renamed".into(),
                default_model: "gpt-5.4".into(),
                ..inst.clone()
            })
            .unwrap();
        assert!(catalog_only_rename);
        assert_eq!(renamed.name, "Team Codex Renamed");

        let (_, catalog_only_home) = mgr
            .upsert_provider_instance(ProviderInstance {
                config_home: "/tmp/codex-team-v2".into(),
                ..renamed
            })
            .unwrap();
        assert!(!catalog_only_home);

        let report = mgr.probe_doctor(false);
        assert!(!report.os.is_empty());
        assert!(report.items.iter().any(|it| it.id == "path_hydration"));
        assert!(report.items.iter().any(|it| it.id == "git_health"));
        assert!(report.items.iter().any(|it| it.id == "instances_summary"));

        // 6. Side Chat fork isolation and promotion to main thread.
        let side = mgr
            .fork_thread(&th.id, None, true, Some("Quick check"))
            .unwrap();
        assert_eq!(side.side_chat_parent_id, th.id);
        assert_eq!(side.parent_thread_id, th.id);
        assert_eq!(side.title, "Quick check");

        let promoted = mgr.promote_side_chat(&side.id).unwrap();
        assert!(promoted.side_chat_parent_id.is_empty());
        assert_eq!(promoted.parent_thread_id, th.id);
    }
}
