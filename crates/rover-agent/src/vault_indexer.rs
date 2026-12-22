//! Cross-Agent AI Vault FTS5 Incremental Indexer (inspired by Orca's
//! `session-search-indexer`).
//!
//! Indexes three sources into SQLite FTS5 (`vault_fts` / `vault_fts_docs`):
//! 1. PrismRover native threads and message/tool event transcripts
//! 2. Global & Repo Memories
//! 3. External Claude Code & Codex JSONL session logs
//!
//! Uses a 24-hour `(mtime_ms, size_bytes)` stat-cache to avoid re-reading
//! unchanged session logs and enforces a per-pass `pass_deadline_ms` time budget.

use crate::session_adopt::{
    list_external_sessions, list_external_sessions_in_roots, parse_claude_jsonl, parse_codex_jsonl,
};
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use rover_store::{Store, VaultDocInput, VaultFtsStats, VaultSearchHit};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, UNIX_EPOCH};

const STAT_CACHE_TTL_HOURS: i64 = 24;
const MAX_DOC_BODY_BYTES: usize = 128 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultReindexResult {
    pub indexed: usize,
    pub skipped: usize,
    pub elapsed_ms: u64,
    pub complete: bool,
    pub stats: VaultFtsStats,
}

pub struct VaultIndexer {
    store: Arc<Store>,
}

impl VaultIndexer {
    pub fn new(store: Arc<Store>) -> Self {
        Self { store }
    }

    pub fn search(
        &self,
        query: &str,
        source_kind: Option<&str>,
        limit: usize,
    ) -> Result<Vec<VaultSearchHit>, String> {
        self.store
            .search_vault_fts(query, source_kind, limit)
            .map_err(|e| e.to_string())
    }

    pub fn stats(&self) -> Result<VaultFtsStats, String> {
        self.store.vault_fts_stats().map_err(|e| e.to_string())
    }

    /// Incrementally indexes a single PrismRover thread (safe to invoke after
    /// turn completion without blocking the event loop).
    pub fn index_thread(&self, thread_id: &str) -> Result<bool, String> {
        let th = match self.store.get_thread(thread_id) {
            Ok(t) => t,
            Err(_) => return Ok(false),
        };
        let events = self
            .store
            .list_thread_events(&th.id, 0, 500)
            .unwrap_or_default();
        let mut body = String::new();
        for ev in &events {
            if let Some(txt) = extract_event_text(&ev.kind, &ev.payload) {
                if !body.is_empty() {
                    body.push('\n');
                }
                body.push_str(&txt);
                if body.len() >= MAX_DOC_BODY_BYTES {
                    truncate_utf8(&mut body, MAX_DOC_BODY_BYTES);
                    break;
                }
            }
        }
        let doc_id = format!("thread:{}", th.id);
        let size_bytes = body.len() as i64;
        let mtime_ms = parse_ts_ms(&th.updated_at);
        if self.stat_cache_fresh(&doc_id, mtime_ms, size_bytes, false) {
            return Ok(false);
        }
        self.store
            .upsert_vault_doc(&VaultDocInput {
                doc_id,
                source_kind: "thread".into(),
                ref_id: th.id.clone(),
                thread_id: th.id.clone(),
                title: th.title.clone(),
                body,
                file_path: String::new(),
                mtime_ms,
                size_bytes,
                updated_at: th.updated_at.clone(),
            })
            .map_err(|e| e.to_string())?;
        Ok(true)
    }

    /// Runs an incremental indexing pass bounded by `pass_deadline_ms`.
    pub fn run_pass(
        &self,
        pass_deadline_ms: u64,
        force: bool,
    ) -> Result<VaultReindexResult, String> {
        self.run_pass_with_external_roots(pass_deadline_ms, force, None, None)
    }

    pub fn run_pass_with_external_roots(
        &self,
        pass_deadline_ms: u64,
        force: bool,
        codex_roots: Option<&[PathBuf]>,
        claude_roots: Option<&[PathBuf]>,
    ) -> Result<VaultReindexResult, String> {
        let started = Instant::now();
        let budget = Duration::from_millis(pass_deadline_ms.clamp(25, 30_000));
        let mut indexed = 0usize;
        let mut skipped = 0usize;
        let mut complete = true;

        // 1. PrismRover threads
        if let Ok(threads) = self.store.list_threads("", "") {
            for th in threads {
                if started.elapsed() >= budget {
                    complete = false;
                    break;
                }
                match self.index_thread_with_force(&th.id, force) {
                    Ok(true) => indexed += 1,
                    Ok(false) => skipped += 1,
                    Err(_) => skipped += 1,
                }
            }
        }

        // 2. Global memories & Repo memories
        if complete {
            if let Ok(globals) = self.store.list_global_memories() {
                for mem in globals {
                    if started.elapsed() >= budget {
                        complete = false;
                        break;
                    }
                    let doc_id = format!("gmem:{}", mem.id);
                    let mtime_ms = parse_ts_ms(&mem.updated_at);
                    let size_bytes = mem.content.len() as i64;
                    if !force && self.stat_cache_fresh(&doc_id, mtime_ms, size_bytes, false) {
                        skipped += 1;
                        continue;
                    }
                    let _ = self.store.upsert_vault_doc(&VaultDocInput {
                        doc_id,
                        source_kind: "memory".into(),
                        ref_id: mem.id.clone(),
                        thread_id: String::new(),
                        title: mem.title.clone(),
                        body: mem.content.clone(),
                        file_path: String::new(),
                        mtime_ms,
                        size_bytes,
                        updated_at: mem.updated_at.clone(),
                    });
                    indexed += 1;
                }
            }
        }

        if complete {
            if let Ok(repos) = self.store.list_repositories() {
                'repo_loop: for repo in repos {
                    if let Ok(mems) = self.store.list_repo_memories(&repo.id) {
                        for mem in mems {
                            if started.elapsed() >= budget {
                                complete = false;
                                break 'repo_loop;
                            }
                            let doc_id = format!("rmem:{}", mem.id);
                            let mtime_ms = parse_ts_ms(&mem.updated_at);
                            let size_bytes = mem.content.len() as i64;
                            if !force
                                && self.stat_cache_fresh(&doc_id, mtime_ms, size_bytes, false)
                            {
                                skipped += 1;
                                continue;
                            }
                            let _ = self.store.upsert_vault_doc(&VaultDocInput {
                                doc_id,
                                source_kind: "memory".into(),
                                ref_id: mem.id.clone(),
                                thread_id: String::new(),
                                title: format!("[{}] {}", repo.name, mem.title),
                                body: mem.content.clone(),
                                file_path: String::new(),
                                mtime_ms,
                                size_bytes,
                                updated_at: mem.updated_at.clone(),
                            });
                            indexed += 1;
                        }
                    }
                }
            }
        }

        // 3. External Claude Code / Codex JSONL sessions (with 24h stat cache)
        if complete {
            let externals = match (codex_roots, claude_roots) {
                (Some(cx), Some(cl)) => list_external_sessions_in_roots(cx, cl, None, None, 100),
                _ => list_external_sessions(None, None, 100),
            };
            for sess in externals {
                if started.elapsed() >= budget {
                    complete = false;
                    break;
                }
                let path = Path::new(&sess.file_path);
                let (mtime_ms, size_bytes) = file_mtime_size(path);
                let doc_id = format!("ext:{}:{}", sess.provider, sess.external_session_id);
                if !force && self.stat_cache_fresh(&doc_id, mtime_ms, size_bytes, true) {
                    skipped += 1;
                    continue;
                }
                let parsed = if sess.provider == "codex" {
                    parse_codex_jsonl(path)
                } else {
                    parse_claude_jsonl(path)
                };
                let Ok(parsed) = parsed else {
                    skipped += 1;
                    continue;
                };
                let mut body = String::new();
                for msg in &parsed.messages {
                    if !body.is_empty() {
                        body.push('\n');
                    }
                    body.push_str(&msg.role);
                    body.push_str(": ");
                    body.push_str(&msg.text);
                    if body.len() >= MAX_DOC_BODY_BYTES {
                        truncate_utf8(&mut body, MAX_DOC_BODY_BYTES);
                        break;
                    }
                }
                let _ = self.store.upsert_vault_doc(&VaultDocInput {
                    doc_id,
                    source_kind: "external_session".into(),
                    ref_id: sess.external_session_id.clone(),
                    thread_id: String::new(),
                    title: format!("[{}] {}", sess.provider, sess.title),
                    body,
                    file_path: sess.file_path.clone(),
                    mtime_ms,
                    size_bytes,
                    updated_at: sess.updated_at.clone(),
                });
                indexed += 1;
            }
        }

        let stats = self.stats()?;
        Ok(VaultReindexResult {
            indexed,
            skipped,
            elapsed_ms: started.elapsed().as_millis() as u64,
            complete,
            stats,
        })
    }

    fn index_thread_with_force(&self, thread_id: &str, force: bool) -> Result<bool, String> {
        if !force {
            return self.index_thread(thread_id);
        }
        let th = self.store.get_thread(thread_id).map_err(|e| e.to_string())?;
        let events = self
            .store
            .list_thread_events(&th.id, 0, 500)
            .unwrap_or_default();
        let mut body = String::new();
        for ev in &events {
            if let Some(txt) = extract_event_text(&ev.kind, &ev.payload) {
                if !body.is_empty() {
                    body.push('\n');
                }
                body.push_str(&txt);
                if body.len() >= MAX_DOC_BODY_BYTES {
                    truncate_utf8(&mut body, MAX_DOC_BODY_BYTES);
                    break;
                }
            }
        }
        self.store
            .upsert_vault_doc(&VaultDocInput {
                doc_id: format!("thread:{}", th.id),
                source_kind: "thread".into(),
                ref_id: th.id.clone(),
                thread_id: th.id.clone(),
                title: th.title.clone(),
                body: body.clone(),
                file_path: String::new(),
                mtime_ms: parse_ts_ms(&th.updated_at),
                size_bytes: body.len() as i64,
                updated_at: th.updated_at.clone(),
            })
            .map_err(|e| e.to_string())?;
        Ok(true)
    }

    fn stat_cache_fresh(
        &self,
        doc_id: &str,
        mtime_ms: i64,
        size_bytes: i64,
        enforce_ttl: bool,
    ) -> bool {
        let Ok(Some(stat)) = self.store.get_vault_doc_stat(doc_id) else {
            return false;
        };
        if stat.mtime_ms != mtime_ms || stat.size_bytes != size_bytes {
            return false;
        }
        if !enforce_ttl {
            return true;
        }
        if let Ok(indexed_at) = DateTime::parse_from_rfc3339(&stat.indexed_at) {
            let age = Utc::now().signed_duration_since(indexed_at.with_timezone(&Utc));
            return age < ChronoDuration::hours(STAT_CACHE_TTL_HOURS);
        }
        false
    }
}

fn extract_event_text(kind: &str, payload: &serde_json::Value) -> Option<String> {
    if !matches!(
        kind,
        "user_message"
            | "assistant_message"
            | "assistant_delta"
            | "tool_call"
            | "tool_result"
            | "error"
            | "plan"
    ) {
        return None;
    }
    for key in ["text", "content", "message", "summary", "output", "command"] {
        if let Some(s) = payload.get(key).and_then(|v| v.as_str()) {
            let t = s.trim();
            if !t.is_empty() {
                return Some(t.to_string());
            }
        }
    }
    None
}

fn parse_ts_ms(rfc3339: &str) -> i64 {
    DateTime::parse_from_rfc3339(rfc3339)
        .map(|dt| dt.timestamp_millis())
        .unwrap_or(0)
}

fn file_mtime_size(path: &Path) -> (i64, i64) {
    let Ok(meta) = std::fs::metadata(path) else {
        return (0, 0);
    };
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    (mtime, meta.len() as i64)
}

fn truncate_utf8(s: &mut String, max_bytes: usize) {
    if s.len() <= max_bytes {
        return;
    }
    let mut idx = max_bytes;
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    s.truncate(idx);
}

#[cfg(test)]
mod tests {
    use super::*;
    use rover_protocol::{GlobalMemoryEntry, Repository, Thread, ThreadEvent, Worktree};
    use serde_json::json;
    use tempfile::tempdir;

    #[test]
    fn indexes_threads_memories_and_external_sessions_with_stat_cache_skip() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        store
            .upsert_repository(Repository {
                id: "repo_1".into(),
                name: "PrismRover".into(),
                path: "/tmp/prism".into(),
                default_branch: "main".into(),
                added_at: "2026-12-22T00:00:00Z".into(),
                ..Default::default()
            })
            .unwrap();
        store
            .upsert_worktree(Worktree {
                id: "wt_1".into(),
                repo_id: "repo_1".into(),
                target_id: "local".into(),
                name: "main".into(),
                branch: "main".into(),
                path: "/tmp/prism".into(),
                is_main: true,
                created_at: "2026-12-22T00:00:00Z".into(),
                ..Default::default()
            })
            .unwrap();
        store
            .upsert_thread(Thread {
                id: "th_vault_1".into(),
                worktree_id: "wt_1".into(),
                repo_id: "repo_1".into(),
                target_id: "local".into(),
                title: "WebRTC DTLS Pinning Investigation".into(),
                provider: "codex".into(),
                model: "gpt-5-codex".into(),
                status: "idle".into(),
                view_mode: "chat".into(),
                policy: "auto".into(),
                created_at: "2026-12-22T10:00:00Z".into(),
                updated_at: "2026-12-22T10:05:00Z".into(),
                ..Default::default()
            })
            .unwrap();
        store
            .append_thread_event(ThreadEvent {
                id: "ev_1".into(),
                event_id: 1,
                thread_id: "th_vault_1".into(),
                turn: 1,
                kind: "assistant_message".into(),
                payload: json!({ "text": "Verified DTLS SHA-256 fingerprint pinning in p2p.rs." }),
                timestamp: "2026-12-22T10:05:00Z".into(),
            })
            .unwrap();
        store
            .upsert_global_memory(GlobalMemoryEntry {
                id: "gm_1".into(),
                title: "Zero TURN Rule".into(),
                category: "security".into(),
                content: "Never enable TURN relays; fail closed on direct P2P.".into(),
                pinned: true,
                source: "manual".into(),
                updated_at: "2026-12-22T10:06:00Z".into(),
            })
            .unwrap();

        // Seed a fake Codex JSONL session
        let ext_dir = tempdir().unwrap();
        let codex_root = ext_dir.path().join("codex");
        let claude_root = ext_dir.path().join("claude");
        std::fs::create_dir_all(&codex_root).unwrap();
        std::fs::create_dir_all(&claude_root).unwrap();
        let codex_file = codex_root.join("rollout-test.jsonl");
        let sample_jsonl = concat!(
            r#"{"type":"session_meta","payload":{"id":"codex_hist_42","cwd":"/tmp/prism","timestamp":"2026-12-22T09:00:00Z"}}"#,
            "\n",
            r#"{"type":"event_msg","payload":{"type":"user_message","message":"How did we implement UnifiedPush blind wakeup?"}}"#,
            "\n",
            r#"{"type":"event_msg","payload":{"type":"agent_message","message":"We used UnifiedPushReceiver with zero-content payload."}}"#,
            "\n"
        );
        std::fs::write(&codex_file, sample_jsonl).unwrap();

        let indexer = VaultIndexer::new(store.clone());
        let first = indexer
            .run_pass_with_external_roots(
                5000,
                false,
                Some(std::slice::from_ref(&codex_root)),
                Some(std::slice::from_ref(&claude_root)),
            )
            .unwrap();
        assert_eq!(first.indexed, 3);
        assert!(first.complete);

        // Second pass skips all 3 unchanged documents via stat cache!
        let second = indexer
            .run_pass_with_external_roots(5000, false, Some(&[codex_root]), Some(&[claude_root]))
            .unwrap();
        assert_eq!(second.indexed, 0);
        assert_eq!(second.skipped, 3);

        // Search finds thread, memory, and external Codex session.
        assert_eq!(indexer.search("fingerprint pinning", None, 10).unwrap().len(), 1);
        assert_eq!(indexer.search("TURN relays", Some("memory"), 10).unwrap().len(), 1);
        assert_eq!(
            indexer
                .search("UnifiedPushReceiver", Some("external_session"), 10)
                .unwrap()
                .len(),
            1
        );
    }
}
