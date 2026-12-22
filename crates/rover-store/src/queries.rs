use crate::{bool_to_i64, now_utc, Store, StoreError, StoreResult};
use rover_protocol::{
    Checkpoint, FolderLink, HistoryMessage, PairedDevice, PermissionRequest, PtySession,
    ReferenceMessage, Repository, SharedDirectoryLink, SshTargetConfig, StoredEvent, Thread,
    ThreadEvent, ThreadEventNotification, Worktree, EVENT_THREAD_EVENT,
};
use rusqlite::{params, OptionalExtension, Transaction};
use serde::Serialize;
use serde_json::{json, Value};
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForkMessage {
    pub turn: i32,
    pub kind: String,
    pub text: String,
}

impl Store {
    // ========================================================================
    // Event Sourcing (lastEventId Catch-Up)
    // ========================================================================

    pub fn append_event<T: Serialize>(
        &self,
        stream: &str,
        method: &str,
        payload: &T,
    ) -> StoreResult<StoredEvent> {
        self.append_with_thread(stream, method, payload, None)
    }

    pub fn accepted_prompt(&self, tid: &str, request_id: &str) -> StoreResult<Option<Value>> {
        let raw:Option<String>=self.lock_conn().query_row("SELECT payload_json FROM thread_events WHERE thread_id=?1 AND kind='user_message' AND json_extract(payload_json,'$.requestId')=?2 LIMIT 1",params![tid,request_id],|row|row.get(0)).optional()?;
        Ok(raw.map(|s| serde_json::from_str(&s)).transpose()?)
    }

    pub fn append_with_thread<T: Serialize>(
        &self,
        stream: &str,
        method: &str,
        payload: &T,
        thread: Option<Thread>,
    ) -> StoreResult<StoredEvent> {
        let payload_val = serde_json::to_value(payload)?;
        let raw = serde_json::to_string(&payload_val)?;
        let ts = now_utc();

        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        if let Some(th) = thread {
            upsert_thread_exec(&tx, th)?;
        }
        tx.execute(
            "INSERT INTO events (stream, method, payload, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![stream, method, raw, ts],
        )?;
        let id = tx.last_insert_rowid();

        // Keep replay log and thread projection atomically visible together.
        if method == EVENT_THREAD_EVENT {
            if let Ok(notif) = serde_json::from_value::<ThreadEventNotification>(payload_val.clone())
            {
                let ev = notif.event;
                let ev_payload = serde_json::to_string(&ev.payload)?;
                let ev_ts = if ev.timestamp.is_empty() {
                    ts.clone()
                } else {
                    ev.timestamp
                };
                tx.execute(
                    "INSERT INTO thread_events (id, event_id, thread_id, turn, kind, payload_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![ev.id, id, ev.thread_id, ev.turn, ev.kind, ev_payload, ev_ts],
                )?;
            }
        }

        tx.commit()?;
        Ok(StoredEvent {
            event_id: id,
            stream: stream.to_string(),
            method: method.to_string(),
            payload: payload_val,
            created_at: ts,
        })
    }

    pub fn list_events_after(
        &self,
        last_event_id: i64,
        limit: i32,
    ) -> StoreResult<(Vec<StoredEvent>, bool)> {
        let lim = if limit <= 0 || limit > 1000 { 200 } else { limit } as i64;
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT event_id, stream, method, payload, created_at FROM events WHERE event_id > ?1 ORDER BY event_id ASC LIMIT ?2",
        )?;
        let mut rows = stmt.query(params![last_event_id, lim + 1])?;
        let mut events = Vec::new();
        while let Some(row) = rows.next()? {
            let payload_str: String = row.get(3)?;
            let payload: Value = serde_json::from_str(&payload_str).unwrap_or(Value::Null);
            events.push(StoredEvent {
                event_id: row.get(0)?,
                stream: row.get(1)?,
                method: row.get(2)?,
                payload,
                created_at: row.get(4)?,
            });
        }
        let has_more = (events.len() as i64) > lim;
        if has_more {
            events.truncate(lim as usize);
        }
        Ok((events, has_more))
    }

    pub fn latest_event_id(&self) -> StoreResult<i64> {
        let conn = self.lock_conn();
        let id: Option<i64> = conn.query_row("SELECT MAX(event_id) FROM events", [], |r| r.get(0))?;
        Ok(id.unwrap_or(0))
    }

    // ========================================================================
    // Key-Value Metadata
    // ========================================================================

    pub fn set_meta(&self, key: &str, value: &str) -> StoreResult<()> {
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO kv_meta (key, value, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            params![key, value, now_utc()],
        )?;
        Ok(())
    }

    pub fn get_meta(&self, key: &str) -> StoreResult<String> {
        let conn = self.lock_conn();
        conn.query_row(
            "SELECT value FROM kv_meta WHERE key = ?1",
            params![key],
            |r| r.get(0),
        )
        .optional()?
        .ok_or(StoreError::NotFound)
    }

    // ========================================================================
    // Repositories & Worktrees
    // ========================================================================

    pub fn upsert_repository(&self, mut repo: Repository) -> StoreResult<()> {
        if repo.added_at.is_empty() {
            repo.added_at = now_utc();
        }
        if repo.kind.is_empty() {
            repo.kind = "git".to_string();
        }
        if repo.kind == "git" && repo.default_branch.is_empty() {
            repo.default_branch = "main".to_string();
        }
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO repositories (id, name, path, default_branch, remote_url, added_at, kind)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               path = excluded.path,
               default_branch = excluded.default_branch,
               remote_url = excluded.remote_url,
               kind = excluded.kind",
            params![
                repo.id,
                repo.name,
                repo.path,
                repo.default_branch,
                repo.remote_url,
                repo.added_at,
                repo.kind
            ],
        )?;
        Ok(())
    }

    pub fn list_repositories(&self) -> StoreResult<Vec<Repository>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, name, path, default_branch, remote_url, added_at, kind FROM repositories ORDER BY added_at ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(Repository {
                id: r.get(0)?,
                name: r.get(1)?,
                path: r.get(2)?,
                default_branch: r.get(3)?,
                remote_url: r.get(4)?,
                added_at: r.get(5)?,
                kind: r.get(6)?,
                config: None,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn get_repository(&self, id: &str) -> StoreResult<Repository> {
        let conn = self.lock_conn();
        conn.query_row(
            "SELECT id, name, path, default_branch, remote_url, added_at, kind FROM repositories WHERE id = ?1",
            params![id],
            |r| {
                Ok(Repository {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    path: r.get(2)?,
                    default_branch: r.get(3)?,
                    remote_url: r.get(4)?,
                    added_at: r.get(5)?,
                    kind: r.get(6)?,
                    config: None,
                })
            },
        )
        .optional()?
        .ok_or(StoreError::NotFound)
    }

    pub fn delete_repository(&self, id: &str) -> StoreResult<bool> {
        let conn = self.lock_conn();
        let n = conn.execute("DELETE FROM repositories WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }

    pub fn upsert_worktree(&self, mut wt: Worktree) -> StoreResult<()> {
        if wt.created_at.is_empty() {
            wt.created_at = now_utc();
        }
        if wt.target_id.is_empty() {
            wt.target_id = "local".to_string();
        }
        if wt.status.is_empty() {
            wt.status = "ready".to_string();
        }
        let links_json = if wt.shared_links.is_empty() {
            "[]".to_string()
        } else {
            serde_json::to_string(&wt.shared_links)?
        };
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO worktrees (id, repo_id, name, branch, base_branch, path, target_id, is_main, shared_links_json, status, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               branch = excluded.branch,
               base_branch = excluded.base_branch,
               path = excluded.path,
               target_id = excluded.target_id,
               is_main = excluded.is_main,
               shared_links_json = excluded.shared_links_json,
               status = excluded.status",
            params![
                wt.id,
                wt.repo_id,
                wt.name,
                wt.branch,
                wt.base_branch,
                wt.path,
                wt.target_id,
                bool_to_i64(wt.is_main),
                links_json,
                wt.status,
                wt.created_at
            ],
        )?;
        Ok(())
    }

    pub fn list_worktrees(
        &self,
        repo_id: &str,
        terminal_enabled: bool,
    ) -> StoreResult<Vec<Worktree>> {
        let conn = self.lock_conn();
        let mut out = Vec::new();
        let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<Worktree> {
            let is_main_int: i64 = r.get(7)?;
            let links_json: String = r.get(8)?;
            let mut kind: String = r.get::<_, Option<String>>(11)?.unwrap_or_default();
            let is_main = is_main_int != 0;
            if kind == "git" && !is_main {
                kind = "worktree".to_string();
            }
            let shared_links: Vec<SharedDirectoryLink> =
                serde_json::from_str(&links_json).unwrap_or_default();
            let mut wt = Worktree {
                capabilities: Vec::new(),
                kind,
                id: r.get(0)?,
                repo_id: r.get(1)?,
                name: r.get(2)?,
                branch: r.get(3)?,
                base_branch: r.get(4)?,
                path: r.get(5)?,
                target_id: r.get(6)?,
                is_main,
                shared_links,
                status: r.get(9)?,
                ahead: 0,
                behind: 0,
                additions: 0,
                deletions: 0,
                created_at: r.get(10)?,
            };
            let mut caps = vec![
                "files".to_string(),
                "chat".to_string(),
                "context".to_string(),
            ];
            if terminal_enabled {
                caps.push("terminal".to_string());
            }
            if wt.git_enabled() {
                caps.push("git".to_string());
                caps.push("checkpoint".to_string());
                caps.push("worktree".to_string());
            }
            wt.capabilities = caps;
            Ok(wt)
        };

        if repo_id.is_empty() {
            let mut stmt = conn.prepare(
                "SELECT id, repo_id, name, branch, base_branch, path, target_id, is_main, shared_links_json, status, created_at,
                        (SELECT kind FROM repositories WHERE id = worktrees.repo_id)
                 FROM worktrees ORDER BY is_main DESC, created_at ASC",
            )?;
            for row in stmt.query_map([], map_row)? {
                out.push(row?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, repo_id, name, branch, base_branch, path, target_id, is_main, shared_links_json, status, created_at,
                        (SELECT kind FROM repositories WHERE id = worktrees.repo_id)
                 FROM worktrees WHERE repo_id = ?1 ORDER BY is_main DESC, created_at ASC",
            )?;
            for row in stmt.query_map(params![repo_id], map_row)? {
                out.push(row?);
            }
        }
        Ok(out)
    }

    pub fn get_worktree(&self, id: &str, terminal_enabled: bool) -> StoreResult<Worktree> {
        let all = self.list_worktrees("", terminal_enabled)?;
        all.into_iter()
            .find(|w| w.id == id)
            .ok_or(StoreError::NotFound)
    }

    pub fn count_worktrees(&self) -> StoreResult<i32> {
        let conn = self.lock_conn();
        let count: i64 = conn.query_row("SELECT COUNT(1) FROM worktrees", [], |r| r.get(0))?;
        Ok(count as i32)
    }

    pub fn delete_worktree(&self, id: &str) -> StoreResult<bool> {
        let conn = self.lock_conn();
        let n = conn.execute("DELETE FROM worktrees WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }

    // ========================================================================
    // SSH Targets
    // ========================================================================

    pub fn upsert_ssh_target(&self, mut t: SshTargetConfig) -> StoreResult<()> {
        if t.port <= 0 {
            t.port = 22;
        }
        if t.source.is_empty() {
            t.source = "manual".to_string();
        }
        if t.remote_bin_path.is_empty() {
            t.remote_bin_path = "~/.prover/bin/proverd".to_string();
        }
        if t.updated_at.is_empty() {
            t.updated_at = now_utc();
        }
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO ssh_targets (id, name, host, hostname, user_name, port, identity_file, proxy_jump, control_master, auto_bootstrap, remote_bin_path, source, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               host = excluded.host,
               hostname = excluded.hostname,
               user_name = excluded.user_name,
               port = excluded.port,
               identity_file = excluded.identity_file,
               proxy_jump = excluded.proxy_jump,
               control_master = excluded.control_master,
               auto_bootstrap = excluded.auto_bootstrap,
               remote_bin_path = excluded.remote_bin_path,
               source = excluded.source,
               updated_at = excluded.updated_at",
            params![
                t.id,
                t.name,
                t.host,
                t.hostname,
                t.user,
                t.port,
                t.identity_file,
                t.proxy_jump,
                bool_to_i64(t.control_master),
                bool_to_i64(t.auto_bootstrap),
                t.remote_bin_path,
                t.source,
                t.updated_at
            ],
        )?;
        Ok(())
    }

    pub fn list_ssh_targets(&self) -> StoreResult<Vec<SshTargetConfig>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, name, host, hostname, user_name, port, identity_file, proxy_jump, control_master, auto_bootstrap, remote_bin_path, source, updated_at
             FROM ssh_targets ORDER BY name ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let cm: i64 = r.get(8)?;
            let ab: i64 = r.get(9)?;
            Ok(SshTargetConfig {
                id: r.get(0)?,
                name: r.get(1)?,
                host: r.get(2)?,
                hostname: r.get(3)?,
                user: r.get(4)?,
                port: r.get(5)?,
                identity_file: r.get(6)?,
                proxy_jump: r.get(7)?,
                control_master: cm != 0,
                auto_bootstrap: ab != 0,
                remote_bin_path: r.get(10)?,
                source: r.get(11)?,
                status: "offline".to_string(),
                updated_at: r.get(12)?,
                ..Default::default()
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn delete_ssh_target(&self, id: &str) -> StoreResult<bool> {
        let conn = self.lock_conn();
        let n = conn.execute("DELETE FROM ssh_targets WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }

    // ========================================================================
    // PTY Sessions
    // ========================================================================

    pub fn save_pty_session(&self, sess: &PtySession) -> StoreResult<()> {
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO pty_sessions (id, worktree_id, target_id, title, shell, cwd, cols, rows, pid, status, exit_code, created_at, exited_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(id) DO UPDATE SET
               title = excluded.title,
               cols = excluded.cols,
               rows = excluded.rows,
               pid = excluded.pid,
               status = excluded.status,
               exit_code = excluded.exit_code,
               exited_at = excluded.exited_at",
            params![
                sess.id,
                sess.worktree_id,
                sess.target_id,
                sess.title,
                sess.shell,
                sess.cwd,
                sess.cols,
                sess.rows,
                sess.pid,
                sess.status,
                sess.exit_code,
                sess.created_at,
                sess.exited_at
            ],
        )?;
        Ok(())
    }

    pub fn mark_orphan_ptys_exited(&self) -> StoreResult<()> {
        let conn = self.lock_conn();
        let now = now_utc();
        conn.execute(
            "UPDATE pty_sessions SET status = 'exited', exited_at = ?1 WHERE status = 'running'",
            params![&now],
        )?;
        // Recover threads that were mid-turn or bound to a dead PTY before restart so
        // prompts never route to an orphaned queue and raw_cli never attaches dead PTYs.
        conn.execute(
            "UPDATE threads SET status = 'idle', updated_at = ?1 WHERE status IN ('working', 'blocked')",
            params![&now],
        )?;
        conn.execute(
            "UPDATE threads SET pty_session_id = '', view_mode = 'chat', updated_at = ?1 WHERE pty_session_id != '' OR view_mode = 'raw_cli'",
            params![&now],
        )?;
        Ok(())
    }

    // ========================================================================
    // Threads, Thread Events, Permissions & Checkpoints
    // ========================================================================

    pub fn upsert_thread(&self, th: Thread) -> StoreResult<()> {
        let conn = self.lock_conn();
        upsert_thread_exec(&conn, th)
    }

    pub fn get_thread(&self, id: &str) -> StoreResult<Thread> {
        let conn = self.lock_conn();
        conn.query_row(
            "SELECT id, worktree_id, repo_id, target_id, parent_thread_id, title, provider, role_id, profile_id, instance_id, side_chat_parent_id, adopted_source, model, reasoning_effort, status, view_mode, policy, pty_session_id, codex_thread_id, claude_session_id, turn_count, additions, deletions, input_tokens, cached_input_tokens, output_tokens, estimated_cost_usd, created_at, updated_at
             FROM threads WHERE id = ?1",
            params![id],
            scan_thread,
        )
        .optional()?
        .ok_or(StoreError::NotFound)
    }

    pub fn list_threads(&self, worktree_id: &str, repo_id: &str) -> StoreResult<Vec<Thread>> {
        let conn = self.lock_conn();
        let mut query = String::from(
            "SELECT id, worktree_id, repo_id, target_id, parent_thread_id, title, provider, role_id, profile_id, instance_id, side_chat_parent_id, adopted_source, model, reasoning_effort, status, view_mode, policy, pty_session_id, codex_thread_id, claude_session_id, turn_count, additions, deletions, input_tokens, cached_input_tokens, output_tokens, estimated_cost_usd, created_at, updated_at FROM threads",
        );
        let mut clauses = Vec::new();
        let mut bind_vals: Vec<String> = Vec::new();
        if !worktree_id.is_empty() {
            clauses.push(format!("worktree_id = ?{}", bind_vals.len() + 1));
            bind_vals.push(worktree_id.to_string());
        }
        if !repo_id.is_empty() {
            clauses.push(format!("repo_id = ?{}", bind_vals.len() + 1));
            bind_vals.push(repo_id.to_string());
        }
        if !clauses.is_empty() {
            query.push_str(" WHERE ");
            query.push_str(&clauses.join(" AND "));
        }
        query.push_str(" ORDER BY updated_at DESC");

        let mut stmt = conn.prepare(&query)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(bind_vals.iter()), scan_thread)?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn count_threads_by_status(&self) -> StoreResult<(i32, i32)> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare("SELECT status, COUNT(1) FROM threads GROUP BY status")?;
        let mut rows = stmt.query([])?;
        let mut active = 0i32;
        let mut blocked = 0i32;
        while let Some(row) = rows.next()? {
            let status: String = row.get(0)?;
            let cnt: i64 = row.get(1)?;
            match status.as_str() {
                "working" => active += cnt as i32,
                "blocked" => blocked += cnt as i32,
                _ => {}
            }
        }
        Ok((active, blocked))
    }

    pub fn append_thread_event(&self, mut ev: ThreadEvent) -> StoreResult<()> {
        if ev.timestamp.is_empty() {
            ev.timestamp = now_utc();
        }
        let payload_str = if ev.payload.is_null() {
            "{}".to_string()
        } else {
            serde_json::to_string(&ev.payload)?
        };
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO thread_events (id, event_id, thread_id, turn, kind, payload_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                ev.id,
                ev.event_id,
                ev.thread_id,
                ev.turn,
                ev.kind,
                payload_str,
                ev.timestamp
            ],
        )?;
        Ok(())
    }

    pub fn list_thread_events(
        &self,
        thread_id: &str,
        after_event_id: i64,
        limit: i32,
    ) -> StoreResult<Vec<ThreadEvent>> {
        let lim = if limit <= 0 || limit > 1000 { 200 } else { limit } as i64;
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, event_id, thread_id, turn, kind, payload_json, created_at
             FROM thread_events
             WHERE thread_id = ?1 AND event_id > ?2
             ORDER BY event_id ASC, rowid ASC
             LIMIT ?3",
        )?;
        let mut rows = stmt.query(params![thread_id, after_event_id, lim])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            let payload_str: String = row.get(5)?;
            let payload: Value = serde_json::from_str(&payload_str).unwrap_or_else(|_| json!({}));
            out.push(ThreadEvent {
                id: row.get(0)?,
                event_id: row.get(1)?,
                thread_id: row.get(2)?,
                turn: row.get(3)?,
                kind: row.get(4)?,
                payload,
                timestamp: row.get(6)?,
            });
        }
        Ok(out)
    }

    pub fn recent_conversation(&self, thread_id: &str) -> StoreResult<Vec<ThreadEvent>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT turn, kind, payload_json FROM (
                SELECT turn, kind, payload_json, event_id, rowid AS seq FROM thread_events
                WHERE thread_id = ?1 AND kind IN ('user_message', 'assistant_message', 'handoff', 'context_compacted')
                ORDER BY event_id DESC, rowid DESC LIMIT 12
             ) ORDER BY event_id, seq",
        )?;
        let mut rows = stmt.query(params![thread_id])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            let payload_str: String = row.get(2)?;
            let payload: Value = serde_json::from_str(&payload_str).unwrap_or_else(|_| json!({}));
            out.push(ThreadEvent {
                id: String::new(),
                event_id: 0,
                thread_id: thread_id.to_string(),
                turn: row.get(0)?,
                kind: row.get(1)?,
                timestamp: String::new(),
                payload,
            });
        }
        Ok(out)
    }

    pub fn upsert_permission(&self, mut p: PermissionRequest) -> StoreResult<()> {
        if p.created_at.is_empty() {
            p.created_at = now_utc();
        }
        if p.status.is_empty() {
            p.status = "pending".to_string();
        }
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO permissions (id, thread_id, worktree_id, node_id, action_kind, title, description, command, file_path, diff_preview, tool_name, source, status, decision, reason, created_at, resolved_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
             ON CONFLICT(id) DO UPDATE SET
               status = excluded.status,
               decision = excluded.decision,
               reason = excluded.reason,
               resolved_at = excluded.resolved_at",
            params![
                p.id,
                p.thread_id,
                p.worktree_id,
                p.node_id,
                p.action_kind,
                p.title,
                p.description,
                p.command,
                p.file_path,
                p.diff_preview,
                p.tool_name,
                p.source,
                p.status,
                p.decision,
                p.reason,
                p.created_at,
                p.resolved_at
            ],
        )?;
        Ok(())
    }

    pub fn list_permissions(
        &self,
        thread_id: &str,
        status: &str,
    ) -> StoreResult<Vec<PermissionRequest>> {
        let conn = self.lock_conn();
        let mut query = String::from(
            "SELECT id, thread_id, worktree_id, node_id, action_kind, title, description, command, file_path, diff_preview, tool_name, source, status, decision, reason, created_at, resolved_at FROM permissions",
        );
        let mut clauses = Vec::new();
        let mut bind_vals: Vec<String> = Vec::new();
        if !thread_id.is_empty() {
            clauses.push(format!("thread_id = ?{}", bind_vals.len() + 1));
            bind_vals.push(thread_id.to_string());
        }
        if !status.is_empty() && status != "all" {
            clauses.push(format!("status = ?{}", bind_vals.len() + 1));
            bind_vals.push(status.to_string());
        }
        if !clauses.is_empty() {
            query.push_str(" WHERE ");
            query.push_str(&clauses.join(" AND "));
        }
        query.push_str(" ORDER BY created_at ASC");

        let mut stmt = conn.prepare(&query)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(bind_vals.iter()), |r| {
            Ok(PermissionRequest {
                single: false,
                id: r.get(0)?,
                thread_id: r.get(1)?,
                worktree_id: r.get(2)?,
                node_id: r.get(3)?,
                action_kind: r.get(4)?,
                title: r.get(5)?,
                description: r.get(6)?,
                command: r.get(7)?,
                file_path: r.get(8)?,
                diff_preview: r.get(9)?,
                tool_name: r.get(10)?,
                source: r.get(11)?,
                status: r.get(12)?,
                decision: r.get(13)?,
                reason: r.get(14)?,
                risk_level: String::new(),
                created_at: r.get(15)?,
                resolved_at: r.get(16)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn count_pending_permissions(&self) -> StoreResult<i32> {
        let conn = self.lock_conn();
        let count: i64 = conn.query_row(
            "SELECT COUNT(1) FROM permissions WHERE status = 'pending'",
            [],
            |r| r.get(0),
        )?;
        Ok(count as i32)
    }

    pub fn save_checkpoint(&self, mut cp: Checkpoint) -> StoreResult<()> {
        if cp.created_at.is_empty() {
            cp.created_at = now_utc();
        }
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO checkpoints (id, thread_id, worktree_id, turn, ref, commit_sha, summary, files_changed, additions, deletions, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(id) DO UPDATE SET
               commit_sha = excluded.commit_sha,
               summary = excluded.summary,
               files_changed = excluded.files_changed,
               additions = excluded.additions,
               deletions = excluded.deletions",
            params![
                cp.id,
                cp.thread_id,
                cp.worktree_id,
                cp.turn,
                cp.git_ref,
                cp.commit_sha,
                cp.summary,
                cp.files_changed,
                cp.additions,
                cp.deletions,
                cp.created_at
            ],
        )?;
        Ok(())
    }

    pub fn list_checkpoints(&self, thread_id: &str) -> StoreResult<Vec<Checkpoint>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, thread_id, worktree_id, turn, ref, commit_sha, summary, files_changed, additions, deletions, created_at
             FROM checkpoints WHERE thread_id = ?1 ORDER BY turn ASC",
        )?;
        let rows = stmt.query_map(params![thread_id], |r| {
            Ok(Checkpoint {
                id: r.get(0)?,
                thread_id: r.get(1)?,
                worktree_id: r.get(2)?,
                turn: r.get(3)?,
                git_ref: r.get(4)?,
                commit_sha: r.get(5)?,
                summary: r.get(6)?,
                files_changed: r.get(7)?,
                additions: r.get(8)?,
                deletions: r.get(9)?,
                created_at: r.get(10)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    // ========================================================================
    // Paired Devices & Remote Listener Port
    // ========================================================================

    pub fn devices(&self) -> StoreResult<Vec<PairedDevice>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, name, digest, fingerprint, access FROM paired_devices ORDER BY id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(PairedDevice {
                id: r.get(0)?,
                name: r.get(1)?,
                digest: r.get(2)?,
                fingerprint: r.get(3)?,
                access: r.get(4)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn save_device(&self, d: &PairedDevice) -> StoreResult<()> {
        let conn = self.lock_conn();
        if d.access == "revoke" {
            conn.execute("DELETE FROM paired_devices WHERE id = ?1", params![d.id])?;
            return Ok(());
        }
        conn.execute(
            "INSERT INTO paired_devices (id, name, digest, fingerprint, access) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(id) DO UPDATE SET access = excluded.access",
            params![d.id, d.name, d.digest, d.fingerprint, d.access],
        )?;
        Ok(())
    }

    pub fn remote_port(&self) -> StoreResult<i32> {
        let conn = self.lock_conn();
        let port: Option<i32> = conn
            .query_row("SELECT port FROM remote_listener LIMIT 1", [], |r| r.get(0))
            .optional()?;
        Ok(port.unwrap_or(0))
    }

    pub fn remember_remote_port(&self, port: i32) -> StoreResult<()> {
        let conn = self.lock_conn();
        conn.execute(
            "INSERT OR IGNORE INTO remote_listener (port) VALUES (?1)",
            params![port],
        )?;
        Ok(())
    }

    // ========================================================================
    // SaveDesk & Reference Messages
    // ========================================================================

    pub fn save_desk(&self, key: &str, value: &str, purge_thread_id: &str) -> StoreResult<()> {
        if purge_thread_id.is_empty() {
            return self.set_meta(key, value);
        }
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        for q in [
            "DELETE FROM events WHERE stream = 'thread:' || ?1",
            "DELETE FROM permissions WHERE thread_id = ?1",
            "DELETE FROM checkpoints WHERE thread_id = ?1",
            "DELETE FROM thread_events WHERE thread_id = ?1",
            "DELETE FROM threads WHERE id = ?1",
            "DELETE FROM kv_meta WHERE key = 'restored.' || ?1",
        ] {
            tx.execute(q, params![purge_thread_id])?;
        }
        tx.execute(
            "INSERT INTO kv_meta (key, value, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            params![key, value, now_utc()],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn reference_messages(
        &self,
        thread_id: &str,
        before_event_id: i64,
        single_event_id: &str,
    ) -> StoreResult<Vec<ReferenceMessage>> {
        if !single_event_id.is_empty() {
            return self.selected_reference_messages(thread_id, &[single_event_id.to_string()]);
        }
        self.query_reference_messages(thread_id, before_event_id, None)
    }

    pub fn selected_reference_messages(
        &self,
        thread_id: &str,
        ids: &[String],
    ) -> StoreResult<Vec<ReferenceMessage>> {
        if ids.is_empty() || ids.len() > 30 {
            return Err(StoreError::Invalid(
                "invalid conversation selection".to_string(),
            ));
        }
        let encoded = serde_json::to_string(ids)?;
        self.query_reference_messages(thread_id, 0, Some(&encoded))
    }

    fn query_reference_messages(
        &self,
        thread_id: &str,
        before_event_id: i64,
        ids_json: Option<&str>,
    ) -> StoreResult<Vec<ReferenceMessage>> {
        let conn = self.lock_conn();
        let mut q = String::from(
            "SELECT id, event_id, turn, kind, json_extract(payload_json, '$.text') FROM thread_events
             WHERE thread_id = ?1 AND kind IN ('user_message', 'assistant_message')
             AND json_type(payload_json, '$.text') = 'text'
             AND length(trim(json_extract(payload_json, '$.text'))) > 0",
        );
        let mut args: Vec<rusqlite::types::Value> = vec![thread_id.to_string().into()];
        if before_event_id != 0 {
            q.push_str(&format!(" AND event_id < ?{}", args.len() + 1));
            args.push(before_event_id.into());
        }
        if let Some(ids) = ids_json {
            q.push_str(&format!(
                " AND id IN (SELECT value FROM json_each(?{}))",
                args.len() + 1
            ));
            args.push(ids.to_string().into());
        }
        q.push_str(" ORDER BY event_id DESC LIMIT 30");

        let mut stmt = conn.prepare(&q)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(args), |r| {
            Ok(ReferenceMessage {
                id: r.get(0)?,
                event_id: r.get(1)?,
                turn: r.get(2)?,
                kind: r.get(3)?,
                text: r.get(4)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    // ========================================================================
    // Folder Links (v8)
    // ========================================================================

    pub fn change_folder(&self, link: &FolderLink, remove: bool) -> StoreResult<()> {
        let conn = self.lock_conn();
        if remove {
            conn.execute(
                "DELETE FROM folder_links WHERE repo_id = ?1 AND ifnull(thread_id, '') = ?2 AND target_id = ?3",
                params![link.repo_id, link.thread_id, link.target_id],
            )?;
            return Ok(());
        }
        let n = conn.execute(
            "INSERT OR IGNORE INTO folder_links(repo_id, thread_id, target_id)
             SELECT ?1, nullif(?2, ''), id FROM worktrees WHERE id = ?3 AND repo_id <> ?4
             AND (?5 = '' OR EXISTS(SELECT 1 FROM threads WHERE id = ?6 AND repo_id = ?7))
             AND NOT EXISTS(SELECT 1 FROM folder_links WHERE repo_id = ?8 AND target_id = ?9 AND thread_id IS NULL)",
            params![
                link.repo_id,
                link.thread_id,
                link.target_id,
                link.repo_id,
                link.thread_id,
                link.thread_id,
                link.repo_id,
                link.repo_id,
                link.target_id
            ],
        )?;
        if n == 0 {
            return Err(StoreError::Invalid(
                "invalid or duplicate folder link".to_string(),
            ));
        }
        Ok(())
    }

    pub fn folder_links(&self, repo_id: &str) -> StoreResult<Vec<FolderLink>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT repo_id, ifnull(thread_id, ''), target_id FROM folder_links WHERE ?1 = '' OR repo_id = ?2 ORDER BY rowid",
        )?;
        let rows = stmt.query_map(params![repo_id, repo_id], |r| {
            Ok(FolderLink {
                repo_id: r.get(0)?,
                thread_id: r.get(1)?,
                target_id: r.get(2)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn thread_folders(&self, thread_id: &str) -> StoreResult<Vec<String>> {
        let paths: Vec<String> = {
            let conn = self.lock_conn();
            let mut stmt = conn.prepare(
                "SELECT w.path FROM threads t
                 JOIN folder_links l ON l.repo_id = t.repo_id
                 JOIN worktrees w ON w.id = l.target_id
                 WHERE t.id = ?1 AND (l.thread_id IS NULL OR l.thread_id = t.id)
                 GROUP BY w.path ORDER BY min(l.rowid)",
            )?;
            let rows = stmt.query_map(params![thread_id], |r| r.get::<_, String>(0))?;
            let mut list = Vec::new();
            for item in rows {
                list.push(item?);
            }
            list
        };
        let mut valid = Vec::new();
        for p in paths {
            let path = Path::new(&p);
            if path.is_absolute() {
                if let Ok(real) = std::fs::canonicalize(path) {
                    if real == path && real.is_dir() {
                        valid.push(real.to_string_lossy().into_owned());
                    }
                }
            }
        }
        Ok(valid)
    }

    // ========================================================================
    // Fork & Import Conversations
    // ========================================================================

    pub fn fork_conversation(
        &self,
        child: &mut Thread,
        parent_thread_id: &str,
        message_event_id: &str,
    ) -> StoreResult<()> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let (end_rowid, turn_count): (i64, i32) = tx
            .query_row(
                "SELECT e.rowid, e.turn FROM thread_events e JOIN threads t ON t.id = e.thread_id
                 WHERE e.thread_id = ?1 AND e.id = ?2 AND t.worktree_id = ?3 AND e.kind = 'assistant_message'
                 AND e.turn > 0 AND length(trim(json_extract(e.payload_json, '$.text'))) > 0",
                params![parent_thread_id, message_event_id, child.worktree_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .ok_or(StoreError::NotFound)?;

        child.turn_count = turn_count;
        child.parent_thread_id = parent_thread_id.to_string();
        child.title = format!("↳ {} · {}", child.turn_count, child.title);
        upsert_thread_tx(&tx, child.clone())?;

        tx.execute(
            "INSERT INTO thread_events(id, event_id, thread_id, turn, kind, payload_json, created_at)
             SELECT 'evt_' || lower(hex(randomblob(12))), event_id, ?1, turn, kind,
               CASE WHEN id = ?2 THEN json_set(payload_json, '$.forkedFrom', ?3) ELSE payload_json END,
               created_at
             FROM thread_events
             WHERE thread_id = ?4 AND rowid <= ?5 AND turn <= ?6 AND kind IN ('user_message', 'assistant_message')
             ORDER BY event_id, rowid",
            params![
                child.id,
                message_event_id,
                parent_thread_id,
                parent_thread_id,
                end_rowid,
                child.turn_count
            ],
        )?;

        tx.execute(
            "INSERT OR IGNORE INTO dag_edges(id, parent_thread_id, parent_turn, child_thread_id, checkpoint_id, label, created_at)
             VALUES ('dag_' || lower(hex(randomblob(8))), ?1, ?2, ?3, '', ?4, ?5)",
            params![
                parent_thread_id,
                child.turn_count,
                child.id,
                child.title,
                now_utc()
            ],
        )?;

        tx.commit()?;
        Ok(())
    }

    pub fn fork_messages(&self, thread_id: &str) -> StoreResult<Vec<ForkMessage>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT turn, kind, substr(json_extract(payload_json, '$.text'), 1, 32000)
             FROM thread_events
             WHERE thread_id = ?1 AND kind IN ('user_message', 'assistant_message')
             ORDER BY event_id DESC, rowid DESC LIMIT 128",
        )?;
        let rows = stmt.query_map(params![thread_id], |r| {
            Ok(ForkMessage {
                turn: r.get(0)?,
                kind: r.get(1)?,
                text: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn import_conversation(
        &self,
        child: &mut Thread,
        items: &[HistoryMessage],
    ) -> StoreResult<()> {
        if items.is_empty()
            || items.len() > 256
            || items[0].role != "user"
            || items[items.len() - 1].role != "assistant"
        {
            return Err(StoreError::Invalid(
                "expected a completed conversation of up to 256 messages".to_string(),
            ));
        }
        let mut total_size = 0usize;
        let mut turns = 0i32;
        for m in items {
            total_size += m.text.len();
            if total_size > 512 * 1024
                || m.text.trim().is_empty()
                || (m.role != "user" && m.role != "assistant")
            {
                return Err(StoreError::Invalid(
                    "invalid conversation text or more than 512 KiB".to_string(),
                ));
            }
            if m.role == "user" {
                turns += 1;
            }
        }
        if child.created_at.is_empty() {
            child.created_at = now_utc();
        }
        child.turn_count = turns;

        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        upsert_thread_tx(&tx, child.clone())?;

        let mut turn = 0i32;
        for (i, m) in items.iter().enumerate() {
            if m.role == "user" {
                turn += 1;
            }
            let mut payload = json!({
                "text": m.text,
                "imported": true,
            });
            if i == items.len() - 1 {
                payload["forkedFrom"] = json!("import");
            }
            let ev = ThreadEvent {
                id: format!("import_{}_{}", child.id, i),
                event_id: 0,
                thread_id: child.id.clone(),
                turn,
                kind: format!("{}_message", m.role),
                timestamp: child.created_at.clone(),
                payload: payload.clone(),
            };
            let notif_raw = serde_json::to_string(&ThreadEventNotification { event: ev.clone() })?;
            let payload_raw = serde_json::to_string(&payload)?;
            tx.execute(
                "INSERT INTO events(stream, method, payload, created_at) VALUES(?1, ?2, ?3, ?4)",
                params![
                    format!("thread:{}", child.id),
                    EVENT_THREAD_EVENT,
                    notif_raw,
                    child.created_at
                ],
            )?;
            let ev_id = tx.last_insert_rowid();
            tx.execute(
                "INSERT INTO thread_events(id, event_id, thread_id, turn, kind, payload_json, created_at) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    ev.id,
                    ev_id,
                    child.id,
                    turn,
                    ev.kind,
                    payload_raw,
                    child.created_at
                ],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
}

fn upsert_thread_exec(conn: &rusqlite::Connection, mut th: Thread) -> StoreResult<()> {
    let now = now_utc();
    if th.created_at.is_empty() {
        th.created_at = now.clone();
    }
    if th.updated_at.is_empty() {
        th.updated_at = now;
    }
    conn.execute(
        "INSERT INTO threads (id, worktree_id, repo_id, target_id, parent_thread_id, title, provider, role_id, profile_id, instance_id, side_chat_parent_id, adopted_source, model, reasoning_effort, status, view_mode, policy, pty_session_id, codex_thread_id, claude_session_id, turn_count, additions, deletions, input_tokens, cached_input_tokens, output_tokens, estimated_cost_usd, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29)
         ON CONFLICT(id) DO UPDATE SET
           parent_thread_id = excluded.parent_thread_id,
           title = excluded.title,
           provider = excluded.provider,
           role_id = excluded.role_id,
           profile_id = excluded.profile_id,
           instance_id = excluded.instance_id,
           side_chat_parent_id = excluded.side_chat_parent_id,
           adopted_source = excluded.adopted_source,
           model = excluded.model,
           reasoning_effort = excluded.reasoning_effort,
           status = excluded.status,
           view_mode = excluded.view_mode,
           policy = excluded.policy,
           pty_session_id = excluded.pty_session_id,
           codex_thread_id = excluded.codex_thread_id,
           claude_session_id = excluded.claude_session_id,
           turn_count = excluded.turn_count,
           additions = excluded.additions,
           deletions = excluded.deletions,
           input_tokens = excluded.input_tokens,
           cached_input_tokens = excluded.cached_input_tokens,
           output_tokens = excluded.output_tokens,
           estimated_cost_usd = excluded.estimated_cost_usd,
           updated_at = excluded.updated_at",
        params![
            th.id,
            th.worktree_id,
            th.repo_id,
            th.target_id,
            th.parent_thread_id,
            th.title,
            th.provider,
            th.role_id,
            th.profile_id,
            th.instance_id,
            th.side_chat_parent_id,
            th.adopted_source,
            th.model,
            th.reasoning_effort,
            th.status,
            th.view_mode,
            th.policy,
            th.pty_session_id,
            th.codex_thread_id,
            th.claude_session_id,
            th.turn_count,
            th.additions,
            th.deletions,
            th.input_tokens,
            th.cached_input_tokens,
            th.output_tokens,
            th.estimated_cost_usd,
            th.created_at,
            th.updated_at
        ],
    )?;
    Ok(())
}

fn upsert_thread_tx(tx: &Transaction<'_>, th: Thread) -> StoreResult<()> {
    upsert_thread_exec(tx, th)
}

fn scan_thread(r: &rusqlite::Row<'_>) -> rusqlite::Result<Thread> {
    Ok(Thread {
        id: r.get(0)?,
        worktree_id: r.get(1)?,
        repo_id: r.get(2)?,
        target_id: r.get(3)?,
        parent_thread_id: r.get(4)?,
        title: r.get(5)?,
        provider: r.get(6)?,
        role_id: r.get(7)?,
        profile_id: r.get(8)?,
        instance_id: r.get(9)?,
        side_chat_parent_id: r.get(10)?,
        adopted_source: r.get(11)?,
        model: r.get(12)?,
        reasoning_effort: r.get(13)?,
        status: r.get(14)?,
        view_mode: r.get(15)?,
        policy: r.get(16)?,
        pty_session_id: r.get(17)?,
        codex_thread_id: r.get(18)?,
        claude_session_id: r.get(19)?,
        turn_count: r.get(20)?,
        additions: r.get(21)?,
        deletions: r.get(22)?,
        input_tokens: r.get(23)?,
        cached_input_tokens: r.get(24)?,
        output_tokens: r.get(25)?,
        estimated_cost_usd: r.get(26)?,
        created_at: r.get(27)?,
        updated_at: r.get(28)?,
    })
}
