//! Pure zero-I/O Functional Decider for Zone 1 (Conversation Execution Domain).
//!
//! Owns the canonical state transitions for a `Thread` aggregate:
//! - Lifecycle (`active`, `archiving`, `archived`, `removing`, `trashed`, `purged`)
//! - Title & `title_locked` (manual user rename permanently locks against auto-titling)
//! - Prompt follow-up queue & `paused` flag
//! - Turn / Permission / Question / Plan / Checkpoint domain events
//!
//! All functions in this module are deterministic, side-effect free, and unit-testable
//! without SQLite, filesystem, or async runtimes.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

/// Canonical lifecycle states for a Thread aggregate (folding legacy `desk.sessions[id].state`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThreadLifecycle {
    #[default]
    Active,
    Archiving,
    Archived,
    Removing,
    Trashed,
    Purged,
}

impl ThreadLifecycle {
    pub fn as_db_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Archiving => "archiving",
            Self::Archived => "archived",
            Self::Removing => "removing",
            Self::Trashed => "trashed",
            Self::Purged => "purged",
        }
    }

    /// Maps into the legacy wire `desk.sessions[id].state` string (`None` when active).
    pub fn as_desk_state(self) -> Option<&'static str> {
        match self {
            Self::Active | Self::Purged => None,
            Self::Archiving => Some("archiving"),
            Self::Archived => Some("archived"),
            Self::Removing => Some("removing"),
            Self::Trashed => Some("trash"),
        }
    }

    pub fn parse_str(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "archiving" => Self::Archiving,
            "archived" | "archive" => Self::Archived,
            "removing" => Self::Removing,
            "trash" | "trashed" => Self::Trashed,
            "purged" | "purge" => Self::Purged,
            _ => Self::Active,
        }
    }
}

fn default_queue_rev() -> i64 {
    1
}

/// Queued follow-up prompt stored inside the Thread aggregate.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedPromptItem {
    pub id: String,
    pub text: String,
    #[serde(default)]
    pub sending: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<Value>,
    #[serde(default = "default_queue_rev")]
    pub revision: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub state: String, // "queued" | "sending" | "blocked" | "uncertain"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_snapshot: Option<Value>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub block_reason: String,
}

/// Pure aggregate state reconstructed by folding `ThreadDomainEvent`s.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadAggregate {
    pub thread_id: String,
    pub version: i64,
    pub title: String,
    pub title_locked: bool,
    pub lifecycle: ThreadLifecycle,
    pub removed_at: i64,
    pub queue: Vec<QueuedPromptItem>,
    pub paused: bool,
    pub status: String,
    pub turn_count: i32,
    pub forked_turn: i32,
    pub pending_permissions: Vec<String>,
    pub pending_questions: Vec<String>,
    pub last_plan_turn: i32,
    pub last_checkpoint_id: String,
}

/// Outbox side-effect intent emitted alongside domain events (Zone 1 Transactional Outbox).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxIntent {
    pub topic: String,
    pub payload: Value,
}

/// Commands accepted by the pure Thread Decider.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ThreadCommand {
    MigrateFromLegacy {
        thread_id: String,
        title: String,
        title_locked: bool,
        lifecycle: ThreadLifecycle,
        removed_at: i64,
        queue: Vec<QueuedPromptItem>,
        paused: bool,
        status: String,
        turn_count: i32,
        forked_turn: i32,
    },
    Create {
        thread_id: String,
        title: String,
        title_locked: bool,
        forked_turn: i32,
    },
    Rename {
        title: String,
        manual: bool,
    },
    AutoTitle {
        prompt_text: String,
        /// Optional pre-cleaned title (e.g. from model refinement); when empty, derived from `prompt_text`.
        proposed_title: Option<String>,
    },
    SetLifecycle {
        target: ThreadLifecycle,
        confirm: bool,
        now_ts: i64,
    },
    Purge {
        confirm: bool,
    },
    EnqueuePrompt {
        id: String,
        text: String,
        prompt: Option<Value>,
    },
    ConfirmQueuedTarget { id:String, revision:i64, receiver:Value },
    UpdateQueuedPrompt {
        id: String,
        text: String,
        prompt: Option<Value>,
    },
    PromoteQueuedPrompt {
        id: String,
    },
    WithdrawQueuedPrompt {
        id: String,
    },
    ReorderQueue {
        ids: Vec<String>,
    },
    ClearQueue,
    MarkQueuedSending {
        id: String,
    },
    /// Atomically claims the head `queued` prompt for dispatch, bumping `revision` (P1-34, P1-35).
    ClaimHeadQueuedPrompt {
        expected_item_id: Option<String>,
        expected_revision: Option<i64>,
    },
    /// Releases a claimed `sending` prompt to `queued`, `blocked`, or `uncertain` (P1-34, P1-46).
    ReleaseClaimedPrompt {
        id: String,
        next_state: String,
        block_reason: String,
    },
    /// Removes a claimed `sending` prompt ONLY after host acceptance confirmed (P1-34, P1-48).
    CompleteClaimedPrompt {
        id: String,
    },
    SetQueuePaused {
        paused: bool,
    },
    RecordTurnStarted {
        turn: i32,
    },
    RecordTurnCompleted {
        turn: i32,
        status: String,
        is_plan: bool,
    },
    RecordPermission {
        permission_id: String,
        pending: bool,
    },
    RecordQuestion {
        question_id: String,
        pending: bool,
    },
    RecordPlan {
        turn: i32,
        title: String,
    },
    RecordCheckpoint {
        turn: i32,
        checkpoint_id: String,
    },
}

/// Immutable facts stored in `domain_events`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ThreadDomainEvent {
    ThreadMigrated {
        thread_id: String,
        title: String,
        title_locked: bool,
        lifecycle: ThreadLifecycle,
        removed_at: i64,
        queue: Vec<QueuedPromptItem>,
        paused: bool,
        status: String,
        turn_count: i32,
        forked_turn: i32,
    },
    ThreadCreated {
        thread_id: String,
        title: String,
        title_locked: bool,
        forked_turn: i32,
    },
    ThreadRenamed {
        title: String,
        manual: bool,
    },
    ThreadLifecycleChanged {
        lifecycle: ThreadLifecycle,
        removed_at: i64,
    },
    // Keeps the stream sequence intact after the user permanently deletes a session.
    Erased,
    ThreadPurged,
    PromptQueued {
        item: QueuedPromptItem,
    },
    QueuedTargetConfirmed { id:String, receiver:Value },
    QueuedPromptUpdated {
        id: String,
        text: String,
        prompt: Option<Value>,
    },
    QueuedPromptPromoted {
        id: String,
    },
    QueuedPromptWithdrawn {
        id: String,
    },
    QueueReordered {
        ids: Vec<String>,
    },
    QueueCleared,
    QueuedPromptMarkedSending {
        id: String,
    },
    QueuedPromptClaimed {
        id: String,
        revision: i64,
    },
    QueuedPromptStateChanged {
        id: String,
        state: String,
        block_reason: String,
    },
    QueuePausedChanged {
        paused: bool,
    },
    TurnStarted {
        turn: i32,
    },
    TurnCompleted {
        turn: i32,
        status: String,
        is_plan: bool,
    },
    PermissionStateChanged {
        permission_id: String,
        pending: bool,
    },
    QuestionStateChanged {
        question_id: String,
        pending: bool,
    },
    PlanRecorded {
        turn: i32,
        title: String,
    },
    CheckpointRecorded {
        turn: i32,
        checkpoint_id: String,
    },
}

impl ThreadDomainEvent {
    pub fn event_type(&self) -> &'static str {
        match self {
            Self::ThreadMigrated { .. } => "thread.migrated",
            Self::ThreadCreated { .. } => "thread.created",
            Self::ThreadRenamed { .. } => "thread.renamed",
            Self::ThreadLifecycleChanged { .. } => "thread.lifecycle_changed",
            Self::Erased => "thread.erased",
            Self::ThreadPurged => "thread.purged",
            Self::PromptQueued { .. } => "thread.prompt_queued",
            Self::QueuedTargetConfirmed { .. } => "thread.queued_target_confirmed",
            Self::QueuedPromptUpdated { .. } => "thread.queued_prompt_updated",
            Self::QueuedPromptPromoted { .. } => "thread.queued_prompt_promoted",
            Self::QueuedPromptWithdrawn { .. } => "thread.queued_prompt_withdrawn",
            Self::QueueReordered { .. } => "thread.queue_reordered",
            Self::QueueCleared => "thread.queue_cleared",
            Self::QueuedPromptMarkedSending { .. } => "thread.queued_prompt_sending",
            Self::QueuedPromptClaimed { .. } => "thread.queued_prompt_claimed",
            Self::QueuedPromptStateChanged { .. } => "thread.queued_prompt_state_changed",
            Self::QueuePausedChanged { .. } => "thread.queue_paused_changed",
            Self::TurnStarted { .. } => "thread.turn_started",
            Self::TurnCompleted { .. } => "thread.turn_completed",
            Self::PermissionStateChanged { .. } => "thread.permission_changed",
            Self::QuestionStateChanged { .. } => "thread.question_changed",
            Self::PlanRecorded { .. } => "thread.plan_recorded",
            Self::CheckpointRecorded { .. } => "thread.checkpoint_recorded",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum DeciderError {
    #[error("{0}")]
    InvalidCommand(String),
    #[error("thread is purged and cannot accept mutations")]
    AlreadyPurged,
    #[error("confirmation required for destructive action")]
    ConfirmationRequired,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Decision {
    pub events: Vec<ThreadDomainEvent>,
    pub outbox: Vec<OutboxIntent>,
}

/// Returns true if `title` looks like an auto-generated placeholder title
/// (e.g., `"OpenAI Codex · main"`, `"Claude Code · feat"`, `"New Thread"`, `"API · main"`, etc.)
/// that should be replaced by a concise summary of the first user prompt.
pub fn is_default_placeholder_title(title: &str) -> bool {
    let t = title.trim();
    if t.is_empty() {
        return true;
    }
    let lower = t.to_ascii_lowercase();
    if lower.starts_with("new ") || lower == "new" || lower == "untitled" || t == "新会话" || t == "新建会话" {
        return true;
    }
    // Common provider-prefixed defaults: "<Provider> · <branch>" or "<Provider>"
    let prefixes = [
        "openai codex",
        "codex",
        "claude code",
        "claude_code",
        "claude",
        "gemini cli",
        "gemini",
        "opencode",
        "cursor",
        "pi",
        "api",
        "built-in api",
        "builtin api",
        "acp",
    ];
    for p in prefixes {
        if lower == p
            || lower.starts_with(&format!("{p} · "))
            || lower.starts_with(&format!("{p} - "))
            || lower.starts_with(&format!("{p} / "))
        {
            return true;
        }
    }
    false
}

/// Extracts a concise, clean single-line session title from a raw user prompt,
/// stripping leading slash/workbench command tokens, inline `[[ref:...]]` markers,
/// and Markdown formatting noise.
pub fn derive_clean_title_from_prompt(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    // Strip leading `[[ref:...]]` tokens
    while let Some(start) = s.find("[[ref:") {
        if let Some(rel_end) = s[start..].find("]]") {
            s.replace_range(start..start + rel_end + 2, " ");
        } else {
            break;
        }
    }
    // Strip leading slash/bang command prefixes like `/plan`, `!grill-me`, `/review`
    loop {
        let trimmed = s.trim_start();
        if let Some(rest) = trimmed.strip_prefix('/').or_else(|| trimmed.strip_prefix('!')) {
            let token_len = rest
                .find(|c: char| c.is_whitespace())
                .unwrap_or(rest.len());
            let token = &rest[..token_len];
            let after = rest[token_len..].trim_start();
            if !token.is_empty() && !after.is_empty() {
                s = after.to_string();
                continue;
            }
        }
        break;
    }
    // Take first non-empty line, strip markdown heading/list markers and collapse whitespace.
    let first_line = s
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("")
        .trim_start_matches(['#', '-', '*', '>', '`', ' ']);
    let collapsed = first_line
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let clean = collapsed.trim().trim_matches('"').trim_matches('\'');
    if clean.is_empty() {
        return String::new();
    }
    let max_chars = 42;
    let char_count = clean.chars().count();
    if char_count <= max_chars {
        clean.to_string()
    } else {
        let truncated: String = clean.chars().take(max_chars).collect();
        format!("{}…", truncated.trim_end())
    }
}

/// Pure decision function: validates `cmd` against `state` and returns domain events + outbox intents.
pub fn decide(state: &ThreadAggregate, cmd: ThreadCommand) -> Result<Decision, DeciderError> {
    if state.lifecycle == ThreadLifecycle::Purged
        && !matches!(cmd, ThreadCommand::Purge { .. })
    {
        return Err(DeciderError::AlreadyPurged);
    }

    match cmd {
        ThreadCommand::MigrateFromLegacy {
            thread_id,
            title,
            title_locked,
            lifecycle,
            removed_at,
            queue,
            paused,
            status,
            turn_count,
            forked_turn,
        } => {
            if state.version > 0 {
                return Ok(Decision {
                    events: Vec::new(),
                    outbox: Vec::new(),
                });
            }
            Ok(Decision {
                events: vec![ThreadDomainEvent::ThreadMigrated {
                    thread_id,
                    title,
                    title_locked,
                    lifecycle,
                    removed_at,
                    queue,
                    paused,
                    status,
                    turn_count,
                    forked_turn,
                }],
                outbox: Vec::new(),
            })
        }

        ThreadCommand::Create {
            thread_id,
            title,
            title_locked,
            forked_turn,
        } => {
            if thread_id.trim().is_empty() {
                return Err(DeciderError::InvalidCommand("threadId required".into()));
            }
            Ok(Decision {
                events: vec![ThreadDomainEvent::ThreadCreated {
                    thread_id,
                    title: title.trim().to_string(),
                    title_locked,
                    forked_turn,
                }],
                outbox: Vec::new(),
            })
        }

        ThreadCommand::Rename { title, manual } => {
            let clean = title.trim();
            if clean.is_empty() {
                return Err(DeciderError::InvalidCommand(
                    "thread title cannot be empty".into(),
                ));
            }
            let clamped: String = clean.chars().take(150).collect();
            if !manual && state.title_locked {
                // Respect manual user lock — never overwrite a user-renamed title automatically.
                return Ok(Decision {
                    events: Vec::new(),
                    outbox: Vec::new(),
                });
            }
            if state.title == clamped && (!manual || state.title_locked) {
                return Ok(Decision {
                    events: Vec::new(),
                    outbox: Vec::new(),
                });
            }
            Ok(Decision {
                events: vec![ThreadDomainEvent::ThreadRenamed {
                    title: clamped,
                    manual,
                }],
                outbox: Vec::new(),
            })
        }

        ThreadCommand::AutoTitle {
            prompt_text,
            proposed_title,
        } => {
            if state.title_locked {
                return Ok(Decision {
                    events: Vec::new(),
                    outbox: Vec::new(),
                });
            }
            let candidate = proposed_title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.chars().take(60).collect::<String>())
                .unwrap_or_else(|| derive_clean_title_from_prompt(&prompt_text));
            if candidate.is_empty() {
                return Ok(Decision {
                    events: Vec::new(),
                    outbox: Vec::new(),
                });
            }
            // Only auto-replace when current title is still a default placeholder,
            // OR when an explicit model refinement `proposed_title` was requested on an unlocked title.
            if proposed_title.is_none() && !is_default_placeholder_title(&state.title) {
                return Ok(Decision {
                    events: Vec::new(),
                    outbox: Vec::new(),
                });
            }
            if state.title == candidate {
                return Ok(Decision {
                    events: Vec::new(),
                    outbox: Vec::new(),
                });
            }
            Ok(Decision {
                events: vec![ThreadDomainEvent::ThreadRenamed {
                    title: candidate,
                    manual: false,
                }],
                outbox: Vec::new(),
            })
        }

        ThreadCommand::SetLifecycle {
            target,
            confirm,
            now_ts,
        } => {
            if target == ThreadLifecycle::Purged {
                return decide(state, ThreadCommand::Purge { confirm });
            }
            // P1-37: Block archive/archiving/trash/removing whenever ANY queued, sending,
            // blocked, or uncertain prompts remain (even if confirm=true).
            if matches!(
                target,
                ThreadLifecycle::Archived
                    | ThreadLifecycle::Archiving
                    | ThreadLifecycle::Trashed
                    | ThreadLifecycle::Removing
            ) && !state.queue.is_empty()
            {
                return Err(DeciderError::InvalidCommand(
                    "cannot archive or trash thread while queued, sending, blocked, or uncertain prompts exist"
                        .into(),
                ));
            }
            let waiting = state.status == "blocked"
                || !state.pending_questions.is_empty() || !state.pending_permissions.is_empty();
            if matches!(target, ThreadLifecycle::Archived | ThreadLifecycle::Archiving |
                ThreadLifecycle::Trashed | ThreadLifecycle::Removing) {
                if waiting || (state.status == "working" && target != ThreadLifecycle::Archiving) {
                    return Err(DeciderError::InvalidCommand(
                        "finish active work and resolve questions or approvals first".into()));
                }
                if target == ThreadLifecycle::Trashed && !confirm {
                    return Err(DeciderError::ConfirmationRequired);
                }
                if state.lifecycle == ThreadLifecycle::Trashed && target != ThreadLifecycle::Trashed {
                    return Err(DeciderError::InvalidCommand("restore the session first".into()));
                }
            }
            let mut events = Vec::new();
            let mut outbox = Vec::new();
            let removed_at = match target {
                ThreadLifecycle::Trashed => {
                    if state.removed_at > 0 {
                        state.removed_at
                    } else {
                        now_ts.max(1)
                    }
                }
                ThreadLifecycle::Active | ThreadLifecycle::Archived => 0,
                ThreadLifecycle::Archiving | ThreadLifecycle::Removing => state.removed_at,
                ThreadLifecycle::Purged => now_ts.max(1),
            };
            if state.lifecycle != target || state.removed_at != removed_at {
                events.push(ThreadDomainEvent::ThreadLifecycleChanged {
                    lifecycle: target,
                    removed_at,
                });
            }
            if target == ThreadLifecycle::Trashed && !state.paused {
                events.push(ThreadDomainEvent::QueuePausedChanged { paused: true });
            }
            if target == ThreadLifecycle::Active && state.lifecycle == ThreadLifecycle::Trashed && state.paused {
                events.push(ThreadDomainEvent::QueuePausedChanged { paused: false });
            }
            if target == ThreadLifecycle::Trashed && state.lifecycle != ThreadLifecycle::Trashed {
                // The worker must not cancel a later turn admitted after restore.
                outbox.push(OutboxIntent {
                    topic: "thread.trashed.cleanup".into(),
                    payload: serde_json::json!({
                        "threadId": state.thread_id,
                        "version": state.version + events.len() as i64,
                    }),
                });
            }
            Ok(Decision { events, outbox })
        }

        ThreadCommand::Purge { confirm } => {
            if state.lifecycle == ThreadLifecycle::Purged {
                return Ok(Decision {
                    events: Vec::new(),
                    outbox: Vec::new(),
                });
            }
            if !confirm {
                return Err(DeciderError::ConfirmationRequired);
            }
            if state.lifecycle != ThreadLifecycle::Trashed || state.removed_at <= 0 {
                return Err(DeciderError::InvalidCommand("move this session to trash first".into()));
            }
            if !state.queue.is_empty() || matches!(state.status.as_str(), "working" | "blocked") ||
                !state.pending_permissions.is_empty() || !state.pending_questions.is_empty() {
                return Err(DeciderError::InvalidCommand("finish outstanding work before permanently deleting".into()));
            }
            Ok(Decision {
                events: vec![ThreadDomainEvent::ThreadPurged],
                outbox: vec![OutboxIntent {
                    topic: "thread.purged.cleanup".into(),
                    payload: serde_json::json!({
                        "threadId": state.thread_id,
                    }),
                }],
            })
        }

        ThreadCommand::EnqueuePrompt { id, text, prompt } => {
            if state.lifecycle != ThreadLifecycle::Active {
                return Err(DeciderError::InvalidCommand("restore the session before queuing".into()));
            }
            let clean = text.trim();
            if clean.is_empty() {
                return Err(DeciderError::InvalidCommand("prompt text required".into()));
            }
            if id.trim().is_empty() {
                return Err(DeciderError::InvalidCommand("queue item id required".into()));
            }
            if let Some(existing) = state.queue.iter().find(|q| q.id == id) {
                if existing.text != clean || existing.prompt != prompt {
                    return Err(DeciderError::InvalidCommand("queue id already used for different content".into()));
                }
                return Ok(Decision {
                    events: Vec::new(),
                    outbox: Vec::new(),
                });
            }
            let target_snapshot = prompt
                .as_ref()
                .and_then(|p| p.get("_targetSnapshot"))
                .cloned();
            Ok(Decision {
                events: vec![ThreadDomainEvent::PromptQueued {
                    item: QueuedPromptItem {
                        id,
                        text: clean.to_string(),
                        sending: false,
                        prompt,
                        revision: 1,
                        state: "queued".to_string(),
                        target_snapshot,
                        block_reason: String::new(),
                    },
                }],
                outbox: Vec::new(),
            })
        }

        ThreadCommand::ConfirmQueuedTarget{id,revision,receiver}=>{
            if state.lifecycle!=ThreadLifecycle::Active || !state.queue.first().is_some_and(|q|
                q.id==id && q.revision==revision && !q.sending && matches!(q.state.as_str(),"blocked"|"uncertain")){
                return Err(DeciderError::InvalidCommand("review the current queue head first".into()));
            }
            Ok(Decision{events:vec![ThreadDomainEvent::QueuedTargetConfirmed{id,receiver},
                ThreadDomainEvent::QueuePausedChanged{paused:false}],outbox:vec![]})
        }
        ThreadCommand::UpdateQueuedPrompt { id, text, prompt } => {
            let clean = text.trim();
            if clean.is_empty() {
                return Err(DeciderError::InvalidCommand("prompt text required".into()));
            }
            let Some(existing) = state.queue.iter().find(|q| q.id == id) else {
                return Err(DeciderError::InvalidCommand("queue item not found".into()));
            };
            if existing.sending || existing.state == "sending" {
                return Err(DeciderError::InvalidCommand(
                    "queued message is already sending".into(),
                ));
            }
            if let Some(expected_rev) = prompt
                .as_ref()
                .and_then(|p| p.get("_expectedRevision"))
                .and_then(Value::as_i64)
            {
                if expected_rev != existing.revision {
                    return Err(DeciderError::InvalidCommand(format!(
                        "revision_conflict: expected queue revision {expected_rev}, actual {}",
                        existing.revision
                    )));
                }
            }
            Ok(Decision {
                events: vec![ThreadDomainEvent::QueuedPromptUpdated {
                    id,
                    text: clean.to_string(),
                    prompt,
                }],
                outbox: Vec::new(),
            })
        }

        ThreadCommand::PromoteQueuedPrompt { id } => {
            let Some(pos) = state.queue.iter().position(|q| q.id == id) else {
                return Ok(Decision {
                    events: Vec::new(),
                    outbox: Vec::new(),
                });
            };
            if state.queue[pos].sending {
                return Ok(Decision {
                    events: Vec::new(),
                    outbox: Vec::new(),
                });
            }
            let target_idx = state
                .queue
                .iter()
                .position(|q| !q.sending)
                .unwrap_or(0);
            if pos <= target_idx {
                return Ok(Decision {
                    events: Vec::new(),
                    outbox: Vec::new(),
                });
            }
            Ok(Decision {
                events: vec![ThreadDomainEvent::QueuedPromptPromoted { id }],
                outbox: Vec::new(),
            })
        }

        ThreadCommand::WithdrawQueuedPrompt { id } => {
            let Some(existing) = state.queue.iter().find(|q| q.id == id) else {
                return Ok(Decision {
                    events: Vec::new(),
                    outbox: Vec::new(),
                });
            };
            // P1-48: Never allow client withdraw to silently remove an item already being dispatched!
            if existing.sending || existing.state == "sending" {
                return Err(DeciderError::InvalidCommand(
                    "queued message is already sending and cannot be withdrawn".into(),
                ));
            }
            Ok(Decision {
                events: vec![ThreadDomainEvent::QueuedPromptWithdrawn { id }],
                outbox: Vec::new(),
            })
        }

        ThreadCommand::ReorderQueue { ids } => {
            let current_pending: Vec<&str> = state
                .queue
                .iter()
                .filter(|q| !q.sending)
                .map(|q| q.id.as_str())
                .collect();
            if current_pending.len() <= 1 {
                return Ok(Decision {
                    events: Vec::new(),
                    outbox: Vec::new(),
                });
            }
            let mut next_pending: Vec<String> = Vec::with_capacity(current_pending.len());
            for id in &ids {
                if current_pending.contains(&id.as_str())
                    && !next_pending.iter().any(|seen| seen == id)
                {
                    next_pending.push(id.clone());
                }
            }
            for orig in &current_pending {
                if !next_pending.iter().any(|seen| seen == orig) {
                    next_pending.push((*orig).to_string());
                }
            }
            let changed = next_pending
                .iter()
                .zip(current_pending.iter())
                .any(|(a, b)| a != b);
            if !changed {
                return Ok(Decision {
                    events: Vec::new(),
                    outbox: Vec::new(),
                });
            }
            Ok(Decision {
                events: vec![ThreadDomainEvent::QueueReordered { ids: next_pending }],
                outbox: Vec::new(),
            })
        }

        ThreadCommand::ClearQueue => {
            if !state.queue.iter().any(|q| !q.sending) {
                return Ok(Decision {
                    events: Vec::new(),
                    outbox: Vec::new(),
                });
            }
            Ok(Decision {
                events: vec![ThreadDomainEvent::QueueCleared],
                outbox: Vec::new(),
            })
        }

        ThreadCommand::MarkQueuedSending { id } => {
            if !state.queue.iter().any(|q| q.id == id && !q.sending) {
                return Ok(Decision {
                    events: Vec::new(),
                    outbox: Vec::new(),
                });
            }
            Ok(Decision {
                events: vec![ThreadDomainEvent::QueuedPromptMarkedSending { id }],
                outbox: Vec::new(),
            })
        }

        ThreadCommand::ClaimHeadQueuedPrompt {
            expected_item_id,
            expected_revision,
        } => {
            if state.paused || state.lifecycle != ThreadLifecycle::Active {
                return Err(DeciderError::InvalidCommand(
                    "queue is paused or thread is not active".into(),
                ));
            }
            // Strict FIFO: if ANY item is already sending or uncertain, never bypass it!
            if state
                .queue
                .iter()
                .any(|q| q.sending || matches!(q.state.as_str(), "sending" | "uncertain" | "blocked"))
            {
                return Err(DeciderError::InvalidCommand(
                    "queue head is already sending, blocked, or uncertain".into(),
                ));
            }
            let Some(head) = state.queue.first() else {
                return Err(DeciderError::InvalidCommand("queue is empty".into()));
            };
            if let Some(ref eid) = expected_item_id {
                if !eid.is_empty() && head.id != *eid {
                    return Err(DeciderError::InvalidCommand(format!(
                        "revision_conflict: queue head changed (expected {eid}, actual {})",
                        head.id
                    )));
                }
            }
            if let Some(erev) = expected_revision {
                if head.revision != erev {
                    return Err(DeciderError::InvalidCommand(format!(
                        "revision_conflict: queue item revision changed (expected {erev}, actual {})",
                        head.revision
                    )));
                }
            }
            Ok(Decision {
                events: vec![ThreadDomainEvent::QueuedPromptClaimed {
                    id: head.id.clone(),
                    revision: head.revision + 1,
                }],
                outbox: Vec::new(),
            })
        }

        ThreadCommand::ReleaseClaimedPrompt {
            id,
            next_state,
            block_reason,
        } => {
            if !state.queue.iter().any(|q| q.id == id) {
                return Ok(Decision {
                    events: Vec::new(),
                    outbox: Vec::new(),
                });
            }
            let norm = match next_state.as_str() {
                "queued" | "blocked" | "uncertain" => next_state,
                _ => "blocked".to_string(),
            };
            Ok(Decision {
                events: vec![ThreadDomainEvent::QueuedPromptStateChanged {
                    id,
                    state: norm,
                    block_reason,
                }],
                outbox: Vec::new(),
            })
        }

        ThreadCommand::CompleteClaimedPrompt { id } => {
            if !state.queue.iter().any(|q| q.id == id) {
                return Ok(Decision {
                    events: Vec::new(),
                    outbox: Vec::new(),
                });
            }
            Ok(Decision {
                events: vec![ThreadDomainEvent::QueuedPromptWithdrawn { id }],
                outbox: Vec::new(),
            })
        }

        ThreadCommand::SetQueuePaused { paused } => {
            if !paused && state.queue.first().is_some_and(|q|matches!(q.state.as_str(),"blocked"|"uncertain")){
                return Err(DeciderError::InvalidCommand("review the blocked message before resuming".into()));
            }
            if state.paused == paused {
                return Ok(Decision {
                    events: Vec::new(),
                    outbox: Vec::new(),
                });
            }
            Ok(Decision {
                events: vec![ThreadDomainEvent::QueuePausedChanged { paused }],
                outbox: Vec::new(),
            })
        }

        ThreadCommand::RecordTurnStarted { turn } => Ok(Decision {
            events: vec![ThreadDomainEvent::TurnStarted { turn }],
            outbox: Vec::new(),
        }),

        ThreadCommand::RecordTurnCompleted {
            turn,
            status,
            is_plan,
        } => {
            if turn < state.turn_count {
                return Err(DeciderError::InvalidCommand("turn already superseded".into()));
            }
            let settled = !matches!(status.as_str(), "working" | "blocked")
                && state.pending_questions.is_empty() && state.pending_permissions.is_empty();
            let mut events = vec![ThreadDomainEvent::TurnCompleted {
                turn,
                status,
                is_plan,
            }];
            // If the thread was marked "archiving" while busy, finish transitioning to archived once turn completes!
            if settled && state.lifecycle == ThreadLifecycle::Archiving && state.queue.is_empty() {
                events.push(ThreadDomainEvent::ThreadLifecycleChanged {
                    lifecycle: ThreadLifecycle::Archived,
                    removed_at: 0,
                });
            }
            Ok(Decision {
                events,
                outbox: Vec::new(),
            })
        }

        ThreadCommand::RecordPermission {
            permission_id,
            pending,
        } => Ok(Decision {
            events: vec![ThreadDomainEvent::PermissionStateChanged {
                permission_id,
                pending,
            }],
            outbox: Vec::new(),
        }),

        ThreadCommand::RecordQuestion {
            question_id,
            pending,
        } => Ok(Decision {
            events: vec![ThreadDomainEvent::QuestionStateChanged {
                question_id,
                pending,
            }],
            outbox: Vec::new(),
        }),

        ThreadCommand::RecordPlan { turn, title } => Ok(Decision {
            events: vec![ThreadDomainEvent::PlanRecorded { turn, title }],
            outbox: Vec::new(),
        }),

        ThreadCommand::RecordCheckpoint {
            turn,
            checkpoint_id,
        } => Ok(Decision {
            events: vec![ThreadDomainEvent::CheckpointRecorded {
                turn,
                checkpoint_id,
            }],
            outbox: Vec::new(),
        }),
    }
}

/// Pure state evolution function: folds a single `ThreadDomainEvent` into `state`.
pub fn evolve(state: &mut ThreadAggregate, ev: &ThreadDomainEvent) {
    state.version += 1;
    match ev {
        ThreadDomainEvent::ThreadMigrated {
            thread_id,
            title,
            title_locked,
            lifecycle,
            removed_at,
            queue,
            paused,
            status,
            turn_count,
            forked_turn,
        } => {
            state.thread_id = thread_id.clone();
            state.title = title.clone();
            state.title_locked = *title_locked;
            state.lifecycle = *lifecycle;
            state.removed_at = *removed_at;
            state.queue = queue.clone();
            state.paused = *paused;
            state.status = status.clone();
            state.turn_count = *turn_count;
            state.forked_turn = *forked_turn;
        }
        ThreadDomainEvent::ThreadCreated {
            thread_id,
            title,
            title_locked,
            forked_turn,
        } => {
            state.thread_id = thread_id.clone();
            state.title = title.clone();
            state.title_locked = *title_locked;
            state.lifecycle = ThreadLifecycle::Active;
            state.removed_at = 0;
            state.queue.clear();
            state.paused = false;
            state.status = "idle".into();
            state.forked_turn = *forked_turn;
        }
        ThreadDomainEvent::ThreadRenamed { title, manual } => {
            state.title = title.clone();
            if *manual {
                state.title_locked = true;
            }
        }
        ThreadDomainEvent::ThreadLifecycleChanged {
            lifecycle,
            removed_at,
        } => {
            state.lifecycle = *lifecycle;
            state.removed_at = *removed_at;
        }
        ThreadDomainEvent::Erased => {}
        ThreadDomainEvent::ThreadPurged => {
            *state = ThreadAggregate {
                thread_id: std::mem::take(&mut state.thread_id),
                version: state.version,
                lifecycle: ThreadLifecycle::Purged,
                paused: true,
                ..Default::default()
            };
        }
        ThreadDomainEvent::PromptQueued { item } => {
            if !state.queue.iter().any(|q| q.id == item.id) {
                state.queue.push(item.clone());
            }
        }
        ThreadDomainEvent::QueuedTargetConfirmed{id,receiver}=>{
            if let Some(q)=state.queue.iter_mut().find(|q|q.id==*id){
                q.target_snapshot=Some(receiver.clone());
                q.revision+=1;
                q.state="queued".into();
                q.block_reason.clear();
                if let Some(Value::Object(p))=q.prompt.as_mut(){p.insert("_targetSnapshot".into(),receiver.clone());}
            }
        }
        ThreadDomainEvent::QueuedPromptUpdated { id, text, prompt } => {
            if let Some(item) = state.queue.iter_mut().find(|q| q.id == *id) {
                item.text = text.clone();
                item.revision += 1;
                if prompt.is_some() {
                    item.prompt = prompt.clone();
                }
                if let Some(Value::Object(envelope)) = item.prompt.as_mut() {
                    envelope.insert("text".into(), Value::String(text.clone()));
                }
            }
        }
        ThreadDomainEvent::QueuedPromptPromoted { id } => {
            if let Some(pos) = state.queue.iter().position(|q| q.id == *id) {
                if !state.queue[pos].sending {
                    let target = state.queue.iter().position(|q| !q.sending).unwrap_or(0);
                    if pos > target {
                        let item = state.queue.remove(pos);
                        state.queue.insert(target, item);
                    }
                }
            }
        }
        ThreadDomainEvent::QueuedPromptWithdrawn { id } => {
            state.queue.retain(|q| q.id != *id);
            if state.queue.is_empty() { state.paused=false; }
        }
        ThreadDomainEvent::QueueReordered { ids } => {
            let mut sending_items = Vec::new();
            let mut pending_items = Vec::new();
            for item in state.queue.drain(..) {
                if item.sending {
                    sending_items.push(item);
                } else {
                    pending_items.push(item);
                }
            }
            let mut reordered = Vec::with_capacity(pending_items.len());
            for id in ids {
                if let Some(pos) = pending_items.iter().position(|q| q.id == *id) {
                    reordered.push(pending_items.remove(pos));
                }
            }
            reordered.extend(pending_items);
            state.queue = sending_items;
            state.queue.extend(reordered);
        }
        ThreadDomainEvent::QueueCleared => {
            state.queue.retain(|q| q.sending);
            if state.queue.is_empty() { state.paused=false; }
        }
        ThreadDomainEvent::QueuedPromptMarkedSending { id } => {
            if let Some(item) = state.queue.iter_mut().find(|q| q.id == *id) {
                item.sending = true;
                item.state = "sending".to_string();
                item.revision += 1;
            }
        }
        ThreadDomainEvent::QueuedPromptClaimed { id, revision } => {
            if let Some(item) = state.queue.iter_mut().find(|q| q.id == *id) {
                item.sending = true;
                item.state = "sending".to_string();
                item.revision = *revision;
                item.block_reason.clear();
            }
        }
        ThreadDomainEvent::QueuedPromptStateChanged {
            id,
            state: next_state,
            block_reason,
        } => {
            if let Some(item) = state.queue.iter_mut().find(|q| q.id == *id) {
                item.sending = next_state == "sending";
                item.state = next_state.clone();
                item.block_reason = block_reason.clone();
                item.revision += 1;
            }
        }
        ThreadDomainEvent::QueuePausedChanged { paused } => {
            state.paused = *paused;
        }
        ThreadDomainEvent::TurnStarted { turn } => {
            state.turn_count = state.turn_count.max(*turn);
            state.status = "working".into();
        }
        ThreadDomainEvent::TurnCompleted {
            turn,
            status,
            is_plan,
        } => {
            state.turn_count = state.turn_count.max(*turn);
            state.status = status.clone();
            if *is_plan {
                state.last_plan_turn = *turn;
            }
        }
        ThreadDomainEvent::PermissionStateChanged {
            permission_id,
            pending,
        } => {
            if *pending {
                if !state.pending_permissions.contains(permission_id) {
                    state.pending_permissions.push(permission_id.clone());
                }
            } else {
                state.pending_permissions.retain(|id| id != permission_id);
            }
        }
        ThreadDomainEvent::QuestionStateChanged {
            question_id,
            pending,
        } => {
            if *pending {
                if !state.pending_questions.contains(question_id) {
                    state.pending_questions.push(question_id.clone());
                }
            } else {
                state.pending_questions.retain(|id| id != question_id);
            }
        }
        ThreadDomainEvent::PlanRecorded { turn, .. } => {
            state.last_plan_turn = state.last_plan_turn.max(*turn);
        }
        ThreadDomainEvent::CheckpointRecorded { checkpoint_id, .. } => {
            state.last_checkpoint_id = checkpoint_id.clone();
        }
    }
}

/// Replays an ordered list of events from scratch into a fresh `ThreadAggregate`.
pub fn replay(events: &[ThreadDomainEvent]) -> ThreadAggregate {
    let mut agg = ThreadAggregate::default();
    for ev in events {
        evolve(&mut agg, ev);
    }
    agg
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_placeholder_detection_and_clean_title_extraction() {
        assert!(is_default_placeholder_title("OpenAI Codex · main"));
        assert!(is_default_placeholder_title("Claude Code · feat/auth"));
        assert!(is_default_placeholder_title("New thread"));
        assert!(is_default_placeholder_title("API · main"));
        assert!(!is_default_placeholder_title("Fix SQLite WAL backup"));

        assert_eq!(
            derive_clean_title_from_prompt("/plan 帮我排查回收站删除报错的问题\n第二行详情"),
            "帮我排查回收站删除报错的问题"
        );
        assert_eq!(
            derive_clean_title_from_prompt("[[ref:r1]] !grill-me Refactor CQRS store"),
            "Refactor CQRS store"
        );
    }

    #[test]
    fn manual_rename_locks_title_against_auto_title_and_model_refinement() {
        let mut agg = ThreadAggregate::default();
        let d0 = decide(
            &agg,
            ThreadCommand::Create {
                thread_id: "th_1".into(),
                title: "OpenAI Codex · main".into(),
                title_locked: false,
                forked_turn: 0,
            },
        )
        .unwrap();
        for ev in &d0.events {
            evolve(&mut agg, ev);
        }

        // First prompt auto-titles placeholder
        let d1 = decide(
            &agg,
            ThreadCommand::AutoTitle {
                prompt_text: "/plan 修复会话移入回收站报错".into(),
                proposed_title: None,
            },
        )
        .unwrap();
        assert_eq!(d1.events.len(), 1);
        for ev in &d1.events {
            evolve(&mut agg, ev);
        }
        assert_eq!(agg.title, "修复会话移入回收站报错");
        assert!(!agg.title_locked);

        // User manually renames -> locked forever
        let d2 = decide(
            &agg,
            ThreadCommand::Rename {
                title: "自定义标题".into(),
                manual: true,
            },
        )
        .unwrap();
        for ev in &d2.events {
            evolve(&mut agg, ev);
        }
        assert_eq!(agg.title, "自定义标题");
        assert!(agg.title_locked);

        // Subsequent AutoTitle or non-manual Rename is ignored
        let d3 = decide(
            &agg,
            ThreadCommand::AutoTitle {
                prompt_text: "another prompt".into(),
                proposed_title: Some("AI Refined Title".into()),
            },
        )
        .unwrap();
        assert!(d3.events.is_empty());

        let d4 = decide(
            &agg,
            ThreadCommand::Rename {
                title: "Automatic overwrite".into(),
                manual: false,
            },
        )
        .unwrap();
        assert!(d4.events.is_empty());
        assert_eq!(agg.title, "自定义标题");
    }

    #[test]
    fn lifecycle_trash_restore_archive_purge_and_outbox_intents() {
        let mut history = Vec::new();
        let mut agg = ThreadAggregate::default();
        let apply = |agg: &mut ThreadAggregate, history: &mut Vec<ThreadDomainEvent>, cmd| {
            let dec = decide(agg, cmd)?;
            for ev in &dec.events {
                evolve(agg, ev);
                history.push(ev.clone());
            }
            Ok::<_, DeciderError>(dec)
        };

        apply(
            &mut agg,
            &mut history,
            ThreadCommand::Create {
                thread_id: "th_2".into(),
                title: "Work".into(),
                title_locked: false,
                forked_turn: 0,
            },
        )
        .unwrap();

        let trash_dec = apply(
            &mut agg,
            &mut history,
            ThreadCommand::SetLifecycle {
                target: ThreadLifecycle::Trashed,
                confirm: true,
                now_ts: 1700000000,
            },
        )
        .unwrap();
        assert_eq!(agg.lifecycle, ThreadLifecycle::Trashed);
        assert_eq!(agg.removed_at, 1700000000);
        assert!(agg.paused);
        assert_eq!(trash_dec.outbox.len(), 1);
        assert_eq!(trash_dec.outbox[0].topic, "thread.trashed.cleanup");

        // Restore clears removed_at
        apply(
            &mut agg,
            &mut history,
            ThreadCommand::SetLifecycle {
                target: ThreadLifecycle::Active,
                confirm: false,
                now_ts: 1700000010,
            },
        )
        .unwrap();
        assert_eq!(agg.lifecycle, ThreadLifecycle::Active);
        assert_eq!(agg.removed_at, 0);

        // Archiving finishes to Archived when turn completes
        apply(
            &mut agg,
            &mut history,
            ThreadCommand::SetLifecycle {
                target: ThreadLifecycle::Archiving,
                confirm: false,
                now_ts: 1700000020,
            },
        )
        .unwrap();
        assert_eq!(agg.lifecycle, ThreadLifecycle::Archiving);

        apply(
            &mut agg,
            &mut history,
            ThreadCommand::RecordTurnCompleted {
                turn: 1,
                status: "idle".into(),
                is_plan: true,
            },
        )
        .unwrap();
        assert_eq!(agg.lifecycle, ThreadLifecycle::Archived);
        assert_eq!(agg.last_plan_turn, 1);

        // Replay from scratch matches live aggregate exactly
        assert_eq!(replay(&history), agg);

        // Purge requires both placement in trash and separate confirmation.
        assert_eq!(
            decide(&agg, ThreadCommand::Purge { confirm: false }),
            Err(DeciderError::ConfirmationRequired)
        );
        assert!(decide(&agg,ThreadCommand::Purge{confirm:true}).is_err());
        apply(&mut agg, &mut history, ThreadCommand::SetLifecycle {
            target:ThreadLifecycle::Trashed, confirm:true, now_ts:1700000001,
        }).unwrap();
        apply(&mut agg, &mut history, ThreadCommand::Purge { confirm: true }).unwrap();
        assert_eq!(agg.lifecycle, ThreadLifecycle::Purged);
        assert_eq!(
            decide(
                &agg,
                ThreadCommand::Rename {
                    title: "X".into(),
                    manual: true
                }
            ),
            Err(DeciderError::AlreadyPurged)
        );
    }

    #[test]
    fn queue_enqueue_update_promote_withdraw_rules() {
        let mut agg = ThreadAggregate {
            thread_id: "th_q".into(),
            ..Default::default()
        };
        let step = |agg: &mut ThreadAggregate, cmd| {
            let dec = decide(agg, cmd)?;
            for ev in &dec.events {
                evolve(agg, ev);
            }
            Ok::<_, DeciderError>(dec)
        };

        step(
            &mut agg,
            ThreadCommand::EnqueuePrompt {
                id: "q1".into(),
                text: "first".into(),
                prompt: None,
            },
        )
        .unwrap();
        step(
            &mut agg,
            ThreadCommand::EnqueuePrompt {
                id: "q2".into(),
                text: "second".into(),
                prompt: None,
            },
        )
        .unwrap();
        step(&mut agg, ThreadCommand::MarkQueuedSending { id: "q1".into() }).unwrap();
        // Cannot edit already sending item
        assert!(step(
            &mut agg,
            ThreadCommand::UpdateQueuedPrompt {
                id: "q1".into(),
                text: "changed".into(),
                prompt: None
            }
        )
        .is_err());

        // Add q3 and promote it -> lands right after sending q1 (index 1)
        step(
            &mut agg,
            ThreadCommand::EnqueuePrompt {
                id: "q3".into(),
                text: "third".into(),
                prompt: None,
            },
        )
        .unwrap();
        step(
            &mut agg,
            ThreadCommand::PromoteQueuedPrompt { id: "q3".into() },
        )
        .unwrap();
        assert_eq!(
            agg.queue.iter().map(|q| q.id.as_str()).collect::<Vec<_>>(),
            vec!["q1", "q3", "q2"]
        );

        step(
            &mut agg,
            ThreadCommand::WithdrawQueuedPrompt { id: "q2".into() },
        )
        .unwrap();
        assert_eq!(agg.queue.len(), 2);

        // ReorderQueue preserves sending head (q1), ignores unknown IDs, and keeps unmentioned items
        step(
            &mut agg,
            ThreadCommand::EnqueuePrompt {
                id: "q4".into(),
                text: "fourth".into(),
                prompt: None,
            },
        )
        .unwrap();
        step(
            &mut agg,
            ThreadCommand::EnqueuePrompt {
                id: "q5".into(),
                text: "fifth".into(),
                prompt: None,
            },
        )
        .unwrap();
        step(
            &mut agg,
            ThreadCommand::ReorderQueue {
                ids: vec!["q1".into(), "unknown".into(), "q5".into(), "q5".into(), "q3".into()],
            },
        )
        .unwrap();
        assert_eq!(
            agg.queue.iter().map(|q| q.id.as_str()).collect::<Vec<_>>(),
            vec!["q1", "q5", "q3", "q4"]
        );

        // No-op reorder emits zero events
        let noop = decide(
            &agg,
            ThreadCommand::ReorderQueue {
                ids: vec!["q5".into(), "q3".into(), "q4".into()],
            },
        )
        .unwrap();
        assert!(noop.events.is_empty());

        // ClearQueue removes only non-sending items
        step(&mut agg, ThreadCommand::ClearQueue).unwrap();
        assert_eq!(
            agg.queue.iter().map(|q| q.id.as_str()).collect::<Vec<_>>(),
            vec!["q1"]
        );
        let noop_clear = decide(&agg, ThreadCommand::ClearQueue).unwrap();
        assert!(noop_clear.events.is_empty());
    }
}
