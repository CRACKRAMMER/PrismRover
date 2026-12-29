//! External local CLI session discovery & adoption (`~/.codex/sessions/**/*.jsonl`
//! and `~/.claude/projects/**/*.jsonl`).
//!
//! Applies strict path admission (`admit_transcript_path`, inspired by Orca)
//! rejecting `..` components and symlink escapes outside the allowed CLI session
//! root before reading any transcript file.

use crate::manager::{AgentError, AgentManager, AgentResult};
use chrono::Utc;
use rand::RngCore;
use rover_platform::cli_env::home_dir;
use rover_protocol::{ExternalCliSessionSummary, HistoryMessage, Thread};
use serde_json::Value;
mod transcript;
use std::path::{Component, Path, PathBuf};
use std::time::{Instant, UNIX_EPOCH};
use transcript::Snapshot;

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
    let canon_root = std::fs::canonicalize(root).map_err(|_| "session root unavailable")?;
    let canon_candidate = std::fs::canonicalize(candidate).map_err(|_| "transcript unavailable")?;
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

pub(crate) fn codex_sessions_roots() -> Vec<PathBuf> {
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

pub(crate) fn claude_projects_roots() -> Vec<PathBuf> {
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

/// Fast, non-parsing catalog for both Vault refresh and the import picker.
/// The opaque key includes the file and generation, not just the CLI ID.
/// Copies of the same session in different roots cannot evict each other.
pub(crate) struct Source {
    pub provider: &'static str,
    root: PathBuf,
    pub path: PathBuf,
    pub generation: String,
    pub modified_ns: u128,
    pub size_bytes: i64,
}

impl Source {
    pub(crate) fn admit(provider: &'static str, root: &Path, path: &Path) -> Option<Self> {
        use sha2::{Digest, Sha256};
        let path = admit_transcript_path(root, path).ok()?;
        let info = path.symlink_metadata().ok()?;
        if !info.is_file() {
            return None;
        }
        let modified_ns = info
            .modified()
            .ok()?
            .duration_since(UNIX_EPOCH)
            .ok()?
            .as_nanos();
        let size_bytes = i64::try_from(info.len()).ok()?;
        let mut digest = Sha256::new();
        digest.update(path.to_str()?.as_bytes());
        digest.update(modified_ns.to_le_bytes());
        digest.update(size_bytes.to_le_bytes());
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            digest.update(info.dev().to_le_bytes());
            digest.update(info.ino().to_le_bytes());
            digest.update(info.ctime().to_le_bytes());
            digest.update(info.ctime_nsec().to_le_bytes());
        }
        let generation = format!("cli:{provider}:{:x}", digest.finalize());
        Some(Self {
            provider,
            root: root.into(),
            path,
            generation,
            modified_ns,
            size_bytes,
        })
    }

    pub(crate) fn read(&self) -> Option<ParsedExternalSession> {
        let snapshot = read_snapshot(&self.root, &self.path).ok()?;
        let after = Self::admit(self.provider, &self.root, &self.path)?;
        if self.generation != after.generation {
            return None;
        }
        let parsed = snapshot.parse(self.provider, &self.path).ok()?;
        (!parsed.messages.is_empty()).then_some(parsed)
    }
}

pub(crate) fn sources(
    provider: &'static str,
    roots: &[PathBuf],
    deadline: Option<Instant>,
) -> Option<Vec<Source>> {
    let depth = if provider == "codex" { 6 } else { 4 };
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for root in roots {
        let Ok(canonical) = root.canonicalize() else {
            continue;
        };
        if !seen.insert(canonical) {
            continue;
        }
        let mut dirs = vec![(root.clone(), 0)];
        let mut remaining = 25_000;
        while let Some((dir, d)) = dirs.pop() {
            if remaining == 0 {
                break;
            }
            if deadline.is_some_and(|t| Instant::now() >= t) {
                return None;
            }
            let Ok(entries) = std::fs::read_dir(dir) else {
                continue;
            };
            for entry in entries.flatten() {
                if remaining == 0 {
                    break;
                }
                remaining -= 1;
                if deadline.is_some_and(|t| Instant::now() >= t) {
                    return None;
                }
                let Ok(ft) = entry.file_type() else {
                    continue;
                };
                let path = entry.path();
                if ft.is_dir() && d < depth {
                    dirs.push((path, d + 1));
                } else if ft.is_file()
                    && path
                        .extension()
                        .is_some_and(|s| s.eq_ignore_ascii_case("jsonl"))
                {
                    if let Some(item) = Source::admit(provider, root, &path) {
                        out.push(item);
                    }
                }
            }
        }
    }
    out.sort_unstable_by(|a, b| {
        b.modified_ns
            .cmp(&a.modified_ns)
            .then_with(|| a.path.cmp(&b.path))
    });
    out.truncate(MAX_SCAN_FILES_PER_PROVIDER);
    Some(out)
}

fn extract_text_content(val: &Value) -> String {
    if let Some(s) = val.as_str() {
        return s.to_string();
    }
    if let Some(arr) = val.as_array() {
        let mut parts = Vec::new();
        for item in arr {
            if item
                .get("type")
                .and_then(Value::as_str)
                .is_some_and(|kind| !matches!(kind, "text" | "input_text" | "output_text"))
            {
                continue;
            }
            if let Some(s) = item.as_str() {
                if !s.trim().is_empty() {
                    parts.push(s.to_string());
                }
            } else if let Some(t) = item
                .get("text")
                .or_else(|| item.get("input_text"))
                .or_else(|| item.get("output_text"))
                .and_then(Value::as_str)
            {
                if !t.trim().is_empty() {
                    parts.push(t.to_string());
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
    let mut end = max_bytes.saturating_sub('…'.len_utf8());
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
    pub revision: String,
    pub truncated: bool,
    native_id: bool,
}

fn fallback_session_id_from_path(path: &Path) -> String {
    path.file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("session")
        .to_string()
}

fn read_snapshot(root: &Path, path: &Path) -> Result<Snapshot, String> {
    let root = root
        .canonicalize()
        .map_err(|_| "session directory unavailable")?;
    let rel = path
        .strip_prefix(&root)
        .ok()
        .and_then(Path::to_str)
        .ok_or("invalid transcript path")?;
    let file =
        rover_git::open_regular_file(&root, rel).map_err(|_| "cannot read local transcript")?;
    Snapshot::read(file)
}

fn parse_file(provider: &str, path: &Path) -> Result<ParsedExternalSession, String> {
    let root = path.parent().ok_or("invalid transcript path")?;
    let approved = admit_transcript_path(root, path)?;
    read_snapshot(root, &approved)?.parse(provider, &approved)
}

pub fn parse_codex_jsonl(path: &Path) -> Result<ParsedExternalSession, String> {
    parse_file("codex", path)
}

pub fn parse_claude_jsonl(path: &Path) -> Result<ParsedExternalSession, String> {
    parse_file("claude_code", path)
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
    let cwd = Path::new(cwd);
    let worktree = Path::new(worktree_path);
    cwd.is_absolute()
        && worktree.is_absolute()
        && !cwd.components().any(|c| matches!(c, Component::ParentDir))
        && cwd.starts_with(worktree)
}

impl ParsedExternalSession {
    fn can_resume(&self, worktree: &str) -> bool {
        self.native_id
            && paths_match_worktree(&self.cwd, worktree)
            && Path::new(&self.cwd) == Path::new(worktree)
    }
}

/// A directory with many 100 MiB logs should not require gigabytes of
/// reads on each filter change. Limit opens, bytes *and* returned items.
const MAX_PAGE_BYTES: u64 = 24 * 1024 * 1024;
const MAX_PAGE_OPENS: usize = 100;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPage {
    pub sessions: Vec<ExternalCliSessionSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    pub skipped: usize,
    pub catalog_limited: bool,
}

fn history_page(
    codex_roots: &[PathBuf],
    claude_roots: &[PathBuf],
    worktree: Option<&str>,
    filter: Option<&str>,
    limit: usize,
    cursor: Option<&str>,
) -> Result<HistoryPage, &'static str> {
    use sha2::{Digest, Sha256};
    let provider_filter = filter.unwrap_or_default();
    if !matches!(provider_filter, "" | "codex" | "claude_code")
        || worktree.is_some_and(|scope| scope.len() > 4096)
        || cursor.is_some_and(|c| c.len() != 64)
    {
        return Err("invalid history parameters; refresh and try again");
    }
    let mut candidates = Vec::new();
    let mut catalog_limited = false;
    for (provider, roots) in [("codex", codex_roots), ("claude_code", claude_roots)] {
        if provider_filter.is_empty() || provider_filter == provider {
            let files = sources(provider, roots, None).unwrap_or_default();
            catalog_limited |= files.len() == MAX_SCAN_FILES_PER_PROVIDER;
            candidates.extend(files);
        }
    }
    candidates.sort_by_key(|file| std::cmp::Reverse(file.modified_ns));

    // Bind continuation to the ordered, already inspected prefix. Adding or
    // moving a newer log must not skip items, reuse stale summaries or let
    // a cursor address an arbitrary path. Never accept a client file offset.
    let mut prefix = Sha256::new();
    prefix.update(provider_filter.as_bytes());
    prefix.update([0]);
    prefix.update(worktree.unwrap_or_default().as_bytes());
    let mut files = candidates.into_iter().peekable();
    if let Some(cursor) = cursor {
        loop {
            let file = files
                .next()
                .ok_or("history changed; refresh and try again")?;
            prefix.update(file.generation.as_bytes());
            if hex::encode(prefix.clone().finalize()) == cursor {
                break;
            }
        }
    }

    let cap = if (1..=100).contains(&limit) {
        limit
    } else {
        40
    };
    let mut left = MAX_PAGE_BYTES;
    let mut sessions = Vec::new();
    let mut skipped = 0;
    let mut next_cursor = None;
    while let Some(source) = files.peek() {
        let cost = transcript::MAX_SNAPSHOT.min(source.size_bytes as u64);
        if sessions.len() >= cap || sessions.len() + skipped >= MAX_PAGE_OPENS || cost > left {
            next_cursor = Some(hex::encode(prefix.finalize()));
            break;
        }
        left -= cost;
        prefix.update(source.generation.as_bytes());
        let Some(source) = files.next() else { break };
        let Some(parsed) = source.read() else {
            skipped += 1;
            continue;
        };
        let matched_worktree = worktree.is_some_and(|wp| paths_match_worktree(&parsed.cwd, wp));
        let can_resume = worktree.is_some_and(|wp| parsed.can_resume(wp));
        sessions.push(ExternalCliSessionSummary {
            provider: source.provider.into(),
            external_session_id: parsed.session_id,
            file_path: source.path.to_string_lossy().into_owned(),
            cwd: parsed.cwd,
            title: parsed.title,
            model: parsed.model,
            message_count: parsed.messages.len(),
            updated_at: parsed.updated_at,
            matched_worktree,
            revision: parsed.revision,
            can_resume,
            truncated: parsed.truncated,
        });
    }
    sessions.sort_by_key(|item| !item.matched_worktree);
    Ok(HistoryPage {
        sessions,
        next_cursor,
        skipped,
        catalog_limited,
    })
}

pub fn list_external_sessions_in_roots(
    codex_roots: &[PathBuf],
    claude_roots: &[PathBuf],
    worktree_path: Option<&str>,
    provider_filter: Option<&str>,
    limit: usize,
) -> Vec<ExternalCliSessionSummary> {
    history_page(
        codex_roots,
        claude_roots,
        worktree_path,
        provider_filter,
        limit,
        None,
    )
    .map(|page| page.sessions)
    .unwrap_or_default()
}

pub fn list_external_sessions(
    worktree_path: Option<&str>,
    provider_filter: Option<&str>,
    limit: usize,
    cursor: Option<&str>,
) -> Result<HistoryPage, &'static str> {
    history_page(
        &codex_sessions_roots(),
        &claude_projects_roots(),
        worktree_path,
        provider_filter,
        limit,
        cursor,
    )
}

#[derive(serde::Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AdoptionMode {
    Copy,
    Resume,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Adoption {
    pub provider: String,
    pub external_session_id: String,
    pub file_path: Option<String>,
    pub worktree_id: String,
    pub title: Option<String>,
    pub expected_revision: String,
    pub mode: AdoptionMode,
}

pub fn adopt_external_session(
    agent: &AgentManager,
    request: Adoption,
) -> AgentResult<(Thread, usize)> {
    adopt_external_session_with_roots(
        agent,
        request,
        &codex_sessions_roots(),
        &claude_projects_roots(),
    )
}

fn adopt_external_session_with_roots(
    agent: &AgentManager,
    request: Adoption,
    codex_roots: &[PathBuf],
    claude_roots: &[PathBuf],
) -> AgentResult<(Thread, usize)> {
    let prov = request.provider.as_str();
    let roots = match prov {
        "codex" => codex_roots,
        "claude_code" => claude_roots,
        _ => return Err(AgentError::InvalidParams("unsupported CLI provider".into())),
    };
    let invalid = || {
        AgentError::InvalidParams(
            "transcript changed or unavailable; refresh and select it again".into(),
        )
    };
    if request.expected_revision.len() != 64 || request.external_session_id.trim().is_empty() {
        return Err(invalid());
    }
    let wt = agent
        .git
        .get_worktree(&request.worktree_id)
        .map_err(|_| AgentError::NotFound("target workspace unavailable".into()))?;
    if wt.status != "ready" || wt.target_id != "local" || !Path::new(&wt.path).is_dir() {
        return Err(AgentError::InvalidParams(
            "select an available local workspace for CLI history".into(),
        ));
    }
    let selected = match request.file_path {
        Some(path) => PathBuf::from(path),
        None => {
            let indexed =
                list_external_sessions_in_roots(codex_roots, claude_roots, None, Some(prov), 100);
            let mut matches = indexed
                .into_iter()
                .filter(|s| s.external_session_id == request.external_session_id);
            let first = matches.next().ok_or_else(invalid)?;
            if matches.next().is_some() {
                return Err(invalid());
            }
            PathBuf::from(first.file_path)
        }
    };
    let (root, path) = roots
        .iter()
        .find_map(|root| {
            admit_transcript_path(root, &selected)
                .ok()
                .map(|path| (root, path))
        })
        .ok_or_else(invalid)?;
    let snapshot = read_snapshot(root, &path).map_err(|_| invalid())?;
    if snapshot.revision != request.expected_revision {
        return Err(invalid());
    }
    let parsed = snapshot.parse(prov, &path).map_err(|_| invalid())?;
    if parsed.session_id != request.external_session_id || parsed.messages.is_empty() {
        return Err(invalid());
    }
    let resume = request.mode == AdoptionMode::Resume;
    if resume && !parsed.can_resume(&wt.path) {
        return Err(AgentError::InvalidParams(
            "resume requires the original workspace; import a copy instead".into(),
        ));
    }
    let normalized = parsed.messages;
    let title_override = request.title.as_deref();
    if title_override.is_some_and(|t| t.len() > 512 || t.chars().any(char::is_control)) {
        return Err(AgentError::InvalidParams("invalid session title".into()));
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
        codex_thread_id: if resume && prov == "codex" {
            parsed.session_id.clone()
        } else {
            String::new()
        },
        claude_session_id: if resume && prov == "claude_code" {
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
    agent
        .store
        .import_cli_conversation(&mut th, &normalized)
        .map_err(AgentError::Store)?;
    Ok((th, imported_count))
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
        assert!(listed
            .iter()
            .any(|s| s.external_session_id == "codex_sess_001"));
        assert!(listed
            .iter()
            .any(|s| s.external_session_id == "claude_sess_002"));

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
        let pty = Arc::new(PtyManager::new(
            65536,
            String::new(),
            PtyCallbacks::default(),
        ));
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

        let adopt = |provider: &str, title: Option<String>| {
            let item = listed.iter().find(|s| s.provider == provider).unwrap();
            let request = Adoption {
                provider: provider.into(),
                external_session_id: item.external_session_id.clone(),
                file_path: None,
                worktree_id: "wt_1".into(),
                title,
                expected_revision: item.revision.clone(),
                mode: AdoptionMode::Resume,
            };
            adopt_external_session_with_roots(
                &mgr,
                request,
                std::slice::from_ref(&codex_root),
                std::slice::from_ref(&claude_root),
            )
        };
        let (codex_th, n1) = adopt("codex", None).unwrap();
        assert!(adopt("codex", None).is_err());
        assert_eq!(n1, 2);
        assert_eq!(codex_th.codex_thread_id, "codex_sess_001");
        assert_eq!(codex_th.adopted_source, "codex:codex_sess_001");
        assert_eq!(
            store.list_thread_events(&codex_th.id, 0, 20).unwrap().len(),
            2
        );

        let (claude_th, n2) = adopt("claude_code", Some("SQLite Audit".into())).unwrap();
        assert_eq!(n2, 2);
        assert_eq!(claude_th.title, "SQLite Audit");
        assert_eq!(claude_th.claude_session_id, "claude_sess_002");
        assert_eq!(claude_th.adopted_source, "claude_code:claude_sess_002");
    }
}
