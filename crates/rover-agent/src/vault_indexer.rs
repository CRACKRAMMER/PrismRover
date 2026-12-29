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

use crate::session_adopt::{claude_projects_roots, codex_sessions_roots, sources, Source};
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use rover_store::{Store, VaultDocInput, VaultFtsStats, VaultSearchHit, VaultVisibility};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

mod memory;
use std::time::{Duration, Instant};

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

struct CliRoots {
    codex: Vec<PathBuf>,
    claude: Vec<PathBuf>,
}

impl CliRoots {
    fn current(&self, hit: &VaultSearchHit) -> bool {
        let (provider, roots) = if hit.doc_id.starts_with("cli:codex:") {
            ("codex", &self.codex)
        } else if hit.doc_id.starts_with("cli:claude_code:") {
            ("claude_code", &self.claude)
        } else {
            return false;
        };
        let path = Path::new(&hit.file_path);
        roots.iter().any(|root| {
            Source::admit(provider, root, path).is_some_and(|s| s.generation == hit.doc_id)
        })
    }
}

pub struct VaultIndexer {
    store: Arc<Store>,
    pass: Mutex<()>,
    thread_index: Mutex<()>,
    external: Mutex<Arc<CliRoots>>,
}

impl VaultIndexer {
    pub fn new(store: Arc<Store>) -> Self {
        Self {
            store,
            pass: Mutex::new(()),
            thread_index: Mutex::new(()),
            external: Mutex::new(Arc::new(CliRoots {
                codex: codex_sessions_roots(),
                claude: claude_projects_roots(),
            })),
        }
    }

    pub fn search(
        &self,
        query: &str,
        source_kind: Option<&str>,
        limit: usize,
    ) -> Result<Vec<VaultSearchHit>, String> {
        self.search_visible(query, source_kind, limit, VaultVisibility::Host)
    }

    pub fn search_visible(
        &self,
        query: &str,
        source_kind: Option<&str>,
        limit: usize,
        visibility: VaultVisibility,
    ) -> Result<Vec<VaultSearchHit>, String> {
        let mut hits = self.store.search_visible_vault_fts(query, source_kind, limit, visibility)
            .map_err(|e| e.to_string())?;
        if visibility == VaultVisibility::Host {
            let roots = self.external.lock().map_err(|_| "CLI roots unavailable")?.clone();
            hits.retain(|hit| hit.source_kind != "external_session" || roots.current(hit));
        } else {
            hits.retain(|hit| matches!(hit.source_kind.as_str(), "thread" | "memory"));
        }
        self.filter_stale_memories(&mut hits)?;
        Ok(hits)
    }

    pub fn stats(&self) -> Result<VaultFtsStats, String> {
        self.visible_stats(VaultVisibility::Host)
    }

    pub fn visible_stats(&self, visibility: VaultVisibility) -> Result<VaultFtsStats, String> {
        self.store.visible_vault_fts_stats(visibility).map_err(|e| e.to_string())
    }

    /// Incrementally indexes a single PrismRover thread (safe to invoke after
    /// turn completion without blocking the event loop).
    pub fn index_thread(&self, thread_id: &str) -> Result<bool, String> {
        self.index_thread_with_force(thread_id, false)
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
        let _pass = self
            .pass
            .try_lock()
            .map_err(|_| "search index is already updating")?;
        let started = Instant::now();
        let budget = Duration::from_millis(pass_deadline_ms.clamp(25, 30_000));
        let mut indexed = 0usize;
        let mut skipped = 0usize;
        let mut complete = true;

        // 1. PrismRover threads
        {
            let threads = self.store.list_threads("", "").map_err(|e| e.to_string())?;
            for th in threads {
                if started.elapsed() >= budget {
                    complete = false;
                    break;
                }
                if self.index_thread_with_force(&th.id, force)? {
                    indexed += 1;
                } else {
                    skipped += 1;
                }
            }
        }

        // 2. Memories. Do not reuse a cached note after an edit to the source.
        if complete {
            let pass = self.index_memories(started + budget, force)?;
            complete = pass.complete;
            indexed += pass.indexed;
            skipped += pass.skipped;
        }

        // 3. Inspect metadata before opening transcripts. Previous versions
        // parsed every file twice even on a warm, time-limited refresh.
        if complete {
            let roots = Arc::new(CliRoots {
                codex: codex_roots
                    .map(<[_]>::to_vec)
                    .unwrap_or_else(codex_sessions_roots),
                claude: claude_roots
                    .map(<[_]>::to_vec)
                    .unwrap_or_else(claude_projects_roots),
            });
            *self.external.lock().map_err(|_| "CLI roots unavailable")? = roots.clone();
            let mut stale: std::collections::HashSet<_> = self
                .store
                .vault_doc_ids("external_session")
                .map_err(|e| e.to_string())?
                .into_iter()
                .collect();
            let deadline = started + budget;
            let mut candidates = Vec::new();
            for (provider, paths) in [("codex", &roots.codex), ("claude_code", &roots.claude)] {
                let Some(files) = sources(provider, paths, Some(deadline)) else {
                    complete = false;
                    break;
                };
                candidates.extend(files);
            }
            candidates.sort_by_key(|s| std::cmp::Reverse(s.modified_ns));
            for source in candidates.into_iter().take(100) {
                if !complete || Instant::now() >= deadline {
                    complete = false;
                    break;
                }
                let mtime_ms = (source.modified_ns / 1_000_000) as i64;
                if !force
                    && self.stat_cache_fresh(&source.generation, mtime_ms, source.size_bytes, true)
                {
                    stale.remove(&source.generation);
                    skipped += 1;
                    continue;
                }
                let Some(parsed) = source.read() else {
                    skipped += 1;
                    continue;
                };
                let mut lines = Vec::new();
                let mut left = MAX_DOC_BODY_BYTES;
                for msg in parsed.messages.iter().rev() {
                    if left < 2 {
                        break;
                    }
                    let mut line = format!("{}: {}", msg.role, msg.text);
                    truncate_utf8(&mut line, left - 1);
                    left -= line.len() + 1;
                    lines.push(line);
                }
                lines.reverse();
                stale.remove(&source.generation);
                self.store
                    .upsert_vault_doc(&VaultDocInput {
                        doc_id: source.generation,
                        source_kind: "external_session".into(),
                        ref_id: parsed.session_id,
                        thread_id: String::new(),
                        title: format!("[{}] {}", source.provider, parsed.title),
                        body: lines.join("\n"),
                        file_path: source.path.to_string_lossy().into_owned(),
                        mtime_ms,
                        size_bytes: source.size_bytes,
                        updated_at: parsed.updated_at,
                    })
                    .map_err(|e| e.to_string())?;
                indexed += 1;
            }
            if complete {
                for id in stale {
                    if Instant::now() >= deadline {
                        complete = false;
                        break;
                    }
                    self.store
                        .delete_vault_doc(&id)
                        .map_err(|e| e.to_string())?;
                }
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
        // A finish notification may race a full pass. Read the header and
        // publish under one guard so a slower, older snapshot cannot win.
        let _guard = self
            .thread_index
            .lock()
            .map_err(|_| "thread index unavailable")?;
        let th = self
            .store
            .get_thread(thread_id)
            .map_err(|e| e.to_string())?;
        let doc_id = format!("thread:{}", th.id);
        if th.lifecycle == "trashed" {
            self.store
                .delete_vault_doc(&doc_id)
                .map_err(|e| e.to_string())?;
            return Ok(false);
        }
        let mtime_ms = parse_ts_ms(&th.updated_at);
        let tail = self
            .store
            .vault_thread_tail(thread_id)
            .map_err(|e| e.to_string())?;
        let size_bytes = thread_revision_fingerprint(&th, tail);
        if !force && self.stat_cache_fresh(&doc_id, mtime_ms, size_bytes, false) {
            return Ok(false);
        }
        let body = self
            .store
            .vault_thread_text(thread_id, MAX_DOC_BODY_BYTES)
            .map_err(|e| e.to_string())?;
        self.store
            .upsert_vault_doc(&VaultDocInput {
                doc_id,
                source_kind: "thread".into(),
                ref_id: th.id.clone(),
                thread_id: th.id,
                title: th.title,
                body,
                file_path: String::new(),
                mtime_ms,
                size_bytes,
                updated_at: th.updated_at,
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

fn thread_revision_fingerprint(th: &rover_protocol::Thread, tail: i64) -> i64 {
    let mut h: u64 = 14695981039346656037;
    let mix = |h: &mut u64, bytes: &[u8]| {
        for &b in bytes {
            *h ^= u64::from(b);
            *h = h.wrapping_mul(1099511628211);
        }
    };
    mix(&mut h, &tail.to_le_bytes());
    mix(&mut h, &th.state_version.to_le_bytes());
    mix(&mut h, &th.turn_count.to_le_bytes());
    mix(&mut h, th.title.as_bytes());
    mix(&mut h, th.updated_at.as_bytes());
    (h & 0x7FFF_FFFF_FFFF_FFFF) as i64
}

fn parse_ts_ms(rfc3339: &str) -> i64 {
    DateTime::parse_from_rfc3339(rfc3339)
        .map(|dt| dt.timestamp_millis())
        .unwrap_or(0)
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
    fn the_active_tail_survives_a_full_page_of_tools_and_an_unchanged_header() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let temp = tempdir().unwrap();
        let root = temp.path().to_string_lossy().into_owned();
        store
            .upsert_repository(Repository {
                id: "project".into(),
                name: "Project".into(),
                path: root.clone(),
                ..Default::default()
            })
            .unwrap();
        store
            .upsert_worktree(Worktree {
                id: "checkout".into(),
                repo_id: "project".into(),
                path: root,
                ..Default::default()
            })
            .unwrap();
        store
            .upsert_thread(Thread {
                id: "long".into(),
                repo_id: "project".into(),
                worktree_id: "checkout".into(),
                title: "Many turns".into(),
                ..Default::default()
            })
            .unwrap();
        let append = |n: i64, kind: &str, body: &str| {
            store
                .append_thread_event(ThreadEvent {
                    id: format!("e{n}"),
                    event_id: n,
                    thread_id: "long".into(),
                    turn: 1,
                    kind: kind.into(),
                    payload: json!({"text":body}),
                    timestamp: "2026-12-22T10:05:00Z".into(),
                })
                .unwrap()
        };
        append(1, "user_message", "openingterm");
        let index = VaultIndexer::new(store.clone());
        assert!(index.index_thread("long").unwrap());
        for n in 2..550 {
            append(n, "tool_result", &"测试输出".repeat(32));
        }
        append(550, "assistant_message", "tailterm");
        assert!(index.index_thread("long").unwrap());
        assert!(!index.index_thread("long").unwrap());
        for keyword in ["openingterm", "tailterm", "测试输出"] {
            assert_eq!(
                index.search(keyword, Some("thread"), 5).unwrap().len(),
                1,
                "{keyword}"
            );
        }
    }

    #[test]
    fn indexes_threads_memories_and_external_sessions_with_stat_cache_skip() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let project = tempdir().unwrap();
        store
            .upsert_repository(Repository {
                id: "repo_1".into(),
                name: "PrismRover".into(),
                path: project.path().to_string_lossy().into_owned(),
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
                path: project.path().to_string_lossy().into_owned(),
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
            .save_global_memory(
                GlobalMemoryEntry {
                    id: "gm_1".into(),
                    title: "Zero TURN Rule".into(),
                    category: "security".into(),
                    content: "Never enable TURN relays; fail closed on direct P2P.".into(),
                    pinned: true,
                    source: "manual".into(),
                    updated_at: "2026-12-22T10:06:00Z".into(),
                },
                None,
            )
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
        assert_eq!(
            indexer
                .search("fingerprint pinning", None, 10)
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            indexer
                .search("TURN relays", Some("memory"), 10)
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            indexer
                .search("UnifiedPushReceiver", Some("external_session"), 10)
                .unwrap()
                .len(),
            1
        );
    }
}
