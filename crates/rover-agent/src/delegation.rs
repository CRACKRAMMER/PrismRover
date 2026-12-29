//! Cross-Framework Agent-to-Agent Invocation Engine (P2).
//!
//! Enables any agent framework (`codex`, `claude_code`, `opencode`, `pi`,
//! `pi`, custom ACP, or built-in `api`) to consult or delegate subtasks to any
//! other framework on the host with strict safety invariants:
//! - Hard recursion depth cap (`MAX_DELEGATION_DEPTH = 3`)
//! - Concurrent active child cap per parent (`MAX_ACTIVE_CHILDREN_PER_PARENT = 4`)
//! - Strict non-escalating policy inheritance (`min(parent, requested)`)
//! - `consult` mode forces a runtime read-only ceiling on shared worktree view
//! - `delegate` mode isolates work in a dedicated Git worktree by default
//! - Every invocation records a `DagEdge` in `SessionDag` and rolls up tokens/cost

use crate::manager::{AgentManager, CreateThreadOptions, PromptOptions};
use crate::policy::{
    normalize_policy, POLICY_AUTO, POLICY_REQUEST_REVIEW, POLICY_TURBO,
};
use crate::providers::discover_providers_with_overrides;
use chrono::Utc;
use rand::RngCore;
use rover_git::CreateWorktreeOptions;
use rover_protocol::{ContextAttachment, DagEdge, Thread, EVENT_DELEGATION_UPDATED};
use rover_store::Store;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const MAX_DELEGATION_DEPTH: u32 = 3;
pub const MAX_ACTIVE_CHILDREN_PER_PARENT: usize = 4;
pub const DEFAULT_CONSULT_TIMEOUT_SECS: u64 = 180;
pub const MAX_WAIT_TIMEOUT_SECS: u64 = 600;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInvokeInput {
    #[serde(default)]
    pub parent_thread_id: String,
    #[serde(default = "default_mode")]
    pub mode: String, // "consult" | "delegate"
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub profile_id: String,
    #[serde(default)]
    pub instance_id: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub attachments: Vec<ContextAttachment>,
    #[serde(default)]
    pub policy: String,
    #[serde(default)]
    pub worktree_id: String,
    #[serde(default)]
    pub branch: String,
    #[serde(default)]
    pub timeout_sec: Option<u64>,
}

fn default_mode() -> String {
    "consult".to_string()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegationInvocationResult {
    pub thread_id: String,
    #[serde(default)]
    pub child_turn: i32,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub parent_thread_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub parent_provider: String,
    pub worktree_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub branch: String,
    pub mode: String,
    pub provider: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub model: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub role: String,
    pub policy: String,
    pub depth: u32,
    pub status: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub assistant_text: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub error: String,
    #[serde(default)]
    pub additions: i32,
    #[serde(default)]
    pub deletions: i32,
    pub input_tokens: i64,
    pub output_tokens: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimated_cost_usd: Option<f64>,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelDelegationResult {
    pub cancelled: bool,
    pub cancelled_thread_ids: Vec<String>,
}

fn policy_rank(policy: &str) -> u8 {
    match normalize_policy(policy) {
        POLICY_REQUEST_REVIEW => 0,
        POLICY_AUTO => 1,
        POLICY_TURBO => 2,
        _ => 0,
    }
}

/// Strictly non-escalating child policy:
/// - `consult` mode is ALWAYS clamped to `POLICY_REQUEST_REVIEW` (plus runtime read-only guard).
/// - `delegate` mode takes `min_strictness(parent_policy, requested_policy)`.
pub fn clamp_child_policy(
    parent_policy: &str,
    requested_policy: &str,
    mode: &str,
) -> &'static str {
    if mode.eq_ignore_ascii_case("consult") {
        return POLICY_REQUEST_REVIEW;
    }
    let parent_norm = normalize_policy(parent_policy);
    if requested_policy.trim().is_empty() {
        return parent_norm;
    }
    let req_norm = normalize_policy(requested_policy);
    if policy_rank(req_norm) <= policy_rank(parent_norm) {
        req_norm
    } else {
        parent_norm
    }
}

/// Computes recursion depth of `thread_id` (0 = root thread) by walking `parent_thread_id`.
pub fn compute_delegation_depth(store: &Store, thread_id: &str) -> u32 {
    if thread_id.trim().is_empty() {
        return 0;
    }
    let mut depth = 0u32;
    let mut cur = thread_id.trim().to_string();
    let mut visited = HashSet::new();
    visited.insert(cur.clone());
    while depth < 32 {
        let Ok(th) = store.get_thread(&cur) else {
            break;
        };
        let parent = th.parent_thread_id.trim();
        if !is_delegated_child(&th, parent) {
            break;
        }
        if !visited.insert(parent.to_string()) {
            return MAX_DELEGATION_DEPTH;
        }
        depth += 1;
        cur = parent.to_string();
    }
    depth
}

pub fn collect_descendant_thread_ids(store: &Store, root_id: &str) -> Vec<String> {
    let all = store.list_threads("", "").unwrap_or_default();
    let mut out = vec![root_id.to_string()];
    let mut visited = HashSet::new();
    visited.insert(root_id.to_string());
    let mut idx = 0usize;
    while idx < out.len() {
        let parent = out[idx].clone();
        idx += 1;
        for th in &all {
            if is_delegated_child(th, &parent) && visited.insert(th.id.clone()) {
                out.push(th.id.clone());
            }
        }
    }
    out
}

fn rand_hex_short(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

fn sanitize_branch_slug(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else if (ch == '-' || ch == '_' || ch == ' ') && !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
        if out.len() >= 28 {
            break;
        }
    }
    out.trim_matches('-').to_string()
}

fn infer_mode_from_thread(th: &Thread) -> &'static str {
    if th.role_id.starts_with("consult:") {
        "consult"
    } else {
        "delegate"
    }
}

fn extract_role_label(role_id: &str) -> String {
    if let Some(rest) = role_id.strip_prefix("consult:") {
        return rest
            .split_once(':')
            .map(|(_, r)| r.to_string())
            .unwrap_or_default();
    }
    if let Some(rest) = role_id.strip_prefix("delegate:") {
        return rest
            .split_once(':')
            .map(|(_, r)| r.to_string())
            .unwrap_or_default();
    }
    String::new()
}

pub fn reserved_role(role: &str) -> bool {
    let role = role.trim();
    role == "rover" || ["bot:", "consult:", "delegate:", "swarm:"]
        .iter().any(|prefix| role.starts_with(prefix))
}

/// Side chats and conversation forks also have a parent. Only an explicit
/// delegation role grants the caller control of a child.
pub fn is_delegated_child(th: &Thread, parent: &str) -> bool {
    th.parent_thread_id == parent && th.id != parent
        && rover_protocol::delegation_role_for(&th.role_id, parent)
}

fn delegation_outcome(store: &Store, th: &Thread) -> (String, String, String) {
    // Never claim success, or forward a partial reply, while the worker is still
    // running, gated on user input, or past the caller's wait deadline.
    if matches!(th.status.as_str(), "working" | "blocked" | "timed_out") {
        return (th.status.clone(), String::new(), String::new());
    }
    let Ok((reply, error)) = store.turn_reply(&th.id, th.turn_count) else {
        return ("unavailable".into(), String::new(), "could not read this turn".into());
    };
    if th.status != "idle" {
        return (th.status.clone(), String::new(), error.unwrap_or_default());
    }
    if let Some(message) = error {
        return ("failed".into(), String::new(), message);
    }
    match reply {
        Some(text) => ("idle".into(), text, String::new()),
        None => ("unknown".into(), String::new(), String::new()),
    }
}

impl AgentManager {
    /// A displayed role is never enough to grant delivery. Check every live,
    /// same-project delegation edge and keep a fingerprint for queued delivery.
    pub fn delegation_origin(&self, th: &Thread) -> Result<(String,String),String> {
        let mut child=th.clone();
        let mut chain=Vec::new();
        for _ in 0..MAX_DELEGATION_DEPTH {
            if !is_delegated_child(&child,&child.parent_thread_id)
                || !matches!(child.lifecycle.as_str(),""|"active") {
                return Err("inactive or unrelated delegation".into());
            }
            let parent=self.store.get_thread(&child.parent_thread_id)
                .map_err(|_|"delegation origin unavailable")?;
            if (parent.repo_id!=child.repo_id && parent.id!="rover_main")
                || !matches!(parent.lifecycle.as_str(),""|"active")
                || (!child.role_id.starts_with("consult:") &&
                    (parent.role_id.starts_with("consult:") || self.turn_is_read_only(&parent.id))) {
                return Err("delegation route no longer available".into());
            }
            chain.push(json!([parent.id,parent.policy,parent.role_id,parent.worktree_id]));
            if !is_delegated_child(&parent,&parent.parent_thread_id) {
                return Ok((parent.id,rover_store::canonical_json_digest(&json!(chain))));
            }
            child=parent;
        }
        Err("invalid delegation depth".into())
    }

    pub fn list_available_agents(&self) -> Value {
        let cli_overrides = self.list_cli_overrides();
        let providers =
            discover_providers_with_overrides(&self.product, &self.profiles, &cli_overrides, false);
        let instances = self.list_provider_instances("");
        let profiles = self.profiles.list();

        let providers_json: Vec<Value> = providers
            .into_iter()
            .map(|p| {
                json!({
                    "id": p.id,
                    "name": p.name,
                    "kind": p.kind,
                    "available": p.available,
                    "defaultModel": p.default_model,
                    "models": if p.default_model.is_empty() {
                        Vec::<String>::new()
                    } else {
                        vec![p.default_model]
                    },
                })
            })
            .collect();
        let instances_json: Vec<Value> = instances
            .into_iter()
            .map(|i| {
                json!({
                    "id": i.id,
                    "driver": i.driver,
                    "name": i.name,
                    "enabled": i.enabled,
                    "defaultModel": i.default_model,
                })
            })
            .collect();
        let profiles_json: Vec<Value> = profiles
            .into_iter()
            .map(|p| {
                json!({
                    "id": p.id,
                    "name": p.name,
                    "protocol": p.protocol,
                    "model": p.model,
                })
            })
            .collect();

        json!({
            "providers": providers_json,
            "instances": instances_json,
            "profiles": profiles_json,
        })
    }

    pub fn count_active_children(&self, parent_thread_id: &str) -> usize {
        if parent_thread_id.trim().is_empty() {
            return 0;
        }
        self.store
            .list_threads("", "")
            .unwrap_or_default()
            .into_iter()
            .filter(|t| {
                is_delegated_child(t, parent_thread_id)
                    && (t.status == "working"
                        || t.status == "blocked"
                        || self.is_thread_running(&t.id))
            })
            .count()
    }

    fn snapshot_delegation_result(
        &self,
        th: &Thread,
        mode: &str,
        parent_provider: &str,
        depth: u32,
        duration_ms: u64,
    ) -> DelegationInvocationResult {
        let branch = self
            .git
            .get_worktree(&th.worktree_id)
            .map(|w| w.branch)
            .unwrap_or_default();
        let (status, assistant_text, error) = delegation_outcome(&self.store, th);
        let role = extract_role_label(&th.role_id);
        DelegationInvocationResult {
            thread_id: th.id.clone(),
            child_turn: th.turn_count,
            parent_thread_id: th.parent_thread_id.clone(),
            parent_provider: parent_provider.to_string(),
            worktree_id: th.worktree_id.clone(),
            branch,
            mode: mode.to_string(),
            provider: th.provider.clone(),
            model: th.model.clone(),
            role,
            policy: self.effective_policy_ceiling(th).to_string(),
            depth,
            status,
            assistant_text,
            error,
            additions: th.additions,
            deletions: th.deletions,
            input_tokens: th.input_tokens,
            output_tokens: th.output_tokens,
            estimated_cost_usd: th.estimated_cost_usd,
            duration_ms,
        }
    }

    pub(crate) fn report_child_turn(&self, child: &Thread, elapsed: Duration, interrupted: bool) {
        let Ok(parent) = self.store.get_thread(&child.parent_thread_id) else { return };
        if !is_delegated_child(child, &parent.id) { return; }
        let mut result = self.snapshot_delegation_result(
            child, infer_mode_from_thread(child), &parent.provider,
            compute_delegation_depth(&self.store, &child.id), elapsed.as_millis() as u64,
        );
        if interrupted {
            result.status = "cancelled".into();
            result.assistant_text.clear();
        }
        self.emit_delegation_update(&parent.id, &result);
    }

    fn emit_delegation_update(
        &self,
        parent_thread_id: &str,
        result: &DelegationInvocationResult,
    ) {
        if !parent_thread_id.trim().is_empty() {
            // The immutable creation edge identifies the original batch. A late
            // completion must not appear in the latest turn of the parent.
            let Some(turn) = self.store.list_dag_edges(&result.thread_id).ok()
                .and_then(|edges| edges.into_iter().find(|e|
                    e.child_thread_id == result.thread_id && e.parent_thread_id == parent_thread_id
                    && (e.label.starts_with("consult:") || e.label.starts_with("delegate:"))))
                .map(|e| e.parent_turn) else { return };
            self.emit_thread_event(
                parent_thread_id,
                turn,
                "delegation",
                json!({ "delegation": result }),
            );
        }
        self.bus.publish_ephemeral(
            EVENT_DELEGATION_UPDATED,
            &json!({ "delegation": result }),
        );
    }

    async fn await_thread_completion(
        &self,
        thread_id: &str,
        timeout_sec: u64,
    ) -> Result<Thread, String> {
        let deadline = Instant::now() + Duration::from_secs(timeout_sec.clamp(1, MAX_WAIT_TIMEOUT_SECS));
        let mut delay = Duration::from_millis(80);
        loop {
            let mut th = self.get_thread(thread_id).map_err(|e| e.to_string())?;
            if th.status == "blocked" || (th.status != "working" && !self.is_thread_running(thread_id)) {
                return Ok(th);
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                // Local result only. The actual worker continues running.
                th.status = "timed_out".into();
                return Ok(th);
            }
            tokio::time::sleep(delay.min(left)).await;
            delay = (delay * 2).min(Duration::from_millis(400));
        }
    }

    pub async fn invoke_delegation(
        self: &Arc<Self>,
        input: AgentInvokeInput,
    ) -> Result<DelegationInvocationResult, String> {
        self.invoke_delegation_as(input, "local").await
    }

    pub async fn invoke_delegation_as(
        self: &Arc<Self>,
        input: AgentInvokeInput,
        subject: &str,
    ) -> Result<DelegationInvocationResult, String> {
        let started = Instant::now();
        let prompt = input.prompt.trim();
        if prompt.is_empty() {
            return Err("delegation prompt is required".into());
        }
        let mode = match input.mode.trim().to_ascii_lowercase().as_str() {
            "" | "consult" => "consult",
            "delegate" => "delegate",
            other => {
                return Err(format!(
                    "invalid delegation mode '{other}' (expected 'consult' or 'delegate')"
                ));
            }
        };
        let target_provider = input.provider.trim().to_string();
        if target_provider.is_empty() {
            return Err("target provider is required (e.g. codex, claude_code, api, opencode, pi)".into());
        }

        let parent_id = input.parent_thread_id.trim().to_string();
        if parent_id.is_empty() { return Err("parentThreadId is required".into()); }
        // Serialise only sibling admission. Execution and consultation waits run concurrently.
        let lock = {
            let mut locks = self.delegation_locks.lock().map_err(|_| "delegation lock poisoned")?;
            locks.retain(|_, l| l.strong_count() > 0);
            let lock = locks.get(&parent_id).and_then(|l| l.upgrade()).unwrap_or_default();
            locks.insert(parent_id.clone(), Arc::downgrade(&lock));
            lock
        };
        let admission = lock.lock().await;
        let parent = self.get_thread(&parent_id).map_err(|e| e.to_string())?;
        if matches!(parent.lifecycle.as_str(), "archived" | "trashed")
            || (mode != "consult" && (parent.role_id.starts_with("consult:") || self.turn_is_read_only(&parent_id))) {
            return Err("parent does not allow this delegation".into());
        }
        let child_depth = compute_delegation_depth(&self.store, &parent.id) + 1;
        if child_depth > MAX_DELEGATION_DEPTH {
            return Err(format!("delegation depth limit exceeded (depth {child_depth} > max {MAX_DELEGATION_DEPTH})"));
        }
        let active = self.count_active_children(&parent.id);
        if active >= MAX_ACTIVE_CHILDREN_PER_PARENT {
            return Err(format!("parent already has {active} active delegated children"));
        }

        // 3. Strict non-escalating policy inheritance
        let parent_policy = self.effective_policy_ceiling(&parent);
        let effective_policy = clamp_child_policy(parent_policy, &input.policy, mode);

        // 4. Resolve worktree:
        //    - `consult`: share parent's worktree (read-only ceiling enforced at runtime)
        //    - `delegate`: create isolated Git worktree by default unless explicit worktreeId passed
        let explicit_wid = input.worktree_id.trim();
        let base_wid = if explicit_wid.is_empty() {
            &parent.worktree_id
        } else {
            &input.worktree_id
        };
        let parent_wt = self.git.get_worktree(base_wid).map_err(|_| "checkout unavailable")?;
        if parent_wt.repo_id != parent.repo_id && parent.id != "rover_main" {
            return Err("checkout outside the parent project".into());
        }
        if mode == "consult" && base_wid != &parent.worktree_id {
            return Err("a consultation must use the parent checkout".into());
        }
        let clean_role = input.role.trim();
        let role_id = if clean_role.is_empty() {
            format!("{mode}:{parent_id}")
        } else {
            format!("{mode}:{parent_id}:{clean_role}")
        };
        let title = if clean_role.is_empty() {
            format!(
                "{} · {}",
                if mode == "consult" { "Consult" } else { "Delegate" },
                target_provider
            )
        } else {
            format!("{clean_role} · {target_provider}")
        };

        Self::validate_relay_attachments(&target_provider, prompt, &input.attachments)
            .map_err(|e| e.to_string())?;
        let (binding, mut pin) = self
            .prepare_candidate(CreateThreadOptions {
                worktree_id: base_wid.clone(),
                title,
                provider: target_provider.clone(),
                model: input.model.trim().to_string(),
                profile_id: input.profile_id.trim().to_string(),
                instance_id: input.instance_id.trim().to_string(),
                view_mode: "chat".into(),
                policy: effective_policy.to_string(),
                reasoning_effort: String::new(),
                role_id,
                parent_thread_id: parent_id.clone(),
            }, subject)
            .map_err(|e| e.to_string())?;

        let target_wid = if mode == "delegate" && explicit_wid.is_empty() {
            if !parent_wt.git_enabled() || parent_wt.repo_id.is_empty() {
                return Err("no isolated checkout available, select a worktree or use consult".into());
            }
                    let slug = sanitize_branch_slug(if input.role.trim().is_empty() {
                        &target_provider
                    } else {
                        input.role.trim()
                    });
                    let suffix = rand_hex_short(3);
                    let branch = if !input.branch.trim().is_empty() {
                        input.branch.trim().to_string()
                    } else if slug.is_empty() {
                        format!("wt/sub-{suffix}")
                    } else {
                        format!("wt/sub-{slug}-{suffix}")
                    };
                    let wt = self
                        .git
                        .create_worktree(CreateWorktreeOptions {
                            repo_id: parent_wt.repo_id.clone(),
                            branch: branch.clone(),
                            base_branch: parent_wt.branch.clone(),
                            name: if input.role.trim().is_empty() {
                                format!("sub-{target_provider}-{suffix}")
                            } else {
                                input.role.trim().to_string()
                            },
                            target_id: parent_wt.target_id.clone(),
                            run_setup: false,
                            trust_setup: false,
                        })
                        .await
                        .map_err(|e| format!("failed to create isolated delegation worktree: {e}"))?;
                    wt.id
        } else {
            base_wid.clone()
        };
        let latest = self.store.get_thread(&parent_id).map_err(|e| e.to_string())?;
        if latest.turn_count != parent.turn_count || latest.worktree_id != parent.worktree_id
            || latest.policy != parent.policy || latest.lifecycle != parent.lifecycle
            || latest.provider != parent.provider || latest.role_id != parent.role_id {
            return Err("parent changed while preparing the child, review before retrying".into());
        }

        if target_wid != *base_wid {
            let copy = self.git.get_worktree(&target_wid).map_err(|e| e.to_string())?;
            let (checkout, branch) = self.git.delivery_checkout(&copy).map_err(|e| e.to_string())?;
            pin["worktreeId"] = json!(target_wid);
            pin["checkout"] = json!(checkout);
            pin["checkoutBranch"] = json!(branch);
        }
        let child = self.create_thread(CreateThreadOptions {
            worktree_id: target_wid, ..binding
        }).map_err(|e|e.to_string())?;

        // 5. Record SessionDag lineage edge
        self.store.add_dag_edge(DagEdge {
            id: format!("edge_{}", rand_hex_short(6)),
            parent_thread_id: parent.id.clone(),
            parent_turn: parent.turn_count,
            child_thread_id: child.id.clone(),
            checkpoint_id: String::new(),
            label: format!("{mode}:{target_provider}"),
            created_at: Utc::now().to_rfc3339(),
        }).map_err(|e| e.to_string())?;
        let parent_provider = parent.provider.clone();

        // Dispatch prompt onto child thread
        let dispatched = self
            .prompt_delegated(PromptOptions {
                grill_me: false,
                thread_id: child.id.clone(),
                text: prompt.to_string(),
                // Consultation restricts tools, but isn't a request to write a plan.
                mode: "execute".into(),
                attachments: input.attachments,
                trigger_provenance: if parent_provider.is_empty() {
                    format!("Delegated ({mode})")
                } else {
                    format!("{parent_provider} -> {target_provider} ({mode})")
                },
            }, &pin)
            .map_err(|e| e.to_string())?;

        let initial_res = self.snapshot_delegation_result(
            &dispatched,
            mode,
            &parent_provider,
            child_depth,
            started.elapsed().as_millis() as u64,
        );
        drop(admission);

        if mode == "consult" {
            let timeout = input.timeout_sec.unwrap_or(DEFAULT_CONSULT_TIMEOUT_SECS);
            let done_th = self.await_thread_completion(&child.id, timeout).await?;
            let final_res = self.snapshot_delegation_result(
                &done_th,
                mode,
                &parent_provider,
                child_depth,
                started.elapsed().as_millis() as u64,
            );
            return Ok(final_res);
        }

        Ok(initial_res)
    }

    pub async fn send_delegation_message(
        self: &Arc<Self>,
        subject: &str,
        thread_id: &str,
        text: &str,
        attachments: Vec<ContextAttachment>,
        wait: bool,
        timeout_sec: u64,
    ) -> Result<DelegationInvocationResult, String> {
        let started = Instant::now();
        let th = self.get_thread(thread_id).map_err(|e| e.to_string())?;
        if !is_delegated_child(&th, &th.parent_thread_id) || text.trim().is_empty() {
            return Err("a delegated child and a message are required".into());
        }
        self.delegation_origin(&th)?;
        Self::validate_relay_attachments(&th.provider,text,&attachments)
            .map_err(|e| e.to_string())?;
        let pin = self.queue_snapshot(&th,subject).map_err(|e|e.to_string())?;
        let mode = infer_mode_from_thread(&th);
        let parent_provider = if !th.parent_thread_id.is_empty() {
            self.store
                .get_thread(&th.parent_thread_id)
                .map(|p| p.provider)
                .unwrap_or_default()
        } else {
            String::new()
        };
        let depth = compute_delegation_depth(&self.store, &th.id);
        let target_mode = "execute";
        // P1-36: If the target delegated thread is currently busy, enqueue onto its per-target
        // FIFO queue (preserving ordered attachments and receiver snapshot) instead of failing!
        if self.is_thread_running(&th.id) || matches!(th.status.as_str(), "working" | "blocked")
            || self.store.has_queued_prompts(&th.id).map_err(|e| e.to_string())? {
            let item_id = format!("delq_{}", rand_hex_short(5));
            let prompt_val = json!({
                "threadId": th.id,
                "text": text,
                "mode": target_mode,
                "attachments": attachments,
                "triggerProvenance": "Delegation follow-up",
                "_targetSnapshot": pin,
            });
            self.store
                .execute_thread_command(
                    &th.id,
                    None,
                    rover_store::ThreadCommand::EnqueuePrompt {
                        id: item_id,
                        text: text.to_string(),
                        prompt: Some(prompt_val),
                    },
                )
                .map_err(|e| format!("failed to enqueue delegation follow-up: {e}"))?;
            let mut queued_res = self.snapshot_delegation_result(
                &th,
                mode,
                &parent_provider,
                depth,
                started.elapsed().as_millis() as u64,
            );
            queued_res.status = "queued".to_string();
            queued_res.assistant_text.clear();
            self.queue_ready.notify_one();
            self.emit_delegation_update(&th.parent_thread_id, &queued_res);
            return Ok(queued_res);
        }

        let dispatched = self
            .prompt_delegated(PromptOptions {
                grill_me: false,
                thread_id: th.id.clone(),
                text: text.to_string(),
                mode: target_mode.into(),
                attachments,
                trigger_provenance: "Delegation follow-up".into(),
            }, &pin)
            .map_err(|e| e.to_string())?;

        let final_th = if wait {
            self.await_thread_completion(&th.id, timeout_sec).await?
        } else {
            dispatched
        };
        let res = self.snapshot_delegation_result(
            &final_th,
            mode,
            &parent_provider,
            depth,
            started.elapsed().as_millis() as u64,
        );
        Ok(res)
    }

    pub async fn delegation_status(
        self: &Arc<Self>,
        thread_id: &str,
        wait: bool,
        timeout_sec: u64,
    ) -> Result<DelegationInvocationResult, String> {
        let started = Instant::now();
        let th = if wait {
            self.await_thread_completion(thread_id, timeout_sec).await?
        } else {
            self.get_thread(thread_id).map_err(|e| e.to_string())?
        };
        let mode = infer_mode_from_thread(&th);
        let parent_provider = if !th.parent_thread_id.is_empty() {
            self.store
                .get_thread(&th.parent_thread_id)
                .map(|p| p.provider)
                .unwrap_or_default()
        } else {
            String::new()
        };
        let depth = compute_delegation_depth(&self.store, &th.id);
        Ok(self.snapshot_delegation_result(
            &th,
            mode,
            &parent_provider,
            depth,
            started.elapsed().as_millis() as u64,
        ))
    }

    pub async fn delegation_batch(
        self: &Arc<Self>,
        thread_ids: &[String],
        wait: bool,
        timeout_sec: u64,
    ) -> Result<Vec<DelegationInvocationResult>, String> {
        if !(1..=64).contains(&thread_ids.len())
            || thread_ids.iter().any(|id| id.trim().is_empty() || id.len() > 128)
        {
            return Err("expected 1–64 valid session identifiers".into());
        }
        // join_all preserves caller order and polls only unfinished waits. A
        // missing recipient never changes the indices or the group's total.
        let jobs = thread_ids.iter().map(|id| async move {
            self.delegation_status(id, wait, timeout_sec).await.unwrap_or_else(|_| {
                DelegationInvocationResult {
                    thread_id: id.clone(),
                    status: "unavailable".into(),
                    provider: "unknown".into(),
                    mode: "delegate".into(),
                    error: "could not load this session".into(),
                    ..Default::default()
                }
            })
        });
        Ok(futures_util::future::join_all(jobs).await)
    }

    pub fn cancel_delegation_tree(&self, thread_id: &str) -> Result<CancelDelegationResult, String> {
        let _ = self.get_thread(thread_id).map_err(|e| e.to_string())?;
        let ids = collect_descendant_thread_ids(&self.store, thread_id);
        let mut cancelled = Vec::new();
        for id in &ids {
            if self.cancel_turn(id).map_err(|e| e.to_string())? {
                cancelled.push(id.clone());
            }
        }
        Ok(CancelDelegationResult {
            cancelled: !cancelled.is_empty(),
            cancelled_thread_ids: cancelled,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamp_child_policy_never_escalates_and_consult_forces_readonly() {
        assert_eq!(
            clamp_child_policy(POLICY_REQUEST_REVIEW, POLICY_TURBO, "delegate"),
            POLICY_REQUEST_REVIEW
        );
        assert_eq!(
            clamp_child_policy(POLICY_AUTO, POLICY_TURBO, "delegate"),
            POLICY_AUTO
        );
        assert_eq!(
            clamp_child_policy(POLICY_TURBO, POLICY_AUTO, "delegate"),
            POLICY_AUTO
        );
        assert_eq!(
            clamp_child_policy(POLICY_TURBO, "", "delegate"),
            POLICY_TURBO
        );
        // Consult mode ALWAYS clamps to request_review even when parent is turbo
        assert_eq!(
            clamp_child_policy(POLICY_TURBO, POLICY_TURBO, "consult"),
            POLICY_REQUEST_REVIEW
        );
    }

    #[test]
    fn delegation_depth_and_descendant_collection_handle_chains_and_cycles() {
        let store = Store::open_in_memory().unwrap();
        for (id, parent) in [
            ("t0", ""),
            ("t1", "t0"),
            ("t2", "t1"),
            ("t3", "t2"),
            ("t1b", "t0"),
        ] {
            store
                .upsert_thread(Thread {
                    id: id.into(),
                    parent_thread_id: parent.into(),
                    role_id: format!("delegate:{parent}"),
                    worktree_id: "wt_1".into(),
                    provider: "api".into(),
                    ..Default::default()
                })
                .unwrap();
        }
        assert_eq!(compute_delegation_depth(&store, "t0"), 0);
        assert_eq!(compute_delegation_depth(&store, "t1"), 1);
        assert_eq!(compute_delegation_depth(&store, "t2"), 2);
        assert_eq!(compute_delegation_depth(&store, "t3"), 3);

        store.upsert_thread(Thread {
            id: "independent-fork".into(), parent_thread_id:"t1".into(),
            worktree_id: "wt_1".into(), ..Default::default()
        }).unwrap();
        assert_eq!(compute_delegation_depth(&store, "independent-fork"), 0);
        let desc = collect_descendant_thread_ids(&store, "t0");
        assert!(!desc.contains(&"independent-fork".to_owned()));
        assert_eq!(desc.len(), 5);
        assert!(desc.contains(&"t3".to_string()));
        assert!(desc.contains(&"t1b".to_string()));
    }
}
