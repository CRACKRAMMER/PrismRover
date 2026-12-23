//! Native Context Engine:
//! - L1 Tool Result Clearing (zero-LLM, prefix-cache-friendly pruning of stale tool outputs)
//! - L2 Semantic Compaction Cascade (optional lightweight Compaction API Profile ->
//!   deterministic zero-config structured summary fallback)
//! - Explicit `context_compacted` / `context_rebuilt` timeline records
//! - HTTP 429 / Quota exhaustion detection + Portable Handoff summary builder

use crate::telemetry::estimate_tokens;
use regex::Regex;
use rover_protocol::{Checkpoint, ContextCompactionRecord, Thread, ThreadEvent};
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub role: String, // "system" | "user" | "assistant" | "tool"
    pub content: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub tool_name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub tool_call_id: String,
    #[serde(default)]
    pub turn: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextStatus {
    pub thread_id: String,
    pub provider: String,
    pub estimated_tokens: i64,
    pub context_window: i64,
    pub usage_ratio: f64,
    pub native_session_bound: bool,
    pub compactions_count: usize,
    pub cached_input_tokens: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaFailure {
    pub detected: bool,
    #[serde(default, skip_serializing_if = "is_zero_u16")]
    pub http_status: u16,
    pub reason: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub retry_after: String,
}

fn is_zero_u16(v: &u16) -> bool {
    *v == 0
}

static QUOTA_PATTERNS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"(?i)\bRESOURCE_EXHAUSTED\b",
        r"(?i)\binsufficient_quota\b",
        r"(?i)\bquota\s+(exceeded|reached|exhausted|limit)\b",
        r"(?i)\brate[\s_-]*limit(ed)?\b",
        r"(?i)\btoo\s+many\s+requests\b",
        r"(?i)\b(?:http|status|code|error)\s*[:=]?\s*429\b",
        r"(?i)\bcredit\s+balance\s+is\s+too\s+low\b",
        r"(?i)\boverloaded_error\b",
        r"(?i)\bout\s+of\s+(quota|credits)\b",
    ]
    .iter()
    .map(|p| Regex::new(p).expect("static quota regex"))
    .collect()
});

static RETRY_AFTER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:retry[- ]after[:\s]+|try again in\s+|resets?\s+in\s+|wait\s+)([0-9]+(?:\s*(?:ms|s|sec(?:onds?)?|m|min(?:utes?)?|h|hours?))?)")
        .expect("static retry-after regex")
});

pub fn detect_quota_exhausted(text: &str) -> Option<QuotaFailure> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if !QUOTA_PATTERNS.iter().any(|re| re.is_match(trimmed)) {
        return None;
    }
    let low = trimmed.to_ascii_lowercase();
    let http_status = if trimmed.contains("429")
        || low.contains("too many requests")
        || low.contains("resource_exhausted")
    {
        429
    } else {
        0
    };
    let retry_after = RETRY_AFTER_RE
        .captures(trimmed)
        .map(|c| c[1].trim().to_string())
        .unwrap_or_default();
    Some(QuotaFailure {
        detected: true,
        http_status,
        reason: trimmed.chars().take(300).collect(),
        retry_after,
    })
}

/// Layer 1 Compaction (Tool Result Clearing):
/// Replaces verbose `tool` outputs older than `keep_recent_turns` (and > 600 chars)
/// with compact placeholders while preserving system/user/assistant turns and recent tool results.
/// Returns `(cleared_count, before_tokens, after_tokens)`.
pub fn l1_clear_old_tool_results(
    messages: &mut [ChatMessage],
    current_turn: i32,
    keep_recent_turns: i32,
) -> (usize, i64, i64) {
    let before: i64 = messages.iter().map(|m| estimate_tokens(&m.content)).sum();
    let cutoff_turn = current_turn - keep_recent_turns.max(1);
    let mut cleared = 0usize;

    for m in messages.iter_mut() {
        if m.role == "tool" && m.turn > 0 && m.turn <= cutoff_turn && m.content.len() > 600 {
            let bytes = m.content.len();
            let tool = if m.tool_name.is_empty() {
                "tool"
            } else {
                &m.tool_name
            };
            let first_line: String = m
                .content
                .lines()
                .next()
                .unwrap_or("")
                .chars()
                .take(120)
                .collect();
            m.content = format!(
                "[Cleared stale tool output: `{tool}` (turn {}, {bytes} bytes) — preview: {first_line}]",
                m.turn
            );
            cleared += 1;
        }
    }

    let after: i64 = messages.iter().map(|m| estimate_tokens(&m.content)).sum();
    (cleared, before, after)
}

/// Layer 2 Deterministic Zero-Config Structured Compaction Fallback:
/// Compacts an entire thread history into a tight, factual Markdown context block
/// (`Objective + Recent Turns + Key Files & Diff + Latest Checkpoint`) without requiring
/// any extra LLM API key.
pub fn l2_build_structured_summary(
    thread: &Thread,
    events: &[ThreadEvent],
    latest_checkpoint: Option<&Checkpoint>,
    diff_summary: &str,
) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "## Compacted Session Context — {} ({})\n",
        thread.title, thread.provider
    ));
    out.push_str(&format!(
        "- Turns completed: {} | Diff: +{} -{}\n",
        thread.turn_count, thread.additions, thread.deletions
    ));
    if let Some(cp) = latest_checkpoint {
        out.push_str(&format!(
            "- Latest checkpoint: turn {} (`{}` · `{}`) — {}\n",
            cp.turn,
            cp.git_ref,
            cp.commit_sha.chars().take(12).collect::<String>(),
            cp.summary
        ));
    }
    if !diff_summary.trim().is_empty() {
        out.push_str(&format!("- Active changes:\n{}\n", diff_summary.trim()));
    }

    // Keep the most recent 6 dialogue turns concisely.
    let dialogue: Vec<&ThreadEvent> = events
        .iter()
        .filter(|e| matches!(e.kind.as_str(), "user_message" | "assistant_message" | "handoff"))
        .collect();
    let tail_start = dialogue.len().saturating_sub(6);
    if !dialogue[tail_start..].is_empty() {
        out.push_str("\n### Recent Dialogue Highlights\n");
        for ev in &dialogue[tail_start..] {
            let txt = ev
                .payload
                .get("text")
                .and_then(|v| v.as_str())
                .or_else(|| ev.payload.get("summary").and_then(|v| v.as_str()))
                .unwrap_or("")
                .trim();
            if txt.is_empty() {
                continue;
            }
            let snippet: String = txt.chars().take(480).collect();
            let role_tag = match ev.kind.as_str() {
                "user_message" => "User",
                "assistant_message" => "Assistant",
                _ => "Handoff",
            };
            out.push_str(&format!("- **[Turn {} · {}]**: {}\n", ev.turn, role_tag, snippet));
        }
    }
    out
}

#[allow(clippy::too_many_arguments)]
pub fn build_handoff_summary(
    thread: &Thread,
    worktree_name: &str,
    branch: &str,
    worktree_path: &str,
    events: &[ThreadEvent],
    latest_checkpoint: Option<&Checkpoint>,
    diff_summary: &str,
    to_provider: &str,
    extra_instructions: &str,
    quota_failure: Option<&QuotaFailure>,
) -> String {
    let mut out = format!(
        "Handoff from `{}` to `{}` on worktree `{}` (branch `{}`)\nPath: `{}`\n\n",
        thread.provider, to_provider, worktree_name, branch, worktree_path
    );
    if let Some(qf) = quota_failure {
        if qf.detected {
            out.push_str(&format!(
                "Note: previous provider hit rate limit/quota ({}). Continue seamlessly from current state.\n\n",
                qf.reason
            ));
        }
    }
    out.push_str(&l2_build_structured_summary(
        thread,
        events,
        latest_checkpoint,
        diff_summary,
    ));
    if !extra_instructions.trim().is_empty() {
        out.push_str(&format!(
            "\n### Handoff Instructions\n{}\n",
            extra_instructions.trim()
        ));
    }
    out
}

#[allow(clippy::too_many_arguments)]
pub fn make_compaction_record(
    id: String,
    thread_id: &str,
    turn: i32,
    strategy: &str,
    reason: &str,
    before_tokens: i64,
    after_tokens: i64,
    summary_markdown: String,
) -> ContextCompactionRecord {
    ContextCompactionRecord {
        id,
        thread_id: thread_id.to_string(),
        turn,
        strategy: strategy.to_string(),
        reason: reason.to_string(),
        before_tokens,
        after_tokens,
        summary_markdown,
        created_at: chrono::Utc::now().to_rfc3339(),
    }
}
