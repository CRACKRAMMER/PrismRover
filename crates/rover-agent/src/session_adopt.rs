//! External local CLI session discovery & adoption (`~/.codex/sessions/**/*.jsonl`
//! and `~/.claude/projects/**/*.jsonl`).
//!
//! Applies strict path admission (`admit_transcript_path`, inspired by Orca)
//! rejecting `..` components and symlink escapes outside the allowed CLI session
//! root before reading any transcript file.

use crate::manager::{AgentError, AgentManager, AgentResult};
use chrono::{DateTime, Utc};
use rand::RngCore;
use rover_platform::cli_env::home_dir;
use rover_protocol::{ExternalCliSessionSummary, HistoryMessage, Thread};
use serde_json::Value;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

const MAX_SCAN_FILES_PER_PROVIDER: usize = 250;
const MAX_IMPORTED_MESSAGES: usize = 200;
const MAX_MESSAGE_BYTES: usize = 12_000;

/// Strict path admission guard: rejects `..` traversal components, verifies
/// regular `.jsonl` file, and confirms canonical path stays within `root`.
pub fn admit_transcript_path(root: &Path, candidate: &Path) -> Result<PathBuf, String> {
    if candidate
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err("transcript path contains parent traversal (`..`)".into());
    }
    let canon_root = std::fs::canonicalize(root)
        .map_err(|e| format!("session root unavailable ({}): {e}", root.display()))?;
    let canon_candidate = std::fs::canonicalize(candidate)
        .map_err(|e| format!("transcript path unavailable ({}): {e}", candidate.display()))?;
    if !canon_candidate.starts_with(&canon_root) {
        return Err("transcript path escapes allowed CLI session root".into());
    }
    if !canon_candidate.is_file() {
        return Err("transcript path is not a regular file".into());
    }
    let is_jsonl = canon_candidate
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.eq_ignore_ascii_case("jsonl"))
        .unwrap_or(false);
    if !is_jsonl {
        return Err("transcript path must be a .jsonl file".into());
    }
    Ok(canon_candidate)
}

fn codex_sessions_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(custom) = std::env::var("CODEX_HOME") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            roots.push(PathBuf::from(trimmed).join("sessions"));
        }
    }
    if let Some(h) = home_dir() {
        let def = h.join(".codex").join("sessions");
        if !roots.contains(&def) {
            roots.push(def);
        }
    }
    roots
}

fn claude_projects_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(custom) = std::env::var("CLAUDE_CONFIG_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            roots.push(PathBuf::from(trimmed).join("projects"));
        }
    }
    if let Some(h) = home_dir() {
        let def = h.join(".claude").join("projects");
        if !roots.contains(&def) {
            roots.push(def);
        }
    }
    roots
}

fn collect_jsonl_files(root: &Path, max_depth: usize, max_files: usize) -> Vec<(PathBuf, u128)> {
    let mut out = Vec::new();
    fn walk(
        root: &Path,
        dir: &Path,
        depth: usize,
        max_depth: usize,
        max_files: usize,
        out: &mut Vec<(PathBuf, u128)>,
    ) {
        if depth > max_depth || out.len() >= max_files {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            if out.len() >= max_files {
                break;
            }
            let p = entry.path();
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                walk(root, &p, depth + 1, max_depth, max_files, out);
            } else if ft.is_file() {
                if let Ok(admitted) = admit_transcript_path(root, &p) {
                    let mtime = entry
                        .metadata()
                        .ok()
                        .and_then(|m| m.modified().ok())
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_nanos())
                        .unwrap_or(0);
                    out.push((admitted, mtime));
                }
            }
        }
    }
    if root.is_dir() {
        walk(root, root, 0, max_depth, max_files, &mut out);
    }
    out.sort_by_key(|a| std::cmp::Reverse(a.1));
    out
}

fn extract_text_content(val: &Value) -> String {
    if let Some(s) = val.as_str() {
        return s.trim().to_string();
    }
    if let Some(arr) = val.as_array() {
        let mut parts = Vec::new();
        for item in arr {
            if let Some(s) = item.as_str() {
                if !s.trim().is_empty() {
                    parts.push(s.trim().to_string());
                }
            } else if let Some(t) = item
                .get("text")
                .or_else(|| item.get("input_text"))
                .or_else(|| item.get("output_text"))
                .and_then(Value::as_str)
            {
                let trimmed = t.trim();
                if !trimmed.is_empty() {
                    parts.push(trimmed.to_string());
                }
            }
        }
        return parts.join("\n");
    }
    String::new()
}

fn clip_str(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &s[..end])
}

#[derive(Debug, Clone)]
pub struct ParsedExternalSession {
    pub provider: String,
    pub session_id: String,
    pub cwd: String,
    pub model: String,
    pub title: String,
    pub updated_at: String,
    pub messages: Vec<HistoryMessage>,
}

fn file_mtime_iso(path: &Path) -> String {
    std::fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .map(|t| {
            let dt: DateTime<Utc> = t.into();
            dt.to_rfc3339()
        })
        .unwrap_or_else(|| Utc::now().to_rfc3339())
}

fn fallback_session_id_from_path(path: &Path) -> String {
    path.file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("session")
        .to_string()
}

fn push_normalized_message(out: &mut Vec<HistoryMessage>, role: &str, raw_text: String) {
    let trimmed = raw_text.trim();
    if trimmed.is_empty() {
        return;
    }
    let clipped = clip_str(trimmed, MAX_MESSAGE_BYTES);
    if let Some(last) = out.last_mut() {
        if last.role == role {
            if last.text.len() + clipped.len() + 2 <= MAX_MESSAGE_BYTES {
                last.text.push_str("\n\n");
                last.text.push_str(&clipped);
            }
            return;
        }
    }
    if out.len() < MAX_IMPORTED_MESSAGES {
        out.push(HistoryMessage {
            role: role.to_string(),
            text: clipped,
        });
    }
}

/// Parses a Codex JSONL rollout transcript into normalized metadata + messages.
pub fn parse_codex_jsonl(path: &Path) -> Result<ParsedExternalSession, String> {
    let file = File::open(path).map_err(|e| format!("open {}: {e}", path.display()))?;
    let reader = BufReader::new(file);
    let mut session_id = String::new();
    let mut cwd = String::new();
    let mut model = String::new();
    let mut updated_at = String::new();
    let mut messages: Vec<HistoryMessage> = Vec::new();

    for line in reader.lines().take(20_000).flatten() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if let Some(ts) = val.get("timestamp").and_then(Value::as_str) {
            if !ts.is_empty() {
                updated_at = ts.to_string();
            }
        }
        let kind = val.get("type").and_then(Value::as_str).unwrap_or("");
        let payload = val.get("payload").unwrap_or(&val);

        if kind == "session_meta" || val.get("id").is_some() && session_id.is_empty() {
            if session_id.is_empty() {
                if let Some(id) = payload
                    .get("id")
                    .or_else(|| payload.get("session_id"))
                    .or_else(|| val.get("id"))
                    .and_then(Value::as_str)
                {
                    if !id.trim().is_empty() {
                        session_id = id.trim().to_string();
                    }
                }
            }
            if cwd.is_empty() {
                if let Some(c) = payload.get("cwd").and_then(Value::as_str) {
                    cwd = c.trim().to_string();
                }
            }
            if model.is_empty() {
                if let Some(m) = payload
                    .get("model")
                    .or_else(|| payload.get("model_name"))
                    .and_then(Value::as_str)
                {
                    model = m.trim().to_string();
                }
            }
        }

        if kind == "turn_context" && model.is_empty() {
            if let Some(m) = payload.get("model").and_then(Value::as_str) {
                model = m.trim().to_string();
            }
            if cwd.is_empty() {
                if let Some(c) = payload.get("cwd").and_then(Value::as_str) {
                    cwd = c.trim().to_string();
                }
            }
        }

        // Standard Codex rollout format (`response_item` with role user/assistant, or `event_msg`).
        if kind == "response_item" || kind == "message" {
            let role = payload
                .get("role")
                .and_then(Value::as_str)
                .unwrap_or("");
            if role == "user" || role == "assistant" {
                let text = payload
                    .get("content")
                    .map(extract_text_content)
                    .unwrap_or_default();
                push_normalized_message(&mut messages, role, text);
            }
        } else if kind == "event_msg" {
            let ev_type = payload.get("type").and_then(Value::as_str).unwrap_or("");
            if ev_type == "user_message" {
                let text = payload
                    .get("message")
                    .or_else(|| payload.get("text"))
                    .map(extract_text_content)
                    .unwrap_or_default();
                push_normalized_message(&mut messages, "user", text);
            } else if ev_type == "agent_message" {
                let text = payload
                    .get("message")
                    .or_else(|| payload.get("text"))
                    .map(extract_text_content)
                    .unwrap_or_default();
                push_normalized_message(&mut messages, "assistant", text);
            }
        }
    }

    if session_id.is_empty() {
        session_id = fallback_session_id_from_path(path);
    }
    if updated_at.is_empty() {
        updated_at = file_mtime_iso(path);
    }
    let title = messages
        .iter()
        .find(|m| m.role == "user")
        .map(|m| first_line_title(&m.text, "Codex CLI Session"))
        .unwrap_or_else(|| format!("Codex · {}", session_id.chars().take(12).collect::<String>()));

    Ok(ParsedExternalSession {
        provider: "codex".into(),
        session_id,
        cwd,
        model,
        title,
        updated_at,
        messages,
    })
}

/// Parses a Claude Code project JSONL transcript into normalized metadata + messages.
pub fn parse_claude_jsonl(path: &Path) -> Result<ParsedExternalSession, String> {
    let file = File::open(path).map_err(|e| format!("open {}: {e}", path.display()))?;
    let reader = BufReader::new(file);
    let mut session_id = String::new();
    let mut cwd = String::new();
    let mut model = String::new();
    let mut updated_at = String::new();
    let mut messages: Vec<HistoryMessage> = Vec::new();

    for line in reader.lines().take(20_000).flatten() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if session_id.is_empty() {
            if let Some(id) = val.get("sessionId").and_then(Value::as_str) {
                if !id.trim().is_empty() {
                    session_id = id.trim().to_string();
                }
            }
        }
        if cwd.is_empty() {
            if let Some(c) = val.get("cwd").and_then(Value::as_str) {
                cwd = c.trim().to_string();
            }
        }
        if let Some(ts) = val.get("timestamp").and_then(Value::as_str) {
            if !ts.is_empty() {
                updated_at = ts.to_string();
            }
        }

        let kind = val.get("type").and_then(Value::as_str).unwrap_or("");
        let msg = val.get("message");
        if model.is_empty() {
            if let Some(m) = msg
                .and_then(|m| m.get("model"))
                .and_then(Value::as_str)
            {
                model = m.trim().to_string();
            }
        }
        if kind == "user" || kind == "assistant" {
            let role = msg
                .and_then(|m| m.get("role"))
                .and_then(Value::as_str)
                .unwrap_or(kind);
            if role == "user" || role == "assistant" {
                let text = msg
                    .and_then(|m| m.get("content"))
                    .or_else(|| val.get("content"))
                    .map(extract_text_content)
                    .unwrap_or_default();
                push_normalized_message(&mut messages, role, text);
            }
        }
    }

    if session_id.is_empty() {
        session_id = fallback_session_id_from_path(path);
    }
    if updated_at.is_empty() {
        updated_at = file_mtime_iso(path);
    }
    let title = messages
        .iter()
        .find(|m| m.role == "user")
        .map(|m| first_line_title(&m.text, "Claude CLI Session"))
        .unwrap_or_else(|| format!("Claude · {}", session_id.chars().take(12).collect::<String>()));

    Ok(ParsedExternalSession {
        provider: "claude_code".into(),
        session_id,
        cwd,
        model,
        title,
        updated_at,
        messages,
    })
}

fn first_line_title(text: &str, fallback: &str) -> String {
    let first = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or(fallback);
    let chars: Vec<char> = first.chars().collect();
    if chars.len() <= 72 {
        first.to_string()
    } else {
        format!("{}…", chars[..72].iter().collect::<String>())
    }
}

fn paths_match_worktree(cwd: &str, worktree_path: &str) -> bool {
    let a = cwd.trim().trim_end_matches(['/', '\\']);
    let b = worktree_path.trim().trim_end_matches(['/', '\\']);
    if a.is_empty() || b.is_empty() {
        return false;
    }
    a == b || a.starts_with(&format!("{b}/")) || b.starts_with(&format!("{a}/"))
}

pub fn list_external_sessions_in_roots(
    codex_roots: &[PathBuf],
    claude_roots: &[PathBuf],
    worktree_path: Option<&str>,
    provider_filter: Option<&str>,
    limit: usize,
) -> Vec<ExternalCliSessionSummary> {
    let want_codex = provider_filter
        .map(|p| p.is_empty() || p == "codex")
        .unwrap_or(true);
    let want_claude = provider_filter
        .map(|p| p.is_empty() || p == "claude_code")
        .unwrap_or(true);
    let cap = if limit == 0 || limit > 100 { 40 } else { limit };
    let mut results = Vec::new();

    if want_codex {
        for root in codex_roots {
            for (path, _) in collect_jsonl_files(root, 6, MAX_SCAN_FILES_PER_PROVIDER) {
                if let Ok(parsed) = parse_codex_jsonl(&path) {
                    if parsed.messages.is_empty() {
                        continue;
                    }
                    let matched = worktree_path
                        .map(|wp| paths_match_worktree(&parsed.cwd, wp))
                        .unwrap_or(false);
                    results.push(ExternalCliSessionSummary {
                        provider: "codex".into(),
                        external_session_id: parsed.session_id,
                        file_path: path.to_string_lossy().into_owned(),
                        cwd: parsed.cwd,
                        title: parsed.title,
                        model: parsed.model,
                        message_count: parsed.messages.len(),
                        updated_at: parsed.updated_at,
                        matched_worktree: matched,
                    });
                }
            }
        }
    }

    if want_claude {
        for root in claude_roots {
            for (path, _) in collect_jsonl_files(root, 4, MAX_SCAN_FILES_PER_PROVIDER) {
                if let Ok(parsed) = parse_claude_jsonl(&path) {
                    if parsed.messages.is_empty() {
                        continue;
                    }
                    let matched = worktree_path
                        .map(|wp| paths_match_worktree(&parsed.cwd, wp))
                        .unwrap_or(false);
                    results.push(ExternalCliSessionSummary {
                        provider: "claude_code".into(),
                        external_session_id: parsed.session_id,
                        file_path: path.to_string_lossy().into_owned(),
                        cwd: parsed.cwd,
                        title: parsed.title,
                        model: parsed.model,
                        message_count: parsed.messages.len(),
                        updated_at: parsed.updated_at,
                        matched_worktree: matched,
                    });
                }
            }
        }
    }

    results.sort_by(|a, b| {
        b.matched_worktree
            .cmp(&a.matched_worktree)
            .then_with(|| b.updated_at.cmp(&a.updated_at))
    });
    results.truncate(cap);
    results
}

pub fn list_external_sessions(
    worktree_path: Option<&str>,
    provider_filter: Option<&str>,
    limit: usize,
) -> Vec<ExternalCliSessionSummary> {
    list_external_sessions_in_roots(
        &codex_sessions_roots(),
        &claude_projects_roots(),
        worktree_path,
        provider_filter,
        limit,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn adopt_external_session_with_roots(
    agent: &AgentManager,
    provider: &str,
    external_session_id: &str,
    file_path: Option<&str>,
    worktree_id: &str,
    title_override: Option<&str>,
    codex_roots: &[PathBuf],
    claude_roots: &[PathBuf],
) -> AgentResult<(Thread, usize)> {
    let prov = provider.trim();
    if prov != "codex" && prov != "claude_code" {
        return Err(AgentError::InvalidParams(format!(
            "unsupported external session provider: {prov}"
        )));
    }
    let wt = agent
        .git
        .get_worktree(worktree_id)
        .map_err(|e| AgentError::NotFound(e.to_string()))?;

    let roots = if prov == "codex" {
        codex_roots
    } else {
        claude_roots
    };

    let admitted_path = if let Some(fp) = file_path.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = PathBuf::from(fp);
        let mut ok_path = None;
        let mut last_err = "no allowed CLI session root exists".to_string();
        for root in roots {
            match admit_transcript_path(root, &candidate) {
                Ok(p) => {
                    ok_path = Some(p);
                    break;
                }
                Err(e) => last_err = e,
            }
        }
        ok_path.ok_or(AgentError::InvalidParams(last_err))?
    } else {
        let all = list_external_sessions_in_roots(codex_roots, claude_roots, None, Some(prov), 100);
        let found = all
            .into_iter()
            .find(|s| s.external_session_id == external_session_id.trim())
            .ok_or_else(|| {
                AgentError::NotFound(format!(
                    "external {prov} session {} not found",
                    external_session_id
                ))
            })?;
        PathBuf::from(found.file_path)
    };

    let parsed = if prov == "codex" {
        parse_codex_jsonl(&admitted_path).map_err(AgentError::Internal)?
    } else {
        parse_claude_jsonl(&admitted_path).map_err(AgentError::Internal)?
    };

    // Ensure conversation begins with user and ends with assistant for import_conversation.
    let mut normalized = parsed.messages;
    if let Some(first_user) = normalized.iter().position(|m| m.role == "user") {
        if first_user > 0 {
            normalized.drain(0..first_user);
        }
    } else {
        normalized.clear();
    }
    if normalized.last().map(|m| m.role.as_str()) == Some("user") {
        normalized.push(HistoryMessage {
            role: "assistant".into(),
            text: "(Adopted mid-turn from local CLI session — continue below.)".into(),
        });
    }

    let mut id_bytes = [0u8; 6];
    rand::thread_rng().fill_bytes(&mut id_bytes);
    let now = Utc::now().to_rfc3339();
    let title = title_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or(parsed.title);

    let mut th = Thread {
        id: format!("th_{}", hex::encode(id_bytes)),
        worktree_id: wt.id.clone(),
        repo_id: wt.repo_id.clone(),
        target_id: wt.target_id.clone(),
        title,
        provider: prov.to_string(),
        model: parsed.model,
        status: "idle".to_string(),
        view_mode: "chat".to_string(),
        policy: "auto".to_string(),
        codex_thread_id: if prov == "codex" {
            parsed.session_id.clone()
        } else {
            String::new()
        },
        claude_session_id: if prov == "claude_code" {
            parsed.session_id.clone()
        } else {
            String::new()
        },
        adopted_source: format!("{prov}:{}", parsed.session_id),
        created_at: now.clone(),
        updated_at: now,
        ..Default::default()
    };

    let imported_count = normalized.len();
    if !normalized.is_empty() {
        agent
            .store
            .import_conversation(&mut th, &normalized)
            .map_err(AgentError::Store)?;
    } else {
        agent.store.upsert_thread(th.clone())?;
    }
    Ok((th, imported_count))
}

pub fn adopt_external_session(
    agent: &AgentManager,
    provider: &str,
    external_session_id: &str,
    file_path: Option<&str>,
    worktree_id: &str,
    title_override: Option<&str>,
) -> AgentResult<(Thread, usize)> {
    adopt_external_session_with_roots(
        agent,
        provider,
        external_session_id,
        file_path,
        worktree_id,
        title_override,
        &codex_sessions_roots(),
        &claude_projects_roots(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profiles::ProfileStore;
    use rover_git::{DaemonConfig, GitManager};
    use rover_net::EventBus;
    use rover_platform::Product;
    use rover_protocol::{Repository, Worktree};
    use rover_pty::{PtyCallbacks, PtyManager};
    use rover_store::Store;
    use std::sync::Arc;

    #[test]
    fn admit_transcript_path_rejects_traversal_and_symlink_escape() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("sessions");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        let legit = root.join("ok.jsonl");
        std::fs::write(&legit, "{}\n").unwrap();
        assert!(admit_transcript_path(&root, &legit).is_ok());

        // Reject `..` traversal
        let traversal = root.join("../outside/secret.jsonl");
        assert!(admit_transcript_path(&root, &traversal).is_err());

        // Reject non-.jsonl file
        let txt = root.join("notes.txt");
        std::fs::write(&txt, "hi").unwrap();
        assert!(admit_transcript_path(&root, &txt).is_err());

        // Reject symlink escaping root
        #[cfg(unix)]
        {
            let secret = outside.join("secret.jsonl");
            std::fs::write(&secret, "{}\n").unwrap();
            let link = root.join("escape.jsonl");
            std::os::unix::fs::symlink(&secret, &link).unwrap();
            assert!(admit_transcript_path(&root, &link).is_err());
        }
    }

    #[test]
    fn scans_parses_and_adopts_codex_and_claude_jsonl_sessions() {
        let dir = tempfile::tempdir().unwrap();
        let codex_root = dir.path().join("codex_sessions");
        let claude_root = dir.path().join("claude_projects");
        let wt_dir = dir.path().join("my_repo");
        std::fs::create_dir_all(codex_root.join("2026/12/22")).unwrap();
        std::fs::create_dir_all(claude_root.join("my-repo")).unwrap();
        std::fs::create_dir_all(&wt_dir).unwrap();

        let wt_str = wt_dir.to_string_lossy().into_owned();
        let codex_file = codex_root.join("2026/12/22/rollout-abc.jsonl");
        std::fs::write(
            &codex_file,
            format!(
                concat!(
                    "{{\"type\":\"session_meta\",\"timestamp\":\"2026-12-22T10:00:00Z\",\"payload\":{{\"id\":\"codex_sess_001\",\"cwd\":\"{}\",\"model\":\"gpt-5.3-codex\"}}}}\n",
                    "{{\"type\":\"response_item\",\"payload\":{{\"role\":\"user\",\"content\":[{{\"type\":\"input_text\",\"text\":\"Refactor PTY drawer height clamping\"}}]}}}}\n",
                    "{{\"type\":\"response_item\",\"payload\":{{\"role\":\"assistant\",\"content\":[{{\"type\":\"output_text\",\"text\":\"Done! Clamped height between 180px and 68vh.\"}}]}}}}\n"
                ),
                wt_str.replace('\\', "\\\\")
            ),
        )
        .unwrap();

        let claude_file = claude_root.join("my-repo/claude_sess_002.jsonl");
        std::fs::write(
            &claude_file,
            format!(
                concat!(
                    "{{\"type\":\"user\",\"sessionId\":\"claude_sess_002\",\"cwd\":\"{}\",\"timestamp\":\"2026-12-22T11:00:00Z\",\"message\":{{\"role\":\"user\",\"content\":\"Audit SQLite v11 migration\"}}}}\n",
                    "{{\"type\":\"assistant\",\"sessionId\":\"claude_sess_002\",\"timestamp\":\"2026-12-22T11:01:00Z\",\"message\":{{\"role\":\"assistant\",\"model\":\"claude-sonnet-4-6\",\"content\":[{{\"type\":\"text\",\"text\":\"Migration v11 preserves all legacy rows cleanly.\"}}]}}}}\n"
                ),
                wt_str.replace('\\', "\\\\")
            ),
        )
        .unwrap();

        let listed = list_external_sessions_in_roots(
            std::slice::from_ref(&codex_root),
            std::slice::from_ref(&claude_root),
            Some(&wt_str),
            None,
            20,
        );
        assert_eq!(listed.len(), 2);
        assert!(listed.iter().all(|s| s.matched_worktree));
        assert!(listed.iter().any(|s| s.external_session_id == "codex_sess_001"));
        assert!(listed.iter().any(|s| s.external_session_id == "claude_sess_002"));

        // Adopt both into a live AgentManager + SQLite store.
        let store = Arc::new(Store::open(dir.path().join("adopt.db")).unwrap());
        let profiles = Arc::new(ProfileStore::open(Some(dir.path())).unwrap());
        let mut cfg = DaemonConfig::default_for_product("prism-rover").unwrap();
        cfg.data_dir = dir.path().to_string_lossy().into_owned();
        let bus = Arc::new(EventBus::new(store.clone()));
        let git = Arc::new(GitManager::new(
            store.clone(),
            cfg.clone(),
            Product::embedded_prism_rover(),
            None,
        ));
        let pty = Arc::new(PtyManager::new(65536, String::new(), PtyCallbacks::default()));
        let mgr = AgentManager::new(
            store.clone(),
            profiles,
            git,
            pty,
            bus,
            Product::embedded_prism_rover(),
            cfg,
        );

        store
            .upsert_repository(Repository {
                id: "repo_1".into(),
                name: "my_repo".into(),
                path: wt_str.clone(),
                ..Default::default()
            })
            .unwrap();
        store
            .upsert_worktree(Worktree {
                id: "wt_1".into(),
                repo_id: "repo_1".into(),
                name: "main".into(),
                branch: "main".into(),
                path: wt_str,
                is_main: true,
                ..Default::default()
            })
            .unwrap();

        let (codex_th, n1) = adopt_external_session_with_roots(
            &mgr,
            "codex",
            "codex_sess_001",
            None,
            "wt_1",
            None,
            std::slice::from_ref(&codex_root),
            std::slice::from_ref(&claude_root),
        )
        .unwrap();
        assert_eq!(n1, 2);
        assert_eq!(codex_th.codex_thread_id, "codex_sess_001");
        assert_eq!(codex_th.adopted_source, "codex:codex_sess_001");
        assert_eq!(store.list_thread_events(&codex_th.id, 0, 20).unwrap().len(), 2);

        let (claude_th, n2) = adopt_external_session_with_roots(
            &mgr,
            "claude_code",
            "claude_sess_002",
            None,
            "wt_1",
            Some("SQLite Audit"),
            std::slice::from_ref(&codex_root),
            std::slice::from_ref(&claude_root),
        )
        .unwrap();
        assert_eq!(n2, 2);
        assert_eq!(claude_th.title, "SQLite Audit");
        assert_eq!(claude_th.claude_session_id, "claude_sess_002");
        assert_eq!(claude_th.adopted_source, "claude_code:claude_sess_002");
    }
}
