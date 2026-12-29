//! SQLite persistence for Cross-Framework Swarm Collaboration (P3):
//! - `swarms`: session metadata, goal, status, turn/token budget caps
//! - `swarm_members`: heterogeneous agent roster (Codex/Claude/ACP/API), isolated worktrees, wakeup cursor
//! - `swarm_board`: monotonic shared message board (`@mentions`, kinds, attachments)
//! - `swarm_tasks`: shared task ledger with owner, status, and dependency DAG

pub(crate) mod runtime;
use crate::{now_utc, Store, StoreError, StoreResult};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SwarmSessionRecord {
    pub id: String,
    pub repo_id: String,
    pub base_worktree_id: String,
    pub target_branch: String,
    pub title: String,
    pub goal: String,
    pub coordinator_member_id: String,
    pub status: String, // "active" | "paused" | "completed" | "aborted"
    pub max_turns: i64,
    pub max_tokens: i64,
    pub used_turns: i64,
    pub used_tokens: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SwarmMemberRecord {
    pub id: String,
    pub swarm_id: String,
    pub name: String,
    pub role: String,
    pub provider: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub model: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub profile_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub instance_id: String,
    pub thread_id: String,
    pub worktree_id: String,
    pub workspace_mode: String, // "inherit" | "worktree"
    pub policy: String,
    pub state: String, // "waiting" | "working" | "blocked" | "done" | "killed"
    pub last_seen_seq: i64,
    pub turn_count: i64,
    pub token_count: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub merge_status: String, // "" | "ready" | "merged" | "conflict"
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SwarmBoardPostRecord {
    pub seq: i64,
    pub swarm_id: String,
    pub from_member: String,
    pub mentions: Vec<String>,
    pub kind: String, // "brief" | "post" | "task" | "review" | "merge_request" | "system"
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SwarmTaskRecord {
    pub id: String,
    pub swarm_id: String,
    pub title: String,
    pub description: String,
    pub status: String, // "pending" | "claimed" | "in_progress" | "review" | "done" | "blocked"
    pub owner_member: String,
    pub depends_on: Vec<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub result_summary: String,
    pub created_at: String,
    pub updated_at: String,
}

fn read_task(row: &rusqlite::Row<'_>) -> rusqlite::Result<SwarmTaskRecord> {
    let deps_raw: String = row.get(6)?;
    Ok(SwarmTaskRecord {
        id: row.get(0)?,
        swarm_id: row.get(1)?,
        title: row.get(2)?,
        description: row.get(3)?,
        status: row.get(4)?,
        owner_member: row.get(5)?,
        depends_on: serde_json::from_str(&deps_raw).unwrap_or_default(),
        result_summary: row.get(7)?,
        created_at: row.get(8)?,
        updated_at: row.get(9)?,
    })
}

impl Store {
    /// A role label alone is not a capability. Both the member row and the
    /// session must still match when a tool executes, even after discovery.
    pub fn active_swarm_identity(&self, thread_id: &str) -> StoreResult<Option<(String, String)>> {
        Self::active_member(&self.lock_conn(), thread_id)
    }

    fn active_member(
        conn: &rusqlite::Connection,
        thread_id: &str,
    ) -> StoreResult<Option<(String, String)>> {
        Ok(conn
            .query_row(
                "SELECT m.swarm_id, m.name FROM swarm_members m
             JOIN swarms s ON s.id=m.swarm_id
             JOIN threads t ON t.id=m.thread_id AND t.worktree_id=m.worktree_id
             WHERE t.id=?1 AND t.role_id=('swarm:' || m.swarm_id || ':' || m.name)
               AND s.status='active' AND m.state NOT IN ('killed','done') LIMIT 1",
                params![thread_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?)
    }

    /// A member must never be able to start on a partially built roster.
    /// Publish the budget, all participants and the initial board together.
    pub fn insert_swarm_group(
        &self,
        group: SwarmSessionRecord,
        members: Vec<SwarmMemberRecord>,
        posts: Vec<SwarmBoardPostRecord>,
    ) -> StoreResult<()> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let id = group.id.clone();
        if tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM swarms WHERE id=?)",
            [&id],
            |row| row.get::<_, bool>(0),
        )? || members.iter().any(|m| m.swarm_id != id)
            || posts.iter().any(|p| p.swarm_id != id)
        {
            return Err(StoreError::Invalid("Swarm identity changed".into()));
        }
        Self::write_swarm_session(&tx, group)?;
        for m in members {
            if tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM swarm_members WHERE id=?)",
                [&m.id],
                |row| row.get::<_, bool>(0),
            )? {
                return Err(StoreError::Invalid("Duplicate member".into()));
            }
            Self::write_swarm_member(&tx, m)?;
        }
        for p in posts {
            Self::write_swarm_post(&tx, p)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn upsert_swarm(&self, s: SwarmSessionRecord) -> StoreResult<SwarmSessionRecord> {
        Self::write_swarm_session(&self.lock_conn(), s)
    }

    fn write_swarm_session(
        conn: &rusqlite::Connection,
        mut s: SwarmSessionRecord,
    ) -> StoreResult<SwarmSessionRecord> {
        let now = now_utc();
        if s.created_at.is_empty() {
            s.created_at = now.clone();
        }
        s.updated_at = now;
        if s.status.is_empty() {
            s.status = "active".to_string();
        }
        conn.execute(
            "INSERT INTO swarms (
                id, repo_id, base_worktree_id, target_branch, title, goal,
                coordinator_member_id, status, max_turns, max_tokens,
                used_turns, used_tokens, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
             ON CONFLICT(id) DO UPDATE SET
                repo_id = excluded.repo_id,
                base_worktree_id = excluded.base_worktree_id,
                target_branch = excluded.target_branch,
                title = excluded.title,
                goal = excluded.goal,
                coordinator_member_id = excluded.coordinator_member_id,
                status = excluded.status,
                max_turns = excluded.max_turns,
                max_tokens = excluded.max_tokens,
                used_turns = excluded.used_turns,
                used_tokens = excluded.used_tokens,
                updated_at = excluded.updated_at",
            params![
                s.id,
                s.repo_id,
                s.base_worktree_id,
                s.target_branch,
                s.title,
                s.goal,
                s.coordinator_member_id,
                s.status,
                s.max_turns,
                s.max_tokens,
                s.used_turns,
                s.used_tokens,
                s.created_at,
                s.updated_at
            ],
        )?;
        Ok(s)
    }

    pub fn get_swarm(&self, swarm_id: &str) -> StoreResult<SwarmSessionRecord> {
        let conn = self.lock_conn();
        conn.query_row(
            "SELECT id, repo_id, base_worktree_id, target_branch, title, goal,
                    coordinator_member_id, status, max_turns, max_tokens,
                    used_turns, used_tokens, created_at, updated_at
             FROM swarms WHERE id = ?1",
            params![swarm_id],
            |row| {
                Ok(SwarmSessionRecord {
                    id: row.get(0)?,
                    repo_id: row.get(1)?,
                    base_worktree_id: row.get(2)?,
                    target_branch: row.get(3)?,
                    title: row.get(4)?,
                    goal: row.get(5)?,
                    coordinator_member_id: row.get(6)?,
                    status: row.get(7)?,
                    max_turns: row.get(8)?,
                    max_tokens: row.get(9)?,
                    used_turns: row.get(10)?,
                    used_tokens: row.get(11)?,
                    created_at: row.get(12)?,
                    updated_at: row.get(13)?,
                })
            },
        )
        .optional()?
        .ok_or(StoreError::NotFound)
    }

    pub fn list_swarms(&self, repo_id: &str) -> StoreResult<Vec<SwarmSessionRecord>> {
        let conn = self.lock_conn();
        let mut out = Vec::new();
        let sql = if repo_id.trim().is_empty() {
            "SELECT id, repo_id, base_worktree_id, target_branch, title, goal,
                    coordinator_member_id, status, max_turns, max_tokens,
                    used_turns, used_tokens, created_at, updated_at
             FROM swarms ORDER BY updated_at DESC"
        } else {
            "SELECT id, repo_id, base_worktree_id, target_branch, title, goal,
                    coordinator_member_id, status, max_turns, max_tokens,
                    used_turns, used_tokens, created_at, updated_at
             FROM swarms WHERE repo_id = ?1 ORDER BY updated_at DESC"
        };
        let mut stmt = conn.prepare(sql)?;
        let mapper = |row: &rusqlite::Row<'_>| -> rusqlite::Result<SwarmSessionRecord> {
            Ok(SwarmSessionRecord {
                id: row.get(0)?,
                repo_id: row.get(1)?,
                base_worktree_id: row.get(2)?,
                target_branch: row.get(3)?,
                title: row.get(4)?,
                goal: row.get(5)?,
                coordinator_member_id: row.get(6)?,
                status: row.get(7)?,
                max_turns: row.get(8)?,
                max_tokens: row.get(9)?,
                used_turns: row.get(10)?,
                used_tokens: row.get(11)?,
                created_at: row.get(12)?,
                updated_at: row.get(13)?,
            })
        };
        let rows = if repo_id.trim().is_empty() {
            stmt.query_map([], mapper)?
        } else {
            stmt.query_map(params![repo_id.trim()], mapper)?
        };
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn upsert_swarm_member(&self, m: SwarmMemberRecord) -> StoreResult<SwarmMemberRecord> {
        Self::write_swarm_member(&self.lock_conn(), m)
    }

    fn write_swarm_member(
        conn: &rusqlite::Connection,
        mut m: SwarmMemberRecord,
    ) -> StoreResult<SwarmMemberRecord> {
        let now = now_utc();
        if m.created_at.is_empty() {
            m.created_at = now.clone();
        }
        m.updated_at = now;
        if m.state.is_empty() {
            m.state = "waiting".to_string();
        }
        conn.execute(
            "INSERT INTO swarm_members (
                id, swarm_id, name, role, provider, model, profile_id, instance_id,
                thread_id, worktree_id, workspace_mode, policy, state,
                last_seen_seq, turn_count, token_count, merge_status, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
             ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                role = excluded.role,
                provider = excluded.provider,
                model = excluded.model,
                profile_id = excluded.profile_id,
                instance_id = excluded.instance_id,
                thread_id = excluded.thread_id,
                worktree_id = excluded.worktree_id,
                workspace_mode = excluded.workspace_mode,
                policy = excluded.policy,
                state = excluded.state,
                last_seen_seq = excluded.last_seen_seq,
                turn_count = excluded.turn_count,
                token_count = excluded.token_count,
                merge_status = excluded.merge_status,
                updated_at = excluded.updated_at",
            params![
                m.id,
                m.swarm_id,
                m.name,
                m.role,
                m.provider,
                m.model,
                m.profile_id,
                m.instance_id,
                m.thread_id,
                m.worktree_id,
                m.workspace_mode,
                m.policy,
                m.state,
                m.last_seen_seq,
                m.turn_count,
                m.token_count,
                m.merge_status,
                m.created_at,
                m.updated_at
            ],
        )?;
        Ok(m)
    }

    pub fn list_swarm_members(&self, swarm_id: &str) -> StoreResult<Vec<SwarmMemberRecord>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, swarm_id, name, role, provider, model, profile_id, instance_id,
                    thread_id, worktree_id, workspace_mode, policy, state,
                    last_seen_seq, turn_count, token_count, merge_status, created_at, updated_at
             FROM swarm_members WHERE swarm_id = ?1 ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map(params![swarm_id], |row| {
            Ok(SwarmMemberRecord {
                id: row.get(0)?,
                swarm_id: row.get(1)?,
                name: row.get(2)?,
                role: row.get(3)?,
                provider: row.get(4)?,
                model: row.get(5)?,
                profile_id: row.get(6)?,
                instance_id: row.get(7)?,
                thread_id: row.get(8)?,
                worktree_id: row.get(9)?,
                workspace_mode: row.get(10)?,
                policy: row.get(11)?,
                state: row.get(12)?,
                last_seen_seq: row.get(13)?,
                turn_count: row.get(14)?,
                token_count: row.get(15)?,
                merge_status: row.get(16)?,
                created_at: row.get(17)?,
                updated_at: row.get(18)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn append_swarm_post(
        &self,
        post: SwarmBoardPostRecord,
    ) -> StoreResult<SwarmBoardPostRecord> {
        Self::write_swarm_post(&self.lock_conn(), post)
    }

    fn write_swarm_post(
        conn: &rusqlite::Connection,
        mut post: SwarmBoardPostRecord,
    ) -> StoreResult<SwarmBoardPostRecord> {
        if post.created_at.is_empty() {
            post.created_at = now_utc();
        }
        if post.kind.is_empty() {
            post.kind = "post".to_string();
        }
        let mentions_json = serde_json::to_string(&post.mentions)?;
        let attachments_json = serde_json::to_string(&post.attachments)?;
        let saved = conn.execute(
            "INSERT INTO swarm_board (
                swarm_id, from_member, mentions_json, kind, text, attachments_json, created_at
             ) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
               WHERE EXISTS(SELECT 1 FROM swarms WHERE id=?1 AND status IN ('active','paused'))",
            params![
                post.swarm_id,
                post.from_member,
                mentions_json,
                post.kind,
                post.text,
                attachments_json,
                post.created_at
            ],
        )?;
        if saved != 1 {
            return Err(StoreError::Invalid("This swarm is closed".into()));
        }
        post.seq = conn.last_insert_rowid();
        Ok(post)
    }

    pub fn list_swarm_board(
        &self,
        swarm_id: &str,
        since_seq: i64,
        limit: i64,
    ) -> StoreResult<Vec<SwarmBoardPostRecord>> {
        self.board_window(swarm_id, since_seq, limit, false)
    }

    /// Snapshots and wakeups need the newest entries. Explicit pagination
    /// still reads forward from an exclusive cursor.
    pub fn recent_swarm_board(
        &self,
        swarm_id: &str,
        since_seq: i64,
        limit: i64,
    ) -> StoreResult<Vec<SwarmBoardPostRecord>> {
        self.board_window(swarm_id, since_seq, limit, true)
    }

    fn board_window(
        &self,
        swarm_id: &str,
        since_seq: i64,
        limit: i64,
        recent: bool,
    ) -> StoreResult<Vec<SwarmBoardPostRecord>> {
        let cap = limit.clamp(1, 500);
        let conn = self.lock_conn();
        let order = if recent { "DESC" } else { "ASC" };
        let mut stmt = conn.prepare(&format!(
            "SELECT seq, swarm_id, from_member, mentions_json, kind, text, attachments_json, created_at
             FROM swarm_board
             WHERE swarm_id = ?1 AND seq > ?2
             ORDER BY seq {order}
             LIMIT ?3"
        ))?;
        let rows = stmt.query_map(params![swarm_id, since_seq, cap], |row| {
            let mentions_raw: String = row.get(3)?;
            let att_raw: String = row.get(6)?;
            Ok(SwarmBoardPostRecord {
                seq: row.get(0)?,
                swarm_id: row.get(1)?,
                from_member: row.get(2)?,
                mentions: serde_json::from_str(&mentions_raw).unwrap_or_default(),
                kind: row.get(4)?,
                text: row.get(5)?,
                attachments: serde_json::from_str(&att_raw).unwrap_or_default(),
                created_at: row.get(7)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        if recent {
            out.reverse();
        }
        Ok(out)
    }

    pub fn upsert_swarm_task(&self, t: SwarmTaskRecord) -> StoreResult<SwarmTaskRecord> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let saved = Self::put_task(&tx, t)?;
        tx.commit()?;
        Ok(saved)
    }

    /// Check the live principal and every field seen by the coordinator in
    /// the same transaction as the write, including new (absent) tasks.
    pub fn compare_member_task(
        &self,
        thread_id: &str,
        expected: Option<&SwarmTaskRecord>,
        task: SwarmTaskRecord,
    ) -> StoreResult<SwarmTaskRecord> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let Some((id, actor)) = Self::active_member(&tx, thread_id)? else {
            return Err(StoreError::Invalid("This member is inactive".into()));
        };
        if id != task.swarm_id {
            return Err(StoreError::Invalid(
                "This member belongs to a different swarm".into(),
            ));
        }
        let current = Self::get_task(&tx, &id, &task.id)?;
        if current.as_ref() != expected {
            return Err(StoreError::Invalid(
                "This task changed. Reload the task list.".into(),
            ));
        }
        let lead: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM swarm_members m JOIN swarms s
            ON m.swarm_id=s.id AND s.coordinator_member_id=m.id WHERE m.thread_id=?1 AND s.id=?2)",
            params![thread_id, id],
            |r| r.get(0),
        )?;
        if !lead
            && (task.owner_member != actor
                || expected.is_some_and(|prev| {
                    prev.owner_member != actor
                        && !(prev.status == "pending"
                            && prev.owner_member.is_empty()
                            && task.status == "claimed")
                }))
        {
            return Err(StoreError::Invalid(
                "Only the coordinator can reassign a task".into(),
            ));
        }
        let saved = Self::put_task(&tx, task)?;
        tx.commit()?;
        Ok(saved)
    }

    fn get_task(
        conn: &rusqlite::Connection,
        swarm_id: &str,
        task_id: &str,
    ) -> StoreResult<Option<SwarmTaskRecord>> {
        Ok(conn
            .query_row(
                "SELECT id, swarm_id, title, description, status, owner_member,
                    depends_on_json, result_summary, created_at, updated_at
             FROM swarm_tasks WHERE swarm_id=?1 AND id=?2",
                params![swarm_id, task_id],
                read_task,
            )
            .optional()?)
    }

    fn put_task(
        conn: &rusqlite::Connection,
        mut t: SwarmTaskRecord,
    ) -> StoreResult<SwarmTaskRecord> {
        let now = now_utc();
        if t.created_at.is_empty() {
            t.created_at = now.clone();
        }
        t.updated_at = now;
        if t.status.is_empty() {
            t.status = "pending".to_string();
        }
        let deps_json = serde_json::to_string(&t.depends_on)?;
        let count = conn.execute(
            "INSERT INTO swarm_tasks (
                id, swarm_id, title, description, status, owner_member,
                depends_on_json, result_summary, created_at, updated_at
             ) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10
                WHERE EXISTS (SELECT 1 FROM swarms WHERE id=?2 AND status IN ('active','paused'))
             ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                description = excluded.description,
                status = excluded.status,
                owner_member = excluded.owner_member,
                depends_on_json = excluded.depends_on_json,
                result_summary = excluded.result_summary,
                updated_at = excluded.updated_at
             WHERE swarm_tasks.swarm_id=excluded.swarm_id",
            params![
                t.id,
                t.swarm_id,
                t.title,
                t.description,
                t.status,
                t.owner_member,
                deps_json,
                t.result_summary,
                t.created_at,
                t.updated_at
            ],
        )?;
        if count != 1 {
            return Err(StoreError::Invalid(
                "Task does not belong to this active swarm".into(),
            ));
        }
        Self::get_task(conn, &t.swarm_id, &t.id)?
            .ok_or_else(|| StoreError::Invalid("The task was not saved".into()))
    }

    pub fn list_swarm_tasks(&self, swarm_id: &str) -> StoreResult<Vec<SwarmTaskRecord>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, swarm_id, title, description, status, owner_member,
                    depends_on_json, result_summary, created_at, updated_at
             FROM swarm_tasks WHERE swarm_id = ?1 ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map(params![swarm_id], read_task)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn swarm_initial_roster_is_atomic_and_does_not_replace_other_members() {
        let store = Store::open_in_memory().unwrap();
        let group = SwarmSessionRecord {
            id: "group".into(),
            max_turns: 12,
            ..Default::default()
        };
        let member = SwarmMemberRecord {
            id: "duplicate".into(),
            swarm_id: "group".into(),
            name: "alpha".into(),
            ..Default::default()
        };
        let second = SwarmMemberRecord {
            name: "beta".into(),
            ..member.clone()
        };
        assert!(store
            .insert_swarm_group(group.clone(), vec![member.clone(), second], vec![])
            .is_err());
        assert!(store.get_swarm("group").is_err());
        assert!(store.list_swarm_members("group").unwrap().is_empty());
        store
            .insert_swarm_group(group.clone(), vec![member], vec![])
            .unwrap();
        assert!(store.insert_swarm_group(group, vec![], vec![]).is_err());
        assert_eq!(store.list_swarm_members("group").unwrap()[0].name, "alpha");
    }

    #[test]
    fn swarm_tables_roundtrip_board_cursor_and_tasks() {
        let store = Store::open_in_memory().unwrap();
        let sw = store
            .upsert_swarm(SwarmSessionRecord {
                id: "sw_1".into(),
                repo_id: "r_1".into(),
                base_worktree_id: "wt_main".into(),
                target_branch: "main".into(),
                title: "Auth Refactor".into(),
                goal: "Split token verification".into(),
                coordinator_member_id: "sm_coord".into(),
                status: "active".into(),
                max_turns: 20,
                max_tokens: 100_000,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(store.get_swarm(&sw.id).unwrap().title, "Auth Refactor");
        assert_eq!(store.list_swarms("r_1").unwrap().len(), 1);

        let m1 = store
            .upsert_swarm_member(SwarmMemberRecord {
                id: "sm_coord".into(),
                swarm_id: "sw_1".into(),
                name: "architect".into(),
                role: "Architect".into(),
                provider: "claude_code".into(),
                thread_id: "th_c".into(),
                worktree_id: "wt_main".into(),
                workspace_mode: "inherit".into(),
                policy: "auto".into(),
                state: "waiting".into(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(m1.name, "architect");
        assert!(store.active_swarm_identity("th_c").unwrap().is_none());
        let member = rover_protocol::Thread {
            id: "th_c".into(),
            role_id: "swarm:sw_1:architect".into(),
            worktree_id: "wt_main".into(),
            repo_id: "r_1".into(),
            ..Default::default()
        };
        store.upsert_thread(member.clone()).unwrap();
        store
            .upsert_thread(rover_protocol::Thread {
                id: "impersonator".into(),
                ..member
            })
            .unwrap();
        assert!(store
            .active_swarm_identity("impersonator")
            .unwrap()
            .is_none());
        assert_eq!(
            store.active_swarm_identity("th_c").unwrap(),
            Some(("sw_1".into(), "architect".into()))
        );
        store
            .upsert_swarm(SwarmSessionRecord {
                status: "paused".into(),
                ..sw.clone()
            })
            .unwrap();
        assert!(store.active_swarm_identity("th_c").unwrap().is_none());
        store.upsert_swarm(sw.clone()).unwrap();
        assert_eq!(store.list_swarm_members("sw_1").unwrap().len(), 1);

        let p1 = store
            .append_swarm_post(SwarmBoardPostRecord {
                swarm_id: "sw_1".into(),
                from_member: "architect".into(),
                mentions: vec!["coder".into()],
                kind: "brief".into(),
                text: "@coder please implement helper".into(),
                ..Default::default()
            })
            .unwrap();
        let p2 = store
            .append_swarm_post(SwarmBoardPostRecord {
                swarm_id: "sw_1".into(),
                from_member: "coder".into(),
                mentions: vec!["architect".into()],
                kind: "post".into(),
                text: "@architect done".into(),
                ..Default::default()
            })
            .unwrap();
        assert!(p2.seq > p1.seq);
        assert_eq!(store.recent_swarm_board("sw_1", 0, 1).unwrap()[0], p2);
        assert_eq!(store.list_swarm_board("sw_1", 0, 1).unwrap()[0], p1);
        assert_eq!(
            store.recent_swarm_board("sw_1", 0, 2).unwrap(),
            [p1.clone(), p2.clone()]
        );
        assert!(store
            .recent_swarm_board("sw_1", p2.seq, 2)
            .unwrap()
            .is_empty());
        let delta = store.list_swarm_board("sw_1", p1.seq, 50).unwrap();
        assert_eq!(delta.len(), 1);
        assert_eq!(delta[0].seq, p2.seq);

        let t = store
            .upsert_swarm_task(SwarmTaskRecord {
                id: "st_1".into(),
                swarm_id: "sw_1".into(),
                title: "Implement helper".into(),
                description: "Add unit tests".into(),
                status: "claimed".into(),
                owner_member: "coder".into(),
                depends_on: vec![],
                ..Default::default()
            })
            .unwrap();
        assert_eq!(store.list_swarm_tasks("sw_1").unwrap()[0].id, t.id);
    }
}
