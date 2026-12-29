//! Cross-Framework Multi-Agent Swarm Collaboration Engine (P3).
//!
//! Coordinates heterogeneous agent frameworks (`codex`, `claude_code`, `opencode`,
//! `pi`, `api`) over a durable SQLite Message Board & Task Ledger:
//! - Idle members rest in `waiting` state (zero active processes / zero tokens)
//! - `@member` or `@all` posts (or task assignments) wake target members with ONLY
//!   delta messages (`seq > last_seen_seq`) via native session resume
//! - Coding members run in isolated Git worktrees (`wt/swarm-<id>-<name>`)
//! - Hard `max_turns` & `max_tokens` budget caps auto-pause the swarm when hit
//! - `merge_member` enforces dry-run preview, reviewed commit and tree checks,
//!   a pre-merge hidden Git checkpoint, and explicit human confirmation (`confirmed: true`)

use chrono::Utc;
use rand::RngCore;
use rover_agent::{
    normalize_policy, AgentManager, CreateThreadOptions, PromptOptions, POLICY_AUTO,
};
use rover_git::{CreateWorktreeOptions, GitManager};
use rover_net::EventBus;
use rover_protocol::{EVENT_SWARM_BOARD_POSTED, EVENT_SWARM_UPDATED};
use rover_store::{
    Store, SwarmBoardPostRecord, SwarmMemberRecord, SwarmSessionRecord, SwarmTaskRecord,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::path::Path;
mod review;
mod tasks;
use std::sync::Arc;
pub use tasks::MemberTaskEdit;

pub const DEFAULT_SWARM_MAX_TURNS: i64 = 32;
pub const DEFAULT_SWARM_MAX_TOKENS: i64 = 400_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmSnapshot {
    pub session: SwarmSessionRecord,
    pub members: Vec<SwarmMemberRecord>,
    pub tasks: Vec<SwarmTaskRecord>,
    pub board: Vec<SwarmBoardPostRecord>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSwarmCoordinatorInput {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub role: String,
    pub provider: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub profile_id: String,
    #[serde(default)]
    pub profile_revision: Option<String>,
    #[serde(default)]
    pub instance_id: String,
    #[serde(default)]
    pub policy: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSwarmMemberInput {
    pub name: String,
    #[serde(default)]
    pub role: String,
    pub provider: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub profile_id: String,
    #[serde(default)]
    pub profile_revision: Option<String>,
    #[serde(default)]
    pub instance_id: String,
    #[serde(default)]
    pub workspace_mode: String, // "inherit" | "worktree"
    #[serde(default)]
    pub policy: String,
    #[serde(default)]
    pub brief: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSwarmInput {
    #[serde(default)]
    pub snapshot_stamp: String,
    #[serde(default)]
    pub include_paths: Option<Vec<String>>,
    #[serde(default)]
    pub start_coordinator: bool,
    #[serde(default)]
    pub repo_id: String,
    pub base_worktree_id: String,
    pub title: String,
    #[serde(default)]
    pub goal: String,
    #[serde(default)]
    pub max_turns: Option<i64>,
    #[serde(default)]
    pub max_tokens: Option<i64>,
    #[serde(default)]
    pub coordinator: Option<CreateSwarmCoordinatorInput>,
    #[serde(default)]
    pub members: Vec<CreateSwarmMemberInput>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddSwarmMemberInput {
    pub swarm_id: String,
    pub name: String,
    #[serde(default)]
    pub role: String,
    pub provider: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub profile_id: String,
    #[serde(default)]
    pub instance_id: String,
    #[serde(default)]
    pub workspace_mode: String,
    #[serde(default)]
    pub policy: String,
    #[serde(default)]
    pub brief: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertSwarmTaskInput {
    pub swarm_id: String,
    #[serde(default)]
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub owner_member: String,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub result_summary: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmMergeMemberResult {
    pub merged: bool,
    #[serde(default)]
    pub dry_run: bool,
    pub member_id: String,
    pub member_name: String,
    pub source_branch: String,
    pub target_branch: String,
    pub source_head: String,
    pub target_head: String,
    pub preflight: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub preview_revision: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub commit_sha: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub checkpoint_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verification_ok: Option<bool>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub verification_output: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conflict_files: Vec<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub diff_summary: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub diff_patch: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub message: String,
}

pub fn validate_member_name(raw: &str) -> Result<String, String> {
    let name = raw.trim().to_ascii_lowercase();
    if name.is_empty() || name.len() > 24 {
        return Err("member name must be 1..=24 characters".into());
    }
    if matches!(name.as_str(), "all" | "system" | "user" | "human") {
        return Err(format!("member name '{name}' is reserved"));
    }
    let bytes = name.as_bytes();
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return Err("member name must start with a lowercase letter or digit".into());
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-' || *b == b'_')
    {
        return Err("member name may only contain lowercase letters, digits, '-' and '_'".into());
    }
    Ok(name)
}

/// Extracts `@member` and `@all` mentions from a board message, deduplicated in order.
pub fn extract_mentions(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        if chars[i] == '@' {
            let prev_ok = i == 0 || !chars[i - 1].is_ascii_alphanumeric();
            if prev_ok {
                let start = i + 1;
                let mut end = start;
                while end < chars.len()
                    && (chars[end].is_ascii_alphanumeric()
                        || chars[end] == '-'
                        || chars[end] == '_')
                {
                    end += 1;
                }
                if end > start {
                    let mention: String = chars[start..end]
                        .iter()
                        .collect::<String>()
                        .to_ascii_lowercase();
                    if seen.insert(mention.clone()) {
                        out.push(mention);
                    }
                    i = end;
                    continue;
                }
            }
        }
        i += 1;
    }
    out
}

pub fn resolve_wakeup_targets(
    members: &[SwarmMemberRecord],
    from_member: &str,
    mentions: &[String],
) -> Vec<SwarmMemberRecord> {
    if mentions.is_empty() {
        return Vec::new();
    }
    let mention_all = mentions.iter().any(|m| m == "all");
    let mention_set: HashSet<&str> = mentions.iter().map(String::as_str).collect();
    let sender = from_member.trim().to_ascii_lowercase();
    members
        .iter()
        .filter(|m| {
            let mname = m.name.to_ascii_lowercase();
            mname != sender
                && m.state != "killed"
                && m.state != "done"
                && (mention_all || mention_set.contains(mname.as_str()))
        })
        .cloned()
        .collect()
}

fn validate_mode(mode: &str, has_git: bool) -> Result<&'static str, String> {
    match mode.trim().to_ascii_lowercase().as_str() {
        "worktree" if has_git => Ok("worktree"),
        "worktree" => Err("This directory cannot create an isolated Git worktree".into()),
        "" | "inherit" => Ok("inherit"),
        _ => Err("Unknown workspace isolation mode".into()),
    }
}

fn rand_hex_short(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

pub struct SwarmCoordinator {
    pub store: Arc<Store>,
    pub git: Arc<GitManager>,
    pub agent: Arc<AgentManager>,
    pub bus: Arc<EventBus>,
    lifecycle: std::sync::Mutex<()>,
}

impl SwarmCoordinator {
    pub fn new(
        store: Arc<Store>,
        git: Arc<GitManager>,
        agent: Arc<AgentManager>,
        bus: Arc<EventBus>,
    ) -> Arc<Self> {
        let coordinator = Arc::new(Self {
            store,
            git,
            agent,
            bus,
            lifecycle: std::sync::Mutex::new(()),
        });
        let weak = Arc::downgrade(&coordinator);
        coordinator.agent.set_swarm_status_hook(Arc::new(move |id| {
            if let Some(swarm) = weak.upgrade() {
                swarm.publish_swarm_updated(id);
            }
        }));
        coordinator
    }

    pub fn list_swarms(&self, repo_id: &str) -> Result<Vec<SwarmSessionRecord>, String> {
        self.store.list_swarms(repo_id).map_err(|e| e.to_string())
    }

    pub fn list_board(
        &self,
        swarm_id: &str,
        since_seq: i64,
        limit: i64,
    ) -> Result<Vec<SwarmBoardPostRecord>, String> {
        self.store
            .list_swarm_board(swarm_id, since_seq, limit)
            .map_err(|e| e.to_string())
    }

    pub fn get_snapshot(&self, swarm_id: &str) -> Result<SwarmSnapshot, String> {
        let session = self.store.get_swarm(swarm_id).map_err(|e| e.to_string())?;
        let members = self
            .store
            .list_swarm_members(swarm_id)
            .map_err(|e| e.to_string())?;
        let tasks = self
            .store
            .list_swarm_tasks(swarm_id)
            .map_err(|e| e.to_string())?;
        let board = self
            .store
            .recent_swarm_board(swarm_id, 0, 200)
            .map_err(|e| e.to_string())?;
        Ok(SwarmSnapshot {
            session,
            members,
            tasks,
            board,
        })
    }

    fn publish_swarm_updated(&self, swarm_id: &str) {
        if let Ok(snap) = self.get_snapshot(swarm_id) {
            self.bus
                .publish_ephemeral(EVENT_SWARM_UPDATED, &json!({ "swarm": snap }));
        }
    }

    pub async fn create_swarm(
        self: &Arc<Self>,
        input: CreateSwarmInput,
        subject: &str,
        authorized: impl Fn() -> bool + Send + Sync,
    ) -> Result<SwarmSnapshot, String> {
        let title = input.title.trim();
        if title.is_empty() {
            return Err("swarm title is required".into());
        }
        let base_wt = self
            .git
            .get_worktree(input.base_worktree_id.trim())
            .map_err(|e| format!("base worktree not found: {e}"))?;
        if !input.repo_id.trim().is_empty() && input.repo_id.trim() != base_wt.repo_id {
            return Err("The base checkout belongs to a different project.".into());
        }
        if !authorized() || base_wt.status != "ready" {
            return Err("Swarm access or checkout changed".into());
        }
        if input.max_turns.is_some_and(|n| !(1..=500).contains(&n))
            || input
                .max_tokens
                .is_some_and(|n| !(5_000..=20_000_000).contains(&n))
        {
            return Err("Swarm budgets must be 1–500 turns and 5000–20000000 tokens".into());
        }
        let reviewed = !input.snapshot_stamp.is_empty();
        if reviewed != input.include_paths.is_some()
            || (input.start_coordinator
                && (!reviewed || input.coordinator.is_none() || input.goal.trim().is_empty()))
        {
            return Err("Review the selected checkout and goal before starting".into());
        }
        let initial_turns = usize::from(input.start_coordinator)
            + input.members.iter().filter(|m| !m.brief.trim().is_empty()).count();
        if reviewed && initial_turns > input.max_turns.unwrap_or(DEFAULT_SWARM_MAX_TURNS) as usize {
            return Err("Increase the turn budget for the first dispatch.".into());
        }
        let mut names = HashSet::new();
        if let Some(coordinator) = &input.coordinator {
            let name = if coordinator.name.trim().is_empty() {
                "coordinator"
            } else {
                &coordinator.name
            };
            names.insert(validate_member_name(name)?);
            if coordinator.provider.trim().is_empty() {
                return Err("coordinator provider is required".into());
            }
        }
        // Refuse invalid isolation requests before creating any members or branches.
        for member in &input.members {
            if member.provider.trim().is_empty()
                || !names.insert(validate_member_name(&member.name)?)
            {
                return Err("Invalid or duplicate swarm member".into());
            }
            validate_mode(&member.workspace_mode, base_wt.git_enabled())?;
        }
        let repo_id = if input.repo_id.trim().is_empty() {
            base_wt.repo_id.clone()
        } else {
            input.repo_id.trim().to_string()
        };
        let swarm_id = format!("sw_{}", rand_hex_short(10));
        let max_turns = input.max_turns.unwrap_or(DEFAULT_SWARM_MAX_TURNS);
        let max_tokens = input.max_tokens.unwrap_or(DEFAULT_SWARM_MAX_TOKENS);
        let mut session = SwarmSessionRecord {
            id: swarm_id.clone(),
            repo_id,
            base_worktree_id: base_wt.id.clone(),
            target_branch: base_wt.branch.clone(),
            title: title.to_string(),
            goal: input.goal.trim().to_string(),
            coordinator_member_id: String::new(),
            status: "active".to_string(),
            max_turns,
            max_tokens,
            used_turns: 0,
            used_tokens: 0,
            created_at: Utc::now().to_rfc3339(),
            updated_at: Utc::now().to_rfc3339(),
        };
        let mut participants = Vec::with_capacity(names.len());
        let has_lead = input.coordinator.is_some();
        let mut revisions = Vec::with_capacity(names.len());
        if let Some(c) = input.coordinator {
            revisions.push(c.profile_revision);
            participants.push(AddSwarmMemberInput {
                swarm_id: swarm_id.clone(),
                name: if c.name.trim().is_empty() {
                    "coordinator".into()
                } else {
                    c.name
                },
                role: if c.role.trim().is_empty() {
                    "Coordinator".into()
                } else {
                    c.role
                },
                provider: c.provider,
                model: c.model,
                profile_id: c.profile_id,
                instance_id: c.instance_id,
                workspace_mode: "inherit".into(),
                policy: c.policy,
                brief: String::new(),
            });
        }
        for m in input.members {
            revisions.push(m.profile_revision);
            participants.push(AddSwarmMemberInput {
                swarm_id: swarm_id.clone(),
                name: m.name,
                role: m.role,
                provider: m.provider,
                model: m.model,
                profile_id: m.profile_id,
                instance_id: m.instance_id,
                workspace_mode: m.workspace_mode,
                policy: m.policy,
                brief: m.brief,
            });
        }
        // Check every recipient before starting any work. A reviewed request
        // cannot silently fall back to a different model while copying files.
        let pin = |m: &AddSwarmMemberInput| {
            self.agent
                .prepare_candidate(
                    CreateThreadOptions {
                        worktree_id: base_wt.id.clone(),
                        provider: m.provider.trim().into(),
                        model: m.model.trim().into(),
                        profile_id: m.profile_id.trim().into(),
                        instance_id: m.instance_id.trim().into(),
                        policy: m.policy.trim().into(),
                        ..Default::default()
                    },
                    subject,
                )
                .map_err(|e| e.to_string())
        };
        let mut pins = Vec::new();
        if reviewed {
            for (m, approved) in participants.iter_mut().zip(revisions) {
                let (opts, expected) = pin(m)?;
                // A selected ID can now belong to a different endpoint. Bind the
                // preview to the version the user actually saw, before any copy.
                if (input.start_coordinator && m.provider.trim() == "api" && approved.is_none())
                    || approved.is_some_and(|revision| {
                        revision.is_empty()
                            || m.profile_id.trim() != opts.profile_id
                            || self.agent.profiles.get_raw(&opts.profile_id)
                                .is_none_or(|p| p.updated_at != revision)
                    })
                {
                    return Err("Model profile changed. Review the team again.".into());
                }
                m.model = opts.model;
                m.profile_id = opts.profile_id;
                m.instance_id = opts.instance_id;
                pins.push(expected);
            }
        }
        let lease = if reviewed {
            Some(
                self.git
                    .try_acquire_checkout_lease(&base_wt.id, "prepare swarm")
                    .map_err(|e| e.to_string())?,
            )
        } else {
            None
        };
        let isolated = participants
            .iter()
            .any(|p| p.workspace_mode.trim().eq_ignore_ascii_case("worktree"));
        let baseline = if reviewed && isolated {
            Some(
                self.git
                    .freeze_delivery(
                        &swarm_id,
                        &base_wt,
                        &input.snapshot_stamp,
                        input.include_paths.as_deref(),
                    )
                    .await
                    .map_err(|e| e.to_string())?,
            )
        } else {
            if input
                .include_paths
                .as_ref()
                .is_some_and(|paths| !paths.is_empty())
            {
                return Err("Only isolated members can receive a snapshot".into());
            }
            None
        };
        if reviewed
            && !isolated
            && self
                .git
                .source_snapshot(&base_wt)
                .await
                .map_err(|e| e.to_string())?
                .stamp
                != input.snapshot_stamp
        {
            return Err("Checkout changed. Review the source again.".into());
        }
        let mut roster = Vec::with_capacity(participants.len());
        let mut posts = Vec::new();
        let mut start = Vec::new();
        if !session.goal.is_empty() {
            posts.push(SwarmBoardPostRecord {
                swarm_id: swarm_id.clone(),
                from_member: "system".into(),
                kind: "system".into(),
                text: format!("Swarm initialized. Goal: {}", session.goal),
                ..Default::default()
            });
        }
        for (i, person) in participants.iter().enumerate() {
            if !authorized() {
                return Err("Swarm authorization changed".into());
            }
            let member = self
                .prepare_member(&session, person, None, baseline.as_ref())
                .await?;
            if has_lead && i == 0 {
                session.coordinator_member_id.clone_from(&member.id);
                if input.start_coordinator {
                    start.push(member.name.clone());
                }
            }
            if !person.brief.trim().is_empty() {
                start.push(member.name.clone());
                posts.push(SwarmBoardPostRecord {
                    swarm_id: swarm_id.clone(),
                    from_member: "user".into(),
                    kind: "brief".into(),
                    text: format!("@{} {}", member.name, person.brief.trim()),
                    mentions: vec![member.name.clone()],
                    ..Default::default()
                });
            }
            roster.push(member);
        }
        if let Some(b) = &baseline {
            self.git.verify_source(b).await.map_err(|e| e.to_string())?;
        } else if reviewed
            && self
                .git
                .source_snapshot(&base_wt)
                .await
                .map_err(|e| e.to_string())?
                .stamp
                != input.snapshot_stamp
        {
            return Err("Checkout changed. Review the source again.".into());
        }
        let mut launches = HashMap::new();
        for ((person, member), mut expected) in participants.iter().zip(&roster).zip(pins) {
            if pin(person)?.1 != expected {
                return Err("Member settings changed. Review the team again.".into());
            }
            // Only the team role and the explicitly requested copy may differ.
            // Keep the original actor, access revision and deployment until
            // prompt admission, including while earlier members are starting.
            expected["role"] = json!(format!("swarm:{swarm_id}:{}", member.name));
            if member.workspace_mode == "worktree" {
                let wt = self.store.get_worktree(&member.worktree_id, false)
                    .map_err(|e| e.to_string())?;
                let (checkout, branch) = self.git.delivery_checkout(&wt).map_err(|e| e.to_string())?;
                expected["worktreeId"] = json!(wt.id);
                expected["checkout"] = json!(checkout);
                expected["checkoutBranch"] = json!(branch);
            }
            let thread = self.agent.get_thread(&member.thread_id).map_err(|e| e.to_string())?;
            if self.agent.queue_snapshot(&thread, subject).map_err(|e| e.to_string())? != expected {
                return Err("Member settings changed. Review the team again.".into());
            }
            launches.insert(member.name.clone(), expected);
        }
        if !authorized() {
            return Err("Swarm authorization changed".into());
        }
        self.store
            .insert_swarm_group(session, roster, posts)
            .map_err(|e| e.to_string())?;
        drop(lease);
        // The goal and every initial brief are now visible to the first recipient.
        // Embedded @mentions in a brief do not grant additional wakeups.
        for name in start {
            let expected = launches.get(&name);
            if !authorized() || (reviewed && expected.is_none())
                || !matches!(self.wake_with_recipient(&swarm_id, &name, expected).await, Ok(true))
            {
                let _ = self.store.append_swarm_post(SwarmBoardPostRecord {
                    swarm_id: swarm_id.clone(), from_member:"system".into(), kind:"system".into(),
                    text:format!("@{name} did not start. Check permissions, availability and budget before sending another instruction."),
                    ..Default::default()
                });
            }
        }
        self.publish_swarm_updated(&swarm_id);
        self.get_snapshot(&swarm_id)
    }

    pub async fn add_member(
        self: &Arc<Self>,
        input: AddSwarmMemberInput,
    ) -> Result<(SwarmMemberRecord, SwarmSnapshot), String> {
        let session = self
            .store
            .get_swarm(input.swarm_id.trim())
            .map_err(|e| e.to_string())?;
        if session.status == "aborted" || session.status == "completed" {
            return Err(format!("cannot add member to {} swarm", session.status));
        }
        let (member, _) = self.add_member_internal(&session, input, None).await?;
        self.publish_swarm_updated(&session.id);
        let snap = self.get_snapshot(&session.id)?;
        Ok((member, snap))
    }

    /// Agent-spawned members remain capped by the live coordinator. A parent
    /// identity is bound by the host, never deserialized from client options.
    pub async fn spawn_member(
        self: &Arc<Self>,
        parent: &str,
        mut input: AddSwarmMemberInput,
    ) -> Result<SwarmMemberRecord, String> {
        let session = self
            .store
            .get_swarm(&input.swarm_id)
            .map_err(|e| e.to_string())?;
        let lead = self
            .store
            .list_swarm_members(&session.id)
            .map_err(|e| e.to_string())?
            .into_iter()
            .find(|m| m.thread_id == parent && m.id == session.coordinator_member_id)
            .ok_or("Only the coordinator may spawn workers")?;
        if session.status != "active"
            || self
                .store
                .active_swarm_identity(parent)
                .map_err(|e| e.to_string())?
                != Some((session.id.clone(), lead.name))
        {
            return Err("The coordinator is no longer active".into());
        }
        let th = self.store.get_thread(parent).map_err(|e| e.to_string())?;
        let requested = if input.policy.trim().is_empty() {
            POLICY_AUTO
        } else {
            &input.policy
        };
        input.policy = rover_agent::delegation::clamp_child_policy(
            self.agent.effective_policy_ceiling(&th),
            requested,
            "delegate",
        )
        .to_string();
        let (member, _) = self
            .add_member_internal(&session, input, Some(parent))
            .await?;
        self.publish_swarm_updated(&session.id);
        Ok(member)
    }

    async fn add_member_internal(
        self: &Arc<Self>,
        session: &SwarmSessionRecord,
        input: AddSwarmMemberInput,
        parent: Option<&str>,
    ) -> Result<(SwarmMemberRecord, Vec<String>), String> {
        let name = validate_member_name(&input.name)?;
        let provider = input.provider.trim().to_string();
        if provider.is_empty() {
            return Err("member provider is required".into());
        }
        let existing = self
            .store
            .list_swarm_members(&session.id)
            .map_err(|e| e.to_string())?;
        if existing.iter().any(|m| m.name == name) {
            return Err(format!("member '@{name}' already exists in this swarm"));
        }

        let prepared = self.prepare_member(session, &input, parent, None).await?;
        let member = self
            .store
            .upsert_swarm_member(prepared)
            .map_err(|e| e.to_string())?;
        let mut woken = Vec::new();
        if !input.brief.trim().is_empty() {
            let (_, woke) = self
                .post_message(
                    &session.id,
                    "coordinator",
                    "brief",
                    &format!("@{name} {}", input.brief.trim()),
                    Vec::new(),
                )
                .await?;
            woken = woke;
        }
        Ok((member, woken))
    }

    async fn prepare_member(
        &self,
        session: &SwarmSessionRecord,
        input: &AddSwarmMemberInput,
        parent: Option<&str>,
        baseline: Option<&rover_git::delivery::Baseline>,
    ) -> Result<SwarmMemberRecord, String> {
        let name = validate_member_name(&input.name)?;
        let provider = input.provider.trim().to_string();
        let base_wt = self
            .git
            .get_worktree(&session.base_worktree_id)
            .map_err(|e| e.to_string())?;
        let ws_mode = validate_mode(&input.workspace_mode, base_wt.git_enabled())?;

        let target_wt_id = if ws_mode == "worktree" {
            if base_wt.repo_id == session.repo_id && !base_wt.repo_id.is_empty() {
                let short_sw = &session.id;
                let branch = format!("wt/swarm-{short_sw}-{name}");
                let wt = if let Some(b) = baseline {
                    self.git
                        .copy_baseline(b, &branch, &format!("swarm-{name}"))
                        .await
                } else {
                    self.git
                        .create_worktree(CreateWorktreeOptions {
                            repo_id: base_wt.repo_id.clone(),
                            branch,
                            base_branch: base_wt.branch.clone(),
                            name: format!("swarm-{name}"),
                            target_id: base_wt.target_id.clone(),
                            run_setup: false,
                            trust_setup: false,
                        })
                        .await
                }
                .map_err(|e| format!("failed to create isolated swarm worktree: {e}"))?;
                wt.id
            } else {
                return Err("Could not validate the isolated checkout".into());
            }
        } else {
            session.base_worktree_id.clone()
        };

        let policy = if input.policy.trim().is_empty() {
            POLICY_AUTO.to_string()
        } else {
            normalize_policy(&input.policy).to_string()
        };
        let role_label = if input.role.trim().is_empty() {
            name.clone()
        } else {
            input.role.trim().to_string()
        };

        let thread = self
            .agent
            .create_thread(CreateThreadOptions {
                worktree_id: target_wt_id.clone(),
                title: format!("Swarm · @{name} ({role_label})"),
                provider: provider.clone(),
                model: input.model.trim().to_string(),
                profile_id: input.profile_id.trim().to_string(),
                instance_id: input.instance_id.trim().to_string(),
                view_mode: "chat".into(),
                policy: policy.clone(),
                reasoning_effort: String::new(),
                role_id: format!("swarm:{}:{name}", session.id),
                parent_thread_id: parent.unwrap_or_default().to_owned(),
            })
            .map_err(|e| e.to_string())?;

        let now = Utc::now().to_rfc3339();
        Ok(SwarmMemberRecord {
            id: format!("sm_{}", rand_hex_short(10)),
            swarm_id: session.id.clone(),
            name,
            role: role_label,
            provider,
            model: thread.model,
            profile_id: thread.profile_id,
            instance_id: thread.instance_id,
            thread_id: thread.id,
            worktree_id: target_wt_id,
            workspace_mode: ws_mode.to_owned(),
            policy,
            state: "waiting".into(),
            created_at: now.clone(),
            updated_at: now,
            ..Default::default()
        })
    }

    pub async fn post_message(
        self: &Arc<Self>,
        swarm_id: &str,
        from_member: &str,
        kind: &str,
        text: &str,
        attachments: Vec<String>,
    ) -> Result<(SwarmBoardPostRecord, Vec<String>), String> {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Err("board post text cannot be empty".into());
        }
        let session = self.store.get_swarm(swarm_id).map_err(|e| e.to_string())?;
        if !matches!(session.status.as_str(), "active" | "paused") {
            return Err("This swarm is closed".into());
        }
        let sender = if from_member.trim().is_empty() {
            "user".to_string()
        } else {
            from_member.trim().to_ascii_lowercase()
        };
        let mentions = extract_mentions(trimmed);
        let post_kind = if kind.trim().is_empty() {
            "post".to_string()
        } else {
            kind.trim().to_string()
        };

        let post = self
            .store
            .append_swarm_post(SwarmBoardPostRecord {
                seq: 0,
                swarm_id: swarm_id.to_string(),
                from_member: sender.clone(),
                mentions: mentions.clone(),
                kind: post_kind.clone(),
                text: trimmed.to_string(),
                attachments,
                created_at: Utc::now().to_rfc3339(),
            })
            .map_err(|e| e.to_string())?;

        self.bus.publish_ephemeral(
            EVENT_SWARM_BOARD_POSTED,
            &json!({ "swarmId": swarm_id, "post": post }),
        );

        let members = self
            .store
            .list_swarm_members(swarm_id)
            .map_err(|e| e.to_string())?;

        // Mark sender ready for merge when posting a merge_request
        if post_kind == "merge_request" {
            if let Some(m) = members.iter().find(|m| m.name == sender) {
                self.store
                    .set_swarm_merge_state(swarm_id, &m.id, "ready")
                    .map_err(|e| e.to_string())?;
            }
        }

        let mut woken_members = Vec::new();
        if session.status == "active" {
            let targets = resolve_wakeup_targets(&members, &sender, &mentions);
            for target in targets {
                match self.wake_member(&session.id, &target.name).await {
                    Ok(true) => woken_members.push(target.name),
                    Ok(false) => {}
                    Err(_) => {
                        // The durable post was accepted. Report failed dispatch separately
                        // so a retry never duplicates a message to all other recipients.
                        self.store.append_swarm_post(SwarmBoardPostRecord{
                            swarm_id:session.id.clone(),from_member:"system".into(),kind:"system".into(),
                            text:format!("Could not wake @{}. Check its settings and budget before retrying.",target.name),
                            ..Default::default()
                        }).map_err(|e|e.to_string())?;
                    }
                }
            }
        }

        self.publish_swarm_updated(swarm_id);
        Ok((post, woken_members))
    }

    /// Event-driven zero-token wakeup: delivers ONLY unseen board delta messages
    /// (`seq > last_seen_seq`) + assigned tasks to the target member's native thread.
    pub async fn wake_member(
        self: &Arc<Self>,
        swarm_id: &str,
        member_name: &str,
    ) -> Result<bool, String> {
        self.wake_with_recipient(swarm_id, member_name, None).await
    }

    async fn wake_with_recipient(
        self: &Arc<Self>,
        swarm_id: &str,
        member_name: &str,
        expected: Option<&serde_json::Value>,
    ) -> Result<bool, String> {
        let session = self.store.get_swarm(swarm_id).map_err(|e| e.to_string())?;
        // Advisory check only. The actual reservation is in Store::accept_prompt.
        if session.status != "active"
            || session.used_turns >= session.max_turns
            || session.used_tokens >= session.max_tokens
        {
            return Ok(false);
        }

        let members = self
            .store
            .list_swarm_members(swarm_id)
            .map_err(|e| e.to_string())?;
        let Some(member) = members
            .into_iter()
            .find(|m| m.name.eq_ignore_ascii_case(member_name))
        else {
            return Ok(false);
        };
        if matches!(member.state.as_str(), "killed" | "done" | "blocked") {
            return Ok(false);
        }
        if self.agent.is_thread_running(&member.thread_id) {
            return Ok(false);
        }

        let mut delta_posts = self
            .store
            .recent_swarm_board(swarm_id, member.last_seen_seq, 51)
            .map_err(|e| e.to_string())?;
        let tasks = self
            .store
            .list_swarm_tasks(swarm_id)
            .map_err(|e| e.to_string())?;
        let my_tasks: Vec<&SwarmTaskRecord> = tasks
            .iter()
            .filter(|t| t.owner_member.eq_ignore_ascii_case(&member.name) && t.status != "done")
            .collect();

        let latest_seq = delta_posts
            .last()
            .map(|p| p.seq)
            .unwrap_or(member.last_seen_seq);

        let mut prompt = format!(
            "[PrismRover Swarm · {} · You are @{} ({}, provider={}, workspace={})]\nGoal: {}\nUse `swarm_board_post` to coordinate with teammates (use @name or @all), `swarm_task_update` to update tasks, and `swarm_request_merge` when your isolated branch is ready for review.\n",
            session.title,
            member.name,
            member.role,
            member.provider,
            member.workspace_mode,
            session.goal
        );
        if !my_tasks.is_empty() {
            prompt.push_str("\nAssigned Tasks:\n");
            for t in my_tasks {
                prompt.push_str(&format!(
                    "- [{} · {}] {}: {}\n",
                    t.id, t.status, t.title, t.description
                ));
            }
        }
        if !delta_posts.is_empty() {
            if delta_posts.len() > 50 {
                delta_posts.remove(0);
                prompt.push_str(&format!("\nShowing 50 latest posts. Use swarm_board_read with sinceSeq={} for earlier posts.\n",member.last_seen_seq));
            }
            prompt.push_str("\nNew Board Messages:\n");
            for p in &delta_posts {
                prompt.push_str(&format!(
                    "#{} @{} [{}]: {}\n",
                    p.seq, p.from_member, p.kind, p.text
                ));
            }
        }

        self.agent
            .prompt_swarm(
                PromptOptions {
                    grill_me: false,
                    thread_id: member.thread_id.clone(),
                    text: prompt,
                    mode: "execute".into(),
                    attachments: Vec::new(),
                    trigger_provenance: format!("Swarm · {}", session.title),
                },
                member.turn_count,
                latest_seq,
                expected,
            )
            .map_err(|e| e.to_string())?;
        Ok(true)
    }

    fn transition(
        &self,
        swarm_id: &str,
        target: &str,
    ) -> Result<(SwarmSessionRecord, Vec<String>), String> {
        // Serialize resume with cancellation. New turn admission checks the same
        // session status transactionally, including prompts from other entry points.
        let _guard = self
            .lifecycle
            .lock()
            .map_err(|_| "swarm transition unavailable")?;
        let session = self
            .store
            .transition_swarm(swarm_id, target)
            .map_err(|e| e.to_string())?;
        let mut cancelled = Vec::new();
        if target != "active" {
            let members = self
                .store
                .list_swarm_members(swarm_id)
                .map_err(|e| e.to_string())?;
            for m in members {
                if self
                    .agent
                    .cancel_turn(&m.thread_id)
                    .map_err(|e| e.to_string())?
                {
                    cancelled.push(m.thread_id);
                }
            }
        }
        self.publish_swarm_updated(swarm_id);
        Ok((session, cancelled))
    }

    pub fn pause_swarm(&self, swarm_id: &str) -> Result<SwarmSessionRecord, String> {
        self.transition(swarm_id, "paused").map(|(s, _)| s)
    }

    pub fn resume_swarm(&self, swarm_id: &str) -> Result<SwarmSessionRecord, String> {
        self.transition(swarm_id, "active").map(|(s, _)| s)
    }

    pub fn abort_swarm(&self, swarm_id: &str) -> Result<(SwarmSessionRecord, Vec<String>), String> {
        self.transition(swarm_id, "aborted")
    }

    /// Previews or merges an isolated coding member's branch into the Swarm's target worktree.
    /// Callers MUST enforce `assert_checkout_idle_for_worktree` on BOTH target and member worktrees
    /// before invoking this method!
    pub async fn merge_member(
        &self,
        swarm_id: &str,
        member_id_or_name: &str,
        confirmed: bool,
        preview_revision: Option<&str>,
        actor: &str,
    ) -> Result<SwarmMergeMemberResult, String> {
        let session = self.store.get_swarm(swarm_id).map_err(|e| e.to_string())?;
        let members = self
            .store
            .list_swarm_members(swarm_id)
            .map_err(|e| e.to_string())?;
        let member = members
            .into_iter()
            .find(|m| m.id == member_id_or_name)
            .ok_or_else(|| format!("swarm member '{member_id_or_name}' not found"))?;

        if member.workspace_mode != "worktree" || member.worktree_id == session.base_worktree_id {
            return Err(format!(
                "member '@{}' does not own an isolated worktree branch to merge",
                member.name
            ));
        }
        let target_wt = self
            .git
            .get_worktree(&session.base_worktree_id)
            .map_err(|e| e.to_string())?;
        let member_wt = self
            .git
            .get_worktree(&member.worktree_id)
            .map_err(|e| e.to_string())?;
        if !target_wt.git_enabled() || !member_wt.git_enabled() {
            return Err("merge requires git-enabled worktrees".into());
        }

        let target_path = Path::new(&target_wt.path);
        let git_bin = self.git.git_bin();
        let plan = review::Review::prepare(
            &self.git, &target_wt, &member_wt, swarm_id, &member.id, actor,
        )
        .await?;
        if !confirmed {
            return Ok(SwarmMergeMemberResult {
                merged: false,
                dry_run: true,
                member_id: member.id,
                member_name: member.name,
                source_branch: member_wt.branch,
                target_branch: target_wt.branch,
                source_head: plan.source.head,
                target_head: plan.target.head,
                preflight: plan.state.to_owned(),
                preview_revision: plan.revision,
                commit_sha: String::new(),
                checkpoint_id: String::new(),
                // Conflict checks are not tests.
                verification_ok: None,
                verification_output: String::new(),
                conflict_files: plan.conflicts,
                diff_summary: plan.stat,
                diff_patch: plan.patch,
                message: String::new(),
            });
        }
        if plan.state != "ready"
            || plan.revision.is_empty()
            || preview_revision != Some(plan.revision.as_str())
        {
            return Err("Merge preview expired or blocked. Review both branches again.".into());
        }

        // 4. Double-check fail-closed checkout idle guard on BOTH target and member worktrees
        //    at the execution path before creating backup or mutating disk.
        self.verify_worktree_idle_fail_closed(
            &target_wt.path,
            "swarm.mergeMember (target worktree)",
        )?;
        self.verify_worktree_idle_fail_closed(
            &member_wt.path,
            "swarm.mergeMember (member worktree)",
        )?;

        let pre_merge_head = plan.target.head.clone();
        let pre_merge_index_tree = self
            .git
            .staged_tree(target_path)
            .await
            .map_err(|e| format!("merge aborted: unable to snapshot target index tree: {e}"))?;

        // 5. Mandatory hidden Git backup checkpoint on target worktree BEFORE merging.
        //    If backup fails or cannot be verified, abort with ZERO mutation to target!
        let checkpoint = self
            .git
            .create_merge_backup(
                &member.thread_id,
                &target_wt.id,
                member.turn_count as i32,
                &format!("Pre-merge Swarm @{}", member.name),
            )
            .await
            .map_err(|e| {
                format!(
                    "merge aborted: failed to create pre-merge safety backup checkpoint on target worktree: {e}"
                )
            })?;
        if checkpoint.id.trim().is_empty()
            || checkpoint.commit_sha.trim().is_empty()
            || checkpoint.git_ref.trim().is_empty()
        {
            return Err(
                "merge aborted: pre-merge safety backup checkpoint returned incomplete metadata"
                    .into(),
            );
        }
        let verified_cp_sha = review::read(
            git_bin,
            target_path,
            &["rev-parse", "--verify", "--quiet", &checkpoint.git_ref],
        )
        .await
        .map_err(|e| {
            format!(
                "merge aborted: pre-merge safety backup ref '{}' could not be verified: {e}",
                checkpoint.git_ref
            )
        })?;
        if verified_cp_sha.trim() != checkpoint.commit_sha {
            return Err(format!(
                "merge aborted: pre-merge safety backup ref '{}' resolved to unexpected commit",
                checkpoint.git_ref
            ));
        }
        let checkpoint_id = checkpoint.id.clone();

        // Re-verify idle guard right before executing `git merge`.
        self.verify_worktree_idle_fail_closed(
            &target_wt.path,
            "swarm.mergeMember (target worktree)",
        )?;
        self.verify_worktree_idle_fail_closed(
            &member_wt.path,
            "swarm.mergeMember (member worktree)",
        )?;

        // 6. Execute `--no-ff` merge inside target worktree and strictly verify abort on failure.
        let merge_msg = format!(
            "merge(swarm): integrate @{} ({}) into {}",
            member.name, member_wt.branch, target_wt.branch
        );
        plan.recheck(&self.git, &target_wt, &member_wt).await?;
        let merge_out = review::output(
            git_bin,
            target_path,
            &[
                "merge",
                "--no-ff",
                "--no-edit",
                "--no-autostash",
                "--no-overwrite-ignore",
                "-m",
                &merge_msg,
                "--",
                &plan.source.head,
            ],
        )
        .await;
        if !merge_out.as_ref().is_ok_and(|out| out.status.success()) {
            // Never abort an unrelated merge. If Git failed before returning
            // an exit status the outcome must be verified by a human.
            let ours = review::pending_merge(git_bin, target_path).await;
            let stuck = match ours {
                Ok(false) => merge_out.is_err(),
                Ok(true) => {
                    let source = review::read(
                        git_bin,
                        target_path,
                        &["rev-parse", "--verify", "MERGE_HEAD"],
                    )
                    .await;
                    !source.is_ok_and(|head| head.trim() == plan.source.head)
                        || !review::output(git_bin, target_path, &["merge", "--abort"])
                            .await
                            .is_ok_and(|out| out.status.success())
                }
                Err(_) => true,
            };
            if stuck {
                let _ = self
                    .store
                    .set_swarm_merge_state(swarm_id, &member.id, "abort_failed");
                self.publish_swarm_updated(swarm_id);
                return Err(format!(
                    "Cannot confirm git merge --abort. Manual inspection and manual recovery required. Backup {checkpoint_id} preserved."
                ));
            }
            // Strictly verify post-abort clean state: MERGE_HEAD gone, HEAD unchanged,
            // real index tree unchanged, and zero unmerged index entries.
            let verify_err = verify_clean_post_abort_state(
                git_bin,
                target_path,
                &pre_merge_head,
                &pre_merge_index_tree,
            )
            .await
            .err();
            if let Some(reason) = verify_err {
                let _ = self
                    .store
                    .set_swarm_merge_state(swarm_id, &member.id, "abort_failed");
                self.publish_swarm_updated(swarm_id);
                return Err(format!(
                    "git merge failed and post-abort verification failed ({reason}); manual recovery required — pre-merge backup checkpoint {checkpoint_id} ({}) is preserved",
                    checkpoint.git_ref
                ));
            }

            let _ = self
                .store
                .set_swarm_merge_state(swarm_id, &member.id, "conflict");
            self.publish_swarm_updated(swarm_id);
            return Err(format!(
                "Git merge aborted. HEAD and index are unchanged. Backup {checkpoint_id} preserved."
            ));
        }

        let commit_sha = plan.verify_commit(&self.git, &target_wt).await.map_err(|_| {
            format!("Could not verify the merge outcome. Inspect Git before retrying. Backup {checkpoint_id} preserved.")
        })?;

        self.store.set_swarm_merge_state(swarm_id,&member.id,"merged").map_err(|_| {
            format!("Git created {commit_sha}, but could not record the merge. Inspect Git before retrying.")
        })?;
        let _ = self.store.append_swarm_post(SwarmBoardPostRecord {
            seq: 0,
            swarm_id: swarm_id.to_string(),
            from_member: "system".into(),
            mentions: Vec::new(),
            kind: "system".into(),
            text: format!(
                "Merged @{} ({}) into {} at commit {} (pre-merge checkpoint: {}).",
                member.name,
                member_wt.branch,
                target_wt.branch,
                &commit_sha[..commit_sha.len().min(10)],
                checkpoint_id
            ),
            attachments: Vec::new(),
            created_at: Utc::now().to_rfc3339(),
        });
        self.publish_swarm_updated(swarm_id);

        Ok(SwarmMergeMemberResult {
            merged: true,
            dry_run: false,
            member_id: member.id,
            member_name: member.name,
            source_branch: member_wt.branch,
            target_branch: target_wt.branch,
            commit_sha,
            checkpoint_id,
            source_head: plan.source.head,
            target_head: plan.target.head,
            preview_revision: String::new(),
            preflight: "merged".into(),
            verification_ok: None,
            verification_output: String::new(),
            conflict_files: Vec::new(),
            diff_summary: plan.stat,
            diff_patch: String::new(),
            message: "Branch merged cleanly into target worktree.".into(),
        })
    }
    fn verify_worktree_idle_fail_closed(
        &self,
        raw_path: &str,
        operation: &str,
    ) -> Result<(), String> {
        let canonical = rover_git::manager::resolve_checkout_canonical_path(raw_path, true)
            .map_err(|e| format!("Cannot {operation}: {e}"))?;
        let all_wts = self
            .git
            .list_worktrees("")
            .map_err(|e| format!("Cannot {operation}: failed to list worktrees ({e})"))?;
        let all_threads = self
            .store
            .list_threads("", "")
            .map_err(|e| format!("Cannot {operation}: failed to list threads ({e})"))?;
        let running = self.agent.running_thread_ids();
        rover_git::manager::verify_checkout_idle_against_threads(
            &canonical,
            &all_wts,
            &all_threads,
            &running,
            operation,
        )
        .map_err(|(_, msg)| msg)
    }
}

async fn verify_clean_post_abort_state(
    git_bin: &str,
    target_path: &Path,
    expected_head: &str,
    expected_index_tree: &str,
) -> Result<(), String> {
    if review::pending_merge(git_bin, target_path).await? {
        return Err("MERGE_HEAD still exists after merge abort".into());
    }
    let head_now = review::read(git_bin, target_path, &["rev-parse", "--verify", "HEAD"])
        .await
        .map_err(|e| format!("unable to verify target HEAD after abort: {e}"))?;
    if head_now.trim() != expected_head {
        return Err(format!(
            "target HEAD drifted after abort (expected {expected_head}, got {})",
            head_now.trim()
        ));
    }
    let unmerged = review::read(git_bin, target_path, &["ls-files", "-u"])
        .await
        .map_err(|e| format!("unable to inspect unmerged index entries after abort: {e}"))?;
    if !unmerged.trim().is_empty() {
        return Err("unmerged index entries remain after merge abort".into());
    }
    review::read(
        git_bin,
        target_path,
        &[
            "diff",
            "--cached",
            "--quiet",
            "--no-ext-diff",
            "--no-textconv",
            expected_index_tree,
            "--",
        ],
    )
    .await
    .map_err(|_| "target index tree changed or unreadable after abort".to_string())?;
    Ok(())
}

pub use rover_agent::swarm_mcp_tool_definitions;

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command as StdCommand;

    #[test]
    fn member_name_validation_and_mention_wakeup_resolution() {
        assert_eq!(validate_member_name("Coder-1").unwrap(), "coder-1");
        assert!(validate_member_name("all").is_err());
        assert!(validate_member_name("../bad").is_err());
        assert!(validate_member_name("-lead").is_err());

        let mentions =
            extract_mentions("Hey @Codex_1 and @reviewer, check email a@b.com and @codex_1!");
        assert_eq!(mentions, vec!["codex_1", "reviewer"]);

        let members = vec![
            SwarmMemberRecord {
                id: "1".into(),
                name: "architect".into(),
                state: "waiting".into(),
                ..Default::default()
            },
            SwarmMemberRecord {
                id: "2".into(),
                name: "codex_1".into(),
                state: "waiting".into(),
                ..Default::default()
            },
            SwarmMemberRecord {
                id: "3".into(),
                name: "killed_w".into(),
                state: "killed".into(),
                ..Default::default()
            },
        ];

        let woke = resolve_wakeup_targets(&members, "architect", &["all".into()]);
        assert_eq!(woke.len(), 1);
        assert_eq!(woke[0].name, "codex_1");
    }

    #[tokio::test]
    async fn p0_04_verify_clean_post_abort_state_rejects_lingering_merge_head_and_drifted_index() {
        let td = tempfile::tempdir().unwrap();
        let repo = td.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let run = |args: &[&str]| {
            let out = StdCommand::new("git")
                .current_dir(&repo)
                .args(args)
                .env("GIT_AUTHOR_NAME", "Tester")
                .env("GIT_AUTHOR_EMAIL", "test@prismrover.local")
                .env("GIT_COMMITTER_NAME", "Tester")
                .env("GIT_COMMITTER_EMAIL", "test@prismrover.local")
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };

        run(&["init", "-b", "main"]);
        run(&["config", "user.name", "Tester"]);
        run(&["config", "user.email", "test@prismrover.local"]);
        std::fs::write(repo.join("shared.txt"), "base\n").unwrap();
        run(&["add", "shared.txt"]);
        run(&["commit", "-m", "base"]);

        run(&["checkout", "-b", "feat"]);
        std::fs::write(repo.join("shared.txt"), "feat-side\n").unwrap();
        run(&["add", "shared.txt"]);
        run(&["commit", "-m", "feat change"]);

        run(&["checkout", "main"]);
        std::fs::write(repo.join("shared.txt"), "main-side\n").unwrap();
        run(&["add", "shared.txt"]);
        run(&["commit", "-m", "main change"]);

        let head_before = run(&["rev-parse", "HEAD"]);
        let index_before = run(&["write-tree"]);

        // Trigger a real conflicting merge so MERGE_HEAD and unmerged index entries exist.
        let merge = StdCommand::new("git")
            .current_dir(&repo)
            .args(["merge", "--no-ff", "-m", "merge feat", "feat"])
            .output()
            .unwrap();
        assert!(!merge.status.success(), "expected real merge conflict");
        assert!(
            review::pending_merge("git", &repo).await.unwrap(),
            "expected MERGE_HEAD after conflict; stdout={} stderr={}",
            String::from_utf8_lossy(&merge.stdout),
            String::from_utf8_lossy(&merge.stderr)
        );

        // While MERGE_HEAD and unmerged entries remain, post-abort verification MUST FAIL!
        let err = verify_clean_post_abort_state("git", &repo, &head_before, &index_before)
            .await
            .unwrap_err();
        assert!(
            err.contains("MERGE_HEAD"),
            "expected lingering MERGE_HEAD error, got: {err}"
        );

        // After genuine `git merge --abort`, verification MUST succeed.
        run(&["merge", "--abort"]);
        assert!(
            verify_clean_post_abort_state("git", &repo, &head_before, &index_before)
                .await
                .is_ok()
        );

        // If index drifted after abort, verification MUST detect it!
        std::fs::write(repo.join("extra.txt"), "staged drift\n").unwrap();
        run(&["add", "extra.txt"]);
        let idx_err = verify_clean_post_abort_state("git", &repo, &head_before, &index_before)
            .await
            .unwrap_err();
        assert!(
            idx_err.contains("index tree changed"),
            "expected index drift error, got: {idx_err}"
        );
    }
}
