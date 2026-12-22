use crate::{bool_to_i64, now_utc, Store, StoreError, StoreResult};
use rover_protocol::{
    AutomationTrigger, BotConfig, ContextCompactionRecord, DagEdge, GlobalMemoryEntry,
    OrchestratorTask, ProviderInstance, ProviderUsageBreakdown, RacingCandidate, RacingSession,
    RepoMemoryEntry, UsageEntry, UsageSummary, VerificationCheckOutcome, VerificationReport,
};
use rusqlite::{params, OptionalExtension};
use std::collections::BTreeMap;

impl Store {
    // ========================================================================
    // Context Compactions
    // ========================================================================

    pub fn save_compaction(&self, mut rec: ContextCompactionRecord) -> StoreResult<()> {
        if rec.created_at.is_empty() {
            rec.created_at = now_utc();
        }
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO context_compactions (id, thread_id, turn, strategy, reason, before_tokens, after_tokens, summary_markdown, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(id) DO UPDATE SET
               after_tokens = excluded.after_tokens,
               summary_markdown = excluded.summary_markdown",
            params![
                rec.id,
                rec.thread_id,
                rec.turn,
                rec.strategy,
                rec.reason,
                rec.before_tokens,
                rec.after_tokens,
                rec.summary_markdown,
                rec.created_at
            ],
        )?;
        Ok(())
    }

    pub fn list_compactions(&self, thread_id: &str) -> StoreResult<Vec<ContextCompactionRecord>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, thread_id, turn, strategy, reason, before_tokens, after_tokens, summary_markdown, created_at
             FROM context_compactions WHERE thread_id = ?1 ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map(params![thread_id], |r| {
            Ok(ContextCompactionRecord {
                id: r.get(0)?,
                thread_id: r.get(1)?,
                turn: r.get(2)?,
                strategy: r.get(3)?,
                reason: r.get(4)?,
                before_tokens: r.get(5)?,
                after_tokens: r.get(6)?,
                summary_markdown: r.get(7)?,
                created_at: r.get(8)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    // ========================================================================
    // Token / Cache / Cost Ledger
    // ========================================================================

    pub fn record_usage(&self, mut entry: UsageEntry) -> StoreResult<()> {
        if entry.created_at.is_empty() {
            entry.created_at = now_utc();
        }
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO usage_ledger (id, thread_id, repo_id, provider, model, turn, input_tokens, cached_input_tokens, output_tokens, estimated_cost_usd, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                entry.id,
                entry.thread_id,
                entry.repo_id,
                entry.provider,
                entry.model,
                entry.turn,
                entry.input_tokens,
                entry.cached_input_tokens,
                entry.output_tokens,
                entry.estimated_cost_usd,
                entry.created_at
            ],
        )?;
        Ok(())
    }

    pub fn usage_summary(
        &self,
        since_iso: &str,
        daily_budget_usd: Option<f64>,
    ) -> StoreResult<UsageSummary> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT provider, SUM(input_tokens), SUM(cached_input_tokens), SUM(output_tokens), SUM(estimated_cost_usd)
             FROM usage_ledger
             WHERE (?1 = '' OR created_at >= ?1)
             GROUP BY provider ORDER BY provider ASC",
        )?;
        let mut rows = stmt.query(params![since_iso])?;
        let mut summary = UsageSummary {
            daily_budget_usd,
            ..Default::default()
        };
        let mut map: BTreeMap<String, ProviderUsageBreakdown> = BTreeMap::new();
        while let Some(r) = rows.next()? {
            let provider: String = r.get(0)?;
            let input: i64 = r.get::<_, Option<i64>>(1)?.unwrap_or(0);
            let cached: i64 = r.get::<_, Option<i64>>(2)?.unwrap_or(0);
            let output: i64 = r.get::<_, Option<i64>>(3)?.unwrap_or(0);
            let cost: f64 = r.get::<_, Option<f64>>(4)?.unwrap_or(0.0);
            let hit_rate = if input > 0 {
                (cached as f64) / (input as f64)
            } else {
                0.0
            };
            summary.total_input_tokens += input;
            summary.total_cached_input_tokens += cached;
            summary.total_output_tokens += output;
            summary.total_cost_usd += cost;
            map.insert(
                provider.clone(),
                ProviderUsageBreakdown {
                    provider,
                    input_tokens: input,
                    cached_input_tokens: cached,
                    output_tokens: output,
                    cache_hit_rate: hit_rate,
                    estimated_cost_usd: cost,
                },
            );
        }
        summary.cache_hit_rate = if summary.total_input_tokens > 0 {
            (summary.total_cached_input_tokens as f64) / (summary.total_input_tokens as f64)
        } else {
            0.0
        };
        summary.budget_exceeded = daily_budget_usd
            .map(|limit| limit > 0.0 && summary.total_cost_usd >= limit)
            .unwrap_or(false);
        summary.by_provider = map.into_values().collect();
        Ok(summary)
    }

    // ========================================================================
    // Orchestrator Tasks (Bot/Role Home Kanban)
    // ========================================================================

    pub fn upsert_orchestrator_task(&self, mut task: OrchestratorTask) -> StoreResult<()> {
        let now = now_utc();
        if task.created_at.is_empty() {
            task.created_at = now.clone();
        }
        if task.updated_at.is_empty() {
            task.updated_at = now;
        }
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO orchestrator_tasks (id, owner_id, number, title, status, thread_id, worktree_id, external_ref, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(id) DO UPDATE SET
               title = excluded.title,
               status = excluded.status,
               thread_id = excluded.thread_id,
               worktree_id = excluded.worktree_id,
               external_ref = excluded.external_ref,
               updated_at = excluded.updated_at",
            params![
                task.id,
                task.owner_id,
                task.number,
                task.title,
                task.status,
                task.thread_id,
                task.worktree_id,
                task.external_ref,
                task.created_at,
                task.updated_at
            ],
        )?;
        Ok(())
    }

    pub fn list_orchestrator_tasks(&self, owner_id: &str) -> StoreResult<Vec<OrchestratorTask>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, owner_id, number, title, status, thread_id, worktree_id, external_ref, created_at, updated_at
             FROM orchestrator_tasks WHERE (?1 = '' OR owner_id = ?1) ORDER BY updated_at DESC",
        )?;
        let rows = stmt.query_map(params![owner_id], |r| {
            Ok(OrchestratorTask {
                id: r.get(0)?,
                owner_id: r.get(1)?,
                number: r.get(2)?,
                title: r.get(3)?,
                status: r.get(4)?,
                thread_id: r.get(5)?,
                worktree_id: r.get(6)?,
                external_ref: r.get(7)?,
                created_at: r.get(8)?,
                updated_at: r.get(9)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    // ========================================================================
    // Session DAG Edges
    // ========================================================================

    pub fn add_dag_edge(&self, mut edge: DagEdge) -> StoreResult<()> {
        if edge.created_at.is_empty() {
            edge.created_at = now_utc();
        }
        let conn = self.lock_conn();
        conn.execute(
            "INSERT OR REPLACE INTO dag_edges (id, parent_thread_id, parent_turn, child_thread_id, checkpoint_id, label, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                edge.id,
                edge.parent_thread_id,
                edge.parent_turn,
                edge.child_thread_id,
                edge.checkpoint_id,
                edge.label,
                edge.created_at
            ],
        )?;
        Ok(())
    }

    pub fn list_dag_edges(&self, thread_id: &str) -> StoreResult<Vec<DagEdge>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, parent_thread_id, parent_turn, child_thread_id, checkpoint_id, label, created_at
             FROM dag_edges
             WHERE (?1 = '' OR parent_thread_id = ?1 OR child_thread_id = ?1)
             ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map(params![thread_id], |r| {
            Ok(DagEdge {
                id: r.get(0)?,
                parent_thread_id: r.get(1)?,
                parent_turn: r.get(2)?,
                child_thread_id: r.get(3)?,
                checkpoint_id: r.get(4)?,
                label: r.get(5)?,
                created_at: r.get(6)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    // ========================================================================
    // Automation Triggers
    // ========================================================================

    pub fn upsert_automation_trigger(&self, trigger: &AutomationTrigger) -> StoreResult<()> {
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO automation_triggers (id, owner_id, name, trigger_kind, schedule_or_pattern, prompt, enabled, max_budget_usd, last_run_at, last_status)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               trigger_kind = excluded.trigger_kind,
               schedule_or_pattern = excluded.schedule_or_pattern,
               prompt = excluded.prompt,
               enabled = excluded.enabled,
               max_budget_usd = excluded.max_budget_usd,
               last_run_at = excluded.last_run_at,
               last_status = excluded.last_status",
            params![
                trigger.id,
                trigger.owner_id,
                trigger.name,
                trigger.trigger_kind,
                trigger.schedule_or_pattern,
                trigger.prompt,
                bool_to_i64(trigger.enabled),
                trigger.max_budget_usd,
                trigger.last_run_at,
                trigger.last_status
            ],
        )?;
        Ok(())
    }

    pub fn list_automation_triggers(&self, owner_id: &str) -> StoreResult<Vec<AutomationTrigger>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, owner_id, name, trigger_kind, schedule_or_pattern, prompt, enabled, max_budget_usd, last_run_at, last_status
             FROM automation_triggers WHERE (?1 = '' OR owner_id = ?1) ORDER BY name ASC",
        )?;
        let rows = stmt.query_map(params![owner_id], |r| {
            let enabled: i64 = r.get(6)?;
            Ok(AutomationTrigger {
                id: r.get(0)?,
                owner_id: r.get(1)?,
                name: r.get(2)?,
                trigger_kind: r.get(3)?,
                schedule_or_pattern: r.get(4)?,
                prompt: r.get(5)?,
                enabled: enabled != 0,
                max_budget_usd: r.get(7)?,
                last_run_at: r.get(8)?,
                last_status: r.get(9)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn delete_automation_trigger(&self, id: &str) -> StoreResult<bool> {
        let conn = self.lock_conn();
        let n = conn.execute("DELETE FROM automation_triggers WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }

    // ========================================================================
    // Repo Memories
    // ========================================================================

    pub fn upsert_repo_memory(&self, mut entry: RepoMemoryEntry) -> StoreResult<()> {
        if entry.updated_at.is_empty() {
            entry.updated_at = now_utc();
        }
        let globs = serde_json::to_string(&entry.path_globs)?;
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO repo_memories (id, repo_id, category, title, content, path_globs_json, pinned, enabled, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(id) DO UPDATE SET
               category = excluded.category,
               title = excluded.title,
               content = excluded.content,
               path_globs_json = excluded.path_globs_json,
               pinned = excluded.pinned,
               enabled = excluded.enabled,
               updated_at = excluded.updated_at",
            params![
                entry.id,
                entry.repo_id,
                entry.category,
                entry.title,
                entry.content,
                globs,
                bool_to_i64(entry.pinned),
                bool_to_i64(entry.enabled),
                entry.updated_at
            ],
        )?;
        Ok(())
    }

    pub fn list_repo_memories(&self, repo_id: &str) -> StoreResult<Vec<RepoMemoryEntry>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, repo_id, category, title, content, path_globs_json, pinned, enabled, updated_at
             FROM repo_memories WHERE (?1 = '' OR repo_id = ?1) ORDER BY pinned DESC, updated_at DESC",
        )?;
        let rows = stmt.query_map(params![repo_id], |r| {
            let globs_str: String = r.get(5)?;
            let pinned: i64 = r.get(6)?;
            let enabled: i64 = r.get(7)?;
            Ok(RepoMemoryEntry {
                id: r.get(0)?,
                repo_id: r.get(1)?,
                category: r.get(2)?,
                title: r.get(3)?,
                content: r.get(4)?,
                path_globs: serde_json::from_str(&globs_str).unwrap_or_default(),
                pinned: pinned != 0,
                enabled: enabled != 0,
                updated_at: r.get(8)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn delete_repo_memory(&self, id: &str) -> StoreResult<bool> {
        let conn = self.lock_conn();
        let n = conn.execute("DELETE FROM repo_memories WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }

    // ========================================================================
    // Racing Sessions & Verification Reports
    // ========================================================================

    pub fn save_racing_session(&self, mut session: RacingSession) -> StoreResult<()> {
        if session.created_at.is_empty() {
            session.created_at = now_utc();
        }
        let cands = serde_json::to_string(&session.candidates)?;
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO racing_sessions (id, repo_id, prompt, status, winner_thread_id, candidates_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(id) DO UPDATE SET
               status = excluded.status,
               winner_thread_id = excluded.winner_thread_id,
               candidates_json = excluded.candidates_json",
            params![
                session.id,
                session.repo_id,
                session.prompt,
                session.status,
                session.winner_thread_id,
                cands,
                session.created_at
            ],
        )?;
        Ok(())
    }

    pub fn get_racing_session(&self, id: &str) -> StoreResult<RacingSession> {
        let conn = self.lock_conn();
        conn.query_row(
            "SELECT id, repo_id, prompt, status, winner_thread_id, candidates_json, created_at
             FROM racing_sessions WHERE id = ?1",
            params![id],
            |r| {
                let cands: String = r.get(5)?;
                Ok(RacingSession {
                    id: r.get(0)?,
                    repo_id: r.get(1)?,
                    prompt: r.get(2)?,
                    status: r.get(3)?,
                    winner_thread_id: r.get(4)?,
                    candidates: serde_json::from_str::<Vec<RacingCandidate>>(&cands)
                        .unwrap_or_default(),
                    created_at: r.get(6)?,
                })
            },
        )
        .optional()?
        .ok_or(StoreError::NotFound)
    }

    pub fn list_racing_sessions(&self, repo_id: &str) -> StoreResult<Vec<RacingSession>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, repo_id, prompt, status, winner_thread_id, candidates_json, created_at
             FROM racing_sessions WHERE (?1 = '' OR repo_id = ?1) ORDER BY created_at DESC",
        )?;
        let rows = stmt.query_map(params![repo_id], |r| {
            let cands: String = r.get(5)?;
            Ok(RacingSession {
                id: r.get(0)?,
                repo_id: r.get(1)?,
                prompt: r.get(2)?,
                status: r.get(3)?,
                winner_thread_id: r.get(4)?,
                candidates: serde_json::from_str::<Vec<RacingCandidate>>(&cands)
                    .unwrap_or_default(),
                created_at: r.get(6)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn save_verification_report(&self, mut rep: VerificationReport) -> StoreResult<()> {
        if rep.created_at.is_empty() {
            rep.created_at = now_utc();
        }
        let checks = serde_json::to_string(&rep.checks)?;
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO verification_reports (id, worktree_id, thread_id, turn, passed, auto_fix_round, checks_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(id) DO UPDATE SET
               passed = excluded.passed,
               auto_fix_round = excluded.auto_fix_round,
               checks_json = excluded.checks_json",
            params![
                rep.id,
                rep.worktree_id,
                rep.thread_id,
                rep.turn,
                bool_to_i64(rep.passed),
                rep.auto_fix_round,
                checks,
                rep.created_at
            ],
        )?;
        Ok(())
    }

    pub fn list_verification_reports(&self, thread_id: &str) -> StoreResult<Vec<VerificationReport>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, worktree_id, thread_id, turn, passed, auto_fix_round, checks_json, created_at
             FROM verification_reports WHERE thread_id = ?1 ORDER BY created_at DESC",
        )?;
        let rows = stmt.query_map(params![thread_id], |r| {
            let passed: i64 = r.get(4)?;
            let checks: String = r.get(6)?;
            Ok(VerificationReport {
                id: r.get(0)?,
                worktree_id: r.get(1)?,
                thread_id: r.get(2)?,
                turn: r.get(3)?,
                passed: passed != 0,
                auto_fix_round: r.get(5)?,
                checks: serde_json::from_str::<Vec<VerificationCheckOutcome>>(&checks)
                    .unwrap_or_default(),
                created_at: r.get(7)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    // ========================================================================
    // First-Class Bots (SQLite v10)
    // ========================================================================

    pub fn upsert_bot(&self, mut bot: BotConfig) -> StoreResult<BotConfig> {
        let now = now_utc();
        if bot.created_at.is_empty() {
            bot.created_at = now.clone();
        }
        bot.updated_at = now;
        if bot.icon.is_empty() {
            bot.icon = "bot".to_string();
        }
        if bot.provider.is_empty() {
            bot.provider = "codex".to_string();
        }
        if bot.policy.is_empty() {
            bot.policy = "auto".to_string();
        }
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO bots (id, name, description, icon, system_prompt, repo_id, base_branch, provider, model, profile_id, policy, schedule_every, trigger_kind, enabled, thread_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               description = excluded.description,
               icon = excluded.icon,
               system_prompt = excluded.system_prompt,
               repo_id = excluded.repo_id,
               base_branch = excluded.base_branch,
               provider = excluded.provider,
               model = excluded.model,
               profile_id = excluded.profile_id,
               policy = excluded.policy,
               schedule_every = excluded.schedule_every,
               trigger_kind = excluded.trigger_kind,
               enabled = excluded.enabled,
               thread_id = excluded.thread_id,
               updated_at = excluded.updated_at",
            params![
                bot.id,
                bot.name,
                bot.description,
                bot.icon,
                bot.system_prompt,
                bot.repo_id,
                bot.base_branch,
                bot.provider,
                bot.model,
                bot.profile_id,
                bot.policy,
                bot.schedule_every,
                bot.trigger_kind,
                bool_to_i64(bot.enabled),
                bot.thread_id,
                bot.created_at,
                bot.updated_at,
            ],
        )?;
        Ok(bot)
    }

    pub fn list_bots(&self) -> StoreResult<Vec<BotConfig>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, name, description, icon, system_prompt, repo_id, base_branch, provider, model, profile_id, policy, schedule_every, trigger_kind, enabled, thread_id, created_at, updated_at
             FROM bots ORDER BY updated_at DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            let enabled: i64 = r.get(13)?;
            Ok(BotConfig {
                id: r.get(0)?,
                name: r.get(1)?,
                description: r.get(2)?,
                icon: r.get(3)?,
                system_prompt: r.get(4)?,
                repo_id: r.get(5)?,
                base_branch: r.get(6)?,
                provider: r.get(7)?,
                model: r.get(8)?,
                profile_id: r.get(9)?,
                policy: r.get(10)?,
                schedule_every: r.get(11)?,
                trigger_kind: r.get(12)?,
                enabled: enabled != 0,
                thread_id: r.get(14)?,
                created_at: r.get(15)?,
                updated_at: r.get(16)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn get_bot(&self, id: &str) -> StoreResult<BotConfig> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, name, description, icon, system_prompt, repo_id, base_branch, provider, model, profile_id, policy, schedule_every, trigger_kind, enabled, thread_id, created_at, updated_at
             FROM bots WHERE id = ?1",
        )?;
        stmt.query_row(params![id], |r| {
            let enabled: i64 = r.get(13)?;
            Ok(BotConfig {
                id: r.get(0)?,
                name: r.get(1)?,
                description: r.get(2)?,
                icon: r.get(3)?,
                system_prompt: r.get(4)?,
                repo_id: r.get(5)?,
                base_branch: r.get(6)?,
                provider: r.get(7)?,
                model: r.get(8)?,
                profile_id: r.get(9)?,
                policy: r.get(10)?,
                schedule_every: r.get(11)?,
                trigger_kind: r.get(12)?,
                enabled: enabled != 0,
                thread_id: r.get(14)?,
                created_at: r.get(15)?,
                updated_at: r.get(16)?,
            })
        })
        .optional()?
        .ok_or(StoreError::NotFound)
    }

    pub fn delete_bot(&self, id: &str) -> StoreResult<bool> {
        let conn = self.lock_conn();
        let n = conn.execute("DELETE FROM bots WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }

    // ========================================================================
    // Rover Global Memories (SQLite v10)
    // ========================================================================

    pub fn upsert_global_memory(&self, mut m: GlobalMemoryEntry) -> StoreResult<GlobalMemoryEntry> {
        m.updated_at = now_utc();
        if m.category.is_empty() {
            m.category = "preference".to_string();
        }
        if m.source.is_empty() {
            m.source = "manual".to_string();
        }
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO global_memories (id, title, category, content, pinned, source, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(id) DO UPDATE SET
               title = excluded.title,
               category = excluded.category,
               content = excluded.content,
               pinned = excluded.pinned,
               source = excluded.source,
               updated_at = excluded.updated_at",
            params![
                m.id,
                m.title,
                m.category,
                m.content,
                bool_to_i64(m.pinned),
                m.source,
                m.updated_at,
            ],
        )?;
        Ok(m)
    }

    pub fn list_global_memories(&self) -> StoreResult<Vec<GlobalMemoryEntry>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, title, category, content, pinned, source, updated_at
             FROM global_memories ORDER BY pinned DESC, updated_at DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            let pinned: i64 = r.get(4)?;
            Ok(GlobalMemoryEntry {
                id: r.get(0)?,
                title: r.get(1)?,
                category: r.get(2)?,
                content: r.get(3)?,
                pinned: pinned != 0,
                source: r.get(5)?,
                updated_at: r.get(6)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn delete_global_memory(&self, id: &str) -> StoreResult<bool> {
        let conn = self.lock_conn();
        let n = conn.execute("DELETE FROM global_memories WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }

    // ========================================================================
    // Provider Instances (SQLite v11 — Multi-Instance Driver Registry)
    // ========================================================================

    pub fn upsert_provider_instance(
        &self,
        mut inst: ProviderInstance,
    ) -> StoreResult<ProviderInstance> {
        if inst.id.trim().is_empty() {
            return Err(StoreError::Invalid("provider instance id is required".into()));
        }
        if inst.driver.trim().is_empty() {
            return Err(StoreError::Invalid("provider instance driver is required".into()));
        }
        if inst.name.trim().is_empty() {
            return Err(StoreError::Invalid("provider instance name is required".into()));
        }
        let now = now_utc();
        if inst.created_at.is_empty() {
            inst.created_at = now.clone();
        }
        inst.updated_at = now;
        let env_json = serde_json::to_string(&inst.env)?;
        let custom_models_json = serde_json::to_string(&inst.custom_models)?;
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO provider_instances (id, driver, name, enabled, accent_color, binary_override, config_home, env_json, api_profile_id, default_model, custom_models, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(id) DO UPDATE SET
               driver = excluded.driver,
               name = excluded.name,
               enabled = excluded.enabled,
               accent_color = excluded.accent_color,
               binary_override = excluded.binary_override,
               config_home = excluded.config_home,
               env_json = excluded.env_json,
               api_profile_id = excluded.api_profile_id,
               default_model = excluded.default_model,
               custom_models = excluded.custom_models,
               updated_at = excluded.updated_at",
            params![
                inst.id,
                inst.driver,
                inst.name,
                bool_to_i64(inst.enabled),
                inst.accent_color,
                inst.binary_override,
                inst.config_home,
                env_json,
                inst.api_profile_id,
                inst.default_model,
                custom_models_json,
                inst.created_at,
                inst.updated_at,
            ],
        )?;
        Ok(inst)
    }

    pub fn get_provider_instance(&self, id: &str) -> StoreResult<ProviderInstance> {
        let conn = self.lock_conn();
        conn.query_row(
            "SELECT id, driver, name, enabled, accent_color, binary_override, config_home, env_json, api_profile_id, default_model, custom_models, created_at, updated_at
             FROM provider_instances WHERE id = ?1",
            params![id],
            scan_provider_instance,
        )
        .optional()?
        .ok_or(StoreError::NotFound)
    }

    pub fn list_provider_instances(&self, driver: &str) -> StoreResult<Vec<ProviderInstance>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, driver, name, enabled, accent_color, binary_override, config_home, env_json, api_profile_id, default_model, custom_models, created_at, updated_at
             FROM provider_instances
             WHERE (?1 = '' OR driver = ?1)
             ORDER BY created_at ASC, name ASC",
        )?;
        let rows = stmt.query_map(params![driver], scan_provider_instance)?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn delete_provider_instance(&self, id: &str) -> StoreResult<bool> {
        let conn = self.lock_conn();
        let n = conn.execute("DELETE FROM provider_instances WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }
}

fn scan_provider_instance(r: &rusqlite::Row<'_>) -> rusqlite::Result<ProviderInstance> {
    let enabled: i64 = r.get(3)?;
    let env_json: String = r.get(7)?;
    let custom_models_json: String = r.get(10)?;
    let env: BTreeMap<String, String> = serde_json::from_str(&env_json).unwrap_or_default();
    let custom_models: Vec<String> = serde_json::from_str(&custom_models_json).unwrap_or_default();
    Ok(ProviderInstance {
        id: r.get(0)?,
        driver: r.get(1)?,
        name: r.get(2)?,
        enabled: enabled != 0,
        accent_color: r.get(4)?,
        binary_override: r.get(5)?,
        config_home: r.get(6)?,
        env,
        api_profile_id: r.get(8)?,
        default_model: r.get(9)?,
        custom_models,
        created_at: r.get(11)?,
        updated_at: r.get(12)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rover_protocol::{
        FolderLink, HistoryMessage, PairedDevice, PermissionRequest, Repository,
        SharedDirectoryLink, SshTargetConfig, Thread, ThreadEvent, ThreadEventNotification,
        Worktree, EVENT_NODE_ALERT, EVENT_PERMISSION_REQUESTED, EVENT_THREAD_EVENT,
    };
    use serde_json::json;

    #[test]
    fn event_sourcing_replay_and_thread_projection() {
        let s = Store::open_in_memory().unwrap();
        assert_eq!(s.latest_event_id().unwrap(), 0);

        let ev1 = s
            .append_event("node", EVENT_NODE_ALERT, &json!({"msg": "first"}))
            .unwrap();
        s.upsert_thread(Thread {
            id: "th_1".into(),
            worktree_id: "wt_1".into(),
            repo_id: "repo_1".into(),
            ..Default::default()
        })
        .unwrap();
        let ev2 = s
            .append_event(
                "thread:th_1",
                EVENT_THREAD_EVENT,
                &ThreadEventNotification {
                    event: ThreadEvent {
                        id: "tev_1".into(),
                        event_id: 0,
                        thread_id: "th_1".into(),
                        turn: 1,
                        kind: "user_message".into(),
                        timestamp: String::new(),
                        payload: json!({"text": "hello"}),
                    },
                },
            )
            .unwrap();
        let ev3 = s
            .append_event(
                "thread:th_1",
                EVENT_PERMISSION_REQUESTED,
                &json!({"msg": "third"}),
            )
            .unwrap();

        assert!(ev1.event_id < ev2.event_id && ev2.event_id < ev3.event_id);

        let (missed, has_more) = s.list_events_after(ev1.event_id, 1).unwrap();
        assert!(has_more);
        assert_eq!(missed.len(), 1);
        assert_eq!(missed[0].event_id, ev2.event_id);

        let thread_events = s.list_thread_events("th_1", 0, 10).unwrap();
        assert_eq!(thread_events.len(), 1);
        assert_eq!(thread_events[0].event_id, ev2.event_id);
        assert_eq!(s.latest_event_id().unwrap(), ev3.event_id);
    }

    #[test]
    fn upgrade_from_go_v8_database_preserves_all_data_and_applies_v9() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("工作 space.sqlite");

        // Create a pure Go v1..v8 database manually (without v9 columns or tables).
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch(
                r#"
CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
CREATE TABLE kv_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE events (event_id INTEGER PRIMARY KEY AUTOINCREMENT, stream TEXT NOT NULL, method TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE repositories (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, default_branch TEXT NOT NULL DEFAULT 'main', remote_url TEXT NOT NULL DEFAULT '', added_at TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'git');
CREATE TABLE worktrees (id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, name TEXT NOT NULL, branch TEXT NOT NULL, base_branch TEXT NOT NULL DEFAULT '', path TEXT NOT NULL UNIQUE, target_id TEXT NOT NULL DEFAULT 'local', is_main INTEGER NOT NULL DEFAULT 0, shared_links_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'ready', created_at TEXT NOT NULL);
CREATE TABLE ssh_targets (id TEXT PRIMARY KEY, name TEXT NOT NULL, host TEXT NOT NULL, hostname TEXT NOT NULL, user_name TEXT NOT NULL, port INTEGER NOT NULL DEFAULT 22, identity_file TEXT NOT NULL DEFAULT '', proxy_jump TEXT NOT NULL DEFAULT '', control_master INTEGER NOT NULL DEFAULT 1, auto_bootstrap INTEGER NOT NULL DEFAULT 1, remote_bin_path TEXT NOT NULL DEFAULT '~/.prover/bin/proverd', source TEXT NOT NULL DEFAULT 'manual', updated_at TEXT NOT NULL);
CREATE TABLE pty_sessions (id TEXT PRIMARY KEY, worktree_id TEXT NOT NULL DEFAULT '', target_id TEXT NOT NULL DEFAULT 'local', title TEXT NOT NULL, shell TEXT NOT NULL, cwd TEXT NOT NULL, cols INTEGER NOT NULL, rows INTEGER NOT NULL, pid INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'running', exit_code INTEGER, created_at TEXT NOT NULL, exited_at TEXT NOT NULL DEFAULT '');
CREATE TABLE threads (id TEXT PRIMARY KEY, worktree_id TEXT NOT NULL, repo_id TEXT NOT NULL, target_id TEXT NOT NULL DEFAULT 'local', title TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'idle', view_mode TEXT NOT NULL DEFAULT 'chat', policy TEXT NOT NULL DEFAULT 'supervised', pty_session_id TEXT NOT NULL DEFAULT '', turn_count INTEGER NOT NULL DEFAULT 0, additions INTEGER NOT NULL DEFAULT 0, deletions INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, profile_id TEXT NOT NULL DEFAULT '', reasoning_effort TEXT NOT NULL DEFAULT '', codex_thread_id TEXT NOT NULL DEFAULT '', role_id TEXT NOT NULL DEFAULT '');
CREATE TABLE thread_events (id TEXT PRIMARY KEY, event_id INTEGER NOT NULL DEFAULT 0, thread_id TEXT NOT NULL, turn INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE permissions (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, worktree_id TEXT NOT NULL, node_id TEXT NOT NULL, action_kind TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', command TEXT NOT NULL DEFAULT '', file_path TEXT NOT NULL DEFAULT '', diff_preview TEXT NOT NULL DEFAULT '', tool_name TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT 'native', status TEXT NOT NULL DEFAULT 'pending', decision TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, resolved_at TEXT NOT NULL DEFAULT '');
CREATE TABLE checkpoints (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, worktree_id TEXT NOT NULL, turn INTEGER NOT NULL, ref TEXT NOT NULL, commit_sha TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', files_changed INTEGER NOT NULL DEFAULT 0, additions INTEGER NOT NULL DEFAULT 0, deletions INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE remote_listener (port INTEGER PRIMARY KEY CHECK(port BETWEEN 1 AND 65535));
CREATE TABLE paired_devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, digest TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL, access TEXT NOT NULL CHECK(access IN ('view','control')));
CREATE TABLE folder_links (repo_id TEXT NOT NULL, thread_id TEXT, target_id TEXT NOT NULL);
INSERT INTO schema_migrations VALUES (1,'initial_schema','2026-01-01T00:00:00Z'),(2,'add_thread_profile_id','2026-01-01T00:00:00Z'),(3,'paired_devices','2026-01-01T00:00:00Z'),(4,'thread_reasoning_effort','2026-01-01T00:00:00Z'),(5,'codex_thread_binding','2026-01-01T00:00:00Z'),(6,'workspace_kind','2026-01-01T00:00:00Z'),(7,'thread_role','2026-01-01T00:00:00Z'),(8,'folder_links','2026-01-01T00:00:00Z');
INSERT INTO repositories VALUES ('r1','PrismRover','/tmp/r1','main','','2026-01-01T00:00:00Z','git');
INSERT INTO threads (id,worktree_id,repo_id,title,provider,codex_thread_id,role_id,created_at,updated_at) VALUES ('th_legacy','wt1','r1','Legacy Go Thread','codex','codex_abc','bi.analyst','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
INSERT INTO paired_devices VALUES ('phone','Pixel','dig1','fp1','control');
INSERT INTO remote_listener VALUES (41123);
"#,
            )
            .unwrap();
        }

        // Open with Rust Store -> migration 9 runs cleanly, all Go data intact!
        let s = Store::open(&db_path).unwrap();
        let th = s.get_thread("th_legacy").unwrap();
        assert_eq!(th.codex_thread_id, "codex_abc");
        assert_eq!(th.role_id, "bi.analyst");
        assert_eq!(th.claude_session_id, "");
        assert_eq!(s.remote_port().unwrap(), 41123);
        assert_eq!(s.devices().unwrap().len(), 1);

        // Verify v9 tables work immediately on the upgraded DB.
        s.record_usage(UsageEntry {
            id: "u1".into(),
            thread_id: "th_legacy".into(),
            repo_id: "r1".into(),
            provider: "codex".into(),
            model: "gpt-5-codex".into(),
            turn: 1,
            input_tokens: 10_000,
            cached_input_tokens: 7_500,
            output_tokens: 1_200,
            estimated_cost_usd: 0.04,
            created_at: String::new(),
        })
        .unwrap();
        let summary = s.usage_summary("", Some(5.0)).unwrap();
        assert_eq!(summary.total_input_tokens, 10_000);
        assert!((summary.cache_hit_rate - 0.75).abs() < 1e-6);
        assert!(!summary.budget_exceeded);
    }

    #[test]
    fn folder_links_fork_and_import_match_go_semantics() {
        let dir = tempfile::tempdir().unwrap();
        let s = Store::open(dir.path().join("data.sqlite")).unwrap();

        let mut paths = std::collections::HashMap::new();
        for id in ["a", "b", "c", "d"] {
            let sub = dir.path().join(id);
            std::fs::create_dir_all(&sub).unwrap();
            let real = std::fs::canonicalize(&sub).unwrap();
            let real_str = real.to_string_lossy().into_owned();
            paths.insert(id, real_str.clone());
            s.upsert_repository(Repository {
                id: id.into(),
                name: id.into(),
                path: real_str.clone(),
                ..Default::default()
            })
            .unwrap();
            s.upsert_worktree(Worktree {
                id: id.into(),
                repo_id: id.into(),
                name: id.into(),
                path: real_str,
                is_main: true,
                shared_links: vec![SharedDirectoryLink {
                    relative_path: "node_modules".into(),
                    source_path: "/src".into(),
                    link_path: "/dst".into(),
                    kind: "symlink".into(),
                }],
                ..Default::default()
            })
            .unwrap();
        }
        for id in ["one", "two"] {
            s.upsert_thread(Thread {
                id: id.into(),
                repo_id: "a".into(),
                worktree_id: "a".into(),
                title: "Main".into(),
                provider: "codex".into(),
                ..Default::default()
            })
            .unwrap();
        }

        let project = FolderLink {
            repo_id: "a".into(),
            thread_id: String::new(),
            target_id: "b".into(),
        };
        let session = FolderLink {
            repo_id: "a".into(),
            thread_id: "one".into(),
            target_id: "c".into(),
        };
        s.change_folder(&project, false).unwrap();
        s.change_folder(&session, false).unwrap();
        assert!(s.change_folder(&project, false).is_err());
        assert!(s
            .change_folder(
                &FolderLink {
                    repo_id: "a".into(),
                    thread_id: String::new(),
                    target_id: "a".into()
                },
                false
            )
            .is_err());

        assert_eq!(s.thread_folders("one").unwrap(), vec![paths["b"].clone(), paths["c"].clone()]);
        assert_eq!(s.thread_folders("two").unwrap(), vec![paths["b"].clone()]);

        // Import conversation validation & persistence.
        let mut imp = Thread {
            id: "imported".into(),
            worktree_id: "a".into(),
            repo_id: "a".into(),
            title: "Imported".into(),
            provider: "claude_code".into(),
            ..Default::default()
        };
        let history = vec![
            HistoryMessage {
                role: "user".into(),
                text: "start".into(),
            },
            HistoryMessage {
                role: "assistant".into(),
                text: "answer".into(),
            },
        ];
        assert!(s.import_conversation(&mut imp, &history[..1]).is_err());
        s.import_conversation(&mut imp, &history).unwrap();
        assert_eq!(imp.turn_count, 1);
        let evs = s.list_thread_events("imported", 0, 10).unwrap();
        assert_eq!(evs.len(), 2);

        // Fork from imported assistant message creates child thread + DAG edge.
        let mut child = Thread {
            id: "forked_child".into(),
            worktree_id: "a".into(),
            repo_id: "a".into(),
            title: "Alt".into(),
            provider: "codex".into(),
            ..Default::default()
        };
        s.fork_conversation(&mut child, "imported", &evs[1].id)
            .unwrap();
        assert_eq!(child.turn_count, 1);
        assert_eq!(s.list_dag_edges("imported").unwrap().len(), 1);
        assert_eq!(s.fork_messages("forked_child").unwrap().len(), 2);

        // Permissions + SSH targets + Paired devices sanity.
        s.upsert_permission(PermissionRequest {
            id: "p1".into(),
            thread_id: "one".into(),
            worktree_id: "a".into(),
            node_id: "local".into(),
            action_kind: "shell".into(),
            title: "Run tests".into(),
            source: "native".into(),
            status: "pending".into(),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(s.count_pending_permissions().unwrap(), 1);
        s.upsert_ssh_target(SshTargetConfig {
            id: "ssh1".into(),
            name: "HK".into(),
            host: "hk".into(),
            hostname: "10.0.0.5".into(),
            user: "ubuntu".into(),
            port: 22,
            ..Default::default()
        })
        .unwrap();
        assert_eq!(s.list_ssh_targets().unwrap().len(), 1);
        s.save_device(&PairedDevice {
            id: "dev1".into(),
            name: "Phone".into(),
            digest: "d1".into(),
            fingerprint: "f1".into(),
            access: "control".into(),
        })
        .unwrap();
        assert_eq!(s.devices().unwrap().len(), 1);

        // SQLite v10 Bots & Global Memories CRUD.
        let bot = s
            .upsert_bot(BotConfig {
                id: "bot_scout".into(),
                name: "Scout".into(),
                description: "Daily repo health check".into(),
                icon: "compass".into(),
                system_prompt: "Inspect repos and summarize blockers.".into(),
                provider: "codex".into(),
                model: "gpt-5.3-codex".into(),
                policy: "auto".into(),
                enabled: true,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(s.list_bots().unwrap().len(), 1);
        assert_eq!(s.get_bot(&bot.id).unwrap().name, "Scout");
        assert!(s.delete_bot(&bot.id).unwrap());

        let gm = s
            .upsert_global_memory(GlobalMemoryEntry {
                id: "gm_1".into(),
                title: "Zero CGO Rust".into(),
                category: "preference".into(),
                content: "Always prefer zero-CGO pure Rust crates.".into(),
                pinned: true,
                source: "rover".into(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(s.list_global_memories().unwrap().len(), 1);
        assert!(s.delete_global_memory(&gm.id).unwrap());
    }

    #[test]
    fn upgrade_to_v11_preserves_existing_data_resets_raw_cli_and_supports_provider_instances() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("legacy_v8.sqlite");
        // Seed a legacy DB containing a thread stuck in raw_cli with an old pty_session_id.
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch(
                r#"
CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
CREATE TABLE kv_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE events (event_id INTEGER PRIMARY KEY AUTOINCREMENT, stream TEXT NOT NULL, method TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE repositories (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, default_branch TEXT NOT NULL DEFAULT 'main', remote_url TEXT NOT NULL DEFAULT '', added_at TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'git');
CREATE TABLE worktrees (id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, name TEXT NOT NULL, branch TEXT NOT NULL, base_branch TEXT NOT NULL DEFAULT '', path TEXT NOT NULL UNIQUE, target_id TEXT NOT NULL DEFAULT 'local', is_main INTEGER NOT NULL DEFAULT 0, shared_links_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'ready', created_at TEXT NOT NULL);
CREATE TABLE ssh_targets (id TEXT PRIMARY KEY, name TEXT NOT NULL, host TEXT NOT NULL, hostname TEXT NOT NULL, user_name TEXT NOT NULL, port INTEGER NOT NULL DEFAULT 22, identity_file TEXT NOT NULL DEFAULT '', proxy_jump TEXT NOT NULL DEFAULT '', control_master INTEGER NOT NULL DEFAULT 1, auto_bootstrap INTEGER NOT NULL DEFAULT 1, remote_bin_path TEXT NOT NULL DEFAULT '~/.prover/bin/proverd', source TEXT NOT NULL DEFAULT 'manual', updated_at TEXT NOT NULL);
CREATE TABLE pty_sessions (id TEXT PRIMARY KEY, worktree_id TEXT NOT NULL DEFAULT '', target_id TEXT NOT NULL DEFAULT 'local', title TEXT NOT NULL, shell TEXT NOT NULL, cwd TEXT NOT NULL, cols INTEGER NOT NULL, rows INTEGER NOT NULL, pid INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'running', exit_code INTEGER, created_at TEXT NOT NULL, exited_at TEXT NOT NULL DEFAULT '');
CREATE TABLE threads (id TEXT PRIMARY KEY, worktree_id TEXT NOT NULL, repo_id TEXT NOT NULL, target_id TEXT NOT NULL DEFAULT 'local', title TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'idle', view_mode TEXT NOT NULL DEFAULT 'chat', policy TEXT NOT NULL DEFAULT 'supervised', pty_session_id TEXT NOT NULL DEFAULT '', turn_count INTEGER NOT NULL DEFAULT 0, additions INTEGER NOT NULL DEFAULT 0, deletions INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, profile_id TEXT NOT NULL DEFAULT '', reasoning_effort TEXT NOT NULL DEFAULT '', codex_thread_id TEXT NOT NULL DEFAULT '', role_id TEXT NOT NULL DEFAULT '');
CREATE TABLE thread_events (id TEXT PRIMARY KEY, event_id INTEGER NOT NULL DEFAULT 0, thread_id TEXT NOT NULL, turn INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE permissions (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, worktree_id TEXT NOT NULL, node_id TEXT NOT NULL, action_kind TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', command TEXT NOT NULL DEFAULT '', file_path TEXT NOT NULL DEFAULT '', diff_preview TEXT NOT NULL DEFAULT '', tool_name TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT 'native', status TEXT NOT NULL DEFAULT 'pending', decision TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, resolved_at TEXT NOT NULL DEFAULT '');
CREATE TABLE checkpoints (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, worktree_id TEXT NOT NULL, turn INTEGER NOT NULL, ref TEXT NOT NULL, commit_sha TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', files_changed INTEGER NOT NULL DEFAULT 0, additions INTEGER NOT NULL DEFAULT 0, deletions INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE remote_listener (port INTEGER PRIMARY KEY CHECK(port BETWEEN 1 AND 65535));
CREATE TABLE paired_devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, digest TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL, access TEXT NOT NULL CHECK(access IN ('view','control')));
CREATE TABLE folder_links (repo_id TEXT NOT NULL, thread_id TEXT, target_id TEXT NOT NULL);
INSERT INTO schema_migrations VALUES (1,'initial_schema','2026-01-01T00:00:00Z'),(2,'add_thread_profile_id','2026-01-01T00:00:00Z'),(3,'paired_devices','2026-01-01T00:00:00Z'),(4,'thread_reasoning_effort','2026-01-01T00:00:00Z'),(5,'codex_thread_binding','2026-01-01T00:00:00Z'),(6,'workspace_kind','2026-01-01T00:00:00Z'),(7,'thread_role','2026-01-01T00:00:00Z'),(8,'folder_links','2026-01-01T00:00:00Z');
INSERT INTO repositories VALUES ('r1','PrismRover','/tmp/r1','main','','2026-01-01T00:00:00Z','git');
INSERT INTO threads (id,worktree_id,repo_id,title,provider,view_mode,pty_session_id,codex_thread_id,created_at,updated_at) VALUES ('th_raw','wt1','r1','Old Raw CLI','codex','raw_cli','pty_stale','codex_123','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
"#,
            )
            .unwrap();
        }

        let s = Store::open(&db_path).unwrap();
        // Verify legacy raw_cli thread was preserved AND migrated cleanly to chat with empty pty_session_id.
        let th = s.get_thread("th_raw").unwrap();
        assert_eq!(th.title, "Old Raw CLI");
        assert_eq!(th.codex_thread_id, "codex_123");
        assert_eq!(th.view_mode, "chat");
        assert_eq!(th.pty_session_id, "");
        assert_eq!(th.instance_id, "");
        assert_eq!(th.side_chat_parent_id, "");
        assert_eq!(th.adopted_source, "");

        // Verify ProviderInstance CRUD.
        let mut env = BTreeMap::new();
        env.insert("OPENAI_ORG_ID".into(), "org_work".into());
        let saved = s
            .upsert_provider_instance(ProviderInstance {
                id: "inst_codex_work".into(),
                driver: "codex".into(),
                name: "Work Codex".into(),
                enabled: true,
                accent_color: "#38BDF8".into(),
                binary_override: "/opt/homebrew/bin/codex".into(),
                config_home: "~/.codex-work".into(),
                env,
                default_model: "gpt-5.3-codex".into(),
                custom_models: vec!["gpt-5.3-codex".into()],
                ..Default::default()
            })
            .unwrap();
        assert_eq!(saved.name, "Work Codex");
        assert_eq!(s.list_provider_instances("codex").unwrap().len(), 1);
        assert_eq!(
            s.get_provider_instance("inst_codex_work").unwrap().config_home,
            "~/.codex-work"
        );
        assert!(s.delete_provider_instance("inst_codex_work").unwrap());
        assert!(s.list_provider_instances("").unwrap().is_empty());
    }
}
