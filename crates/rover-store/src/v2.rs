use crate::{bool_to_i64, now_utc, Store, StoreError, StoreResult};
use chrono::{Duration, Utc};
use rover_protocol::{
    BotConfig, DagEdge, GlobalMemoryEntry,
    OrchestratorTask, ProviderInstance, ProviderUsageBreakdown, RacingCandidate, RacingSession,
    RepoMemoryEntry, UsageAnalyticsResponse, UsageDimensionRow, UsageEntry, UsageSeriesPoint,
    UsageSummary, UsageTotals, VerificationCheckOutcome, VerificationReport,
};
use rusqlite::{params, params_from_iter, types::Value as SqlValue, OptionalExtension};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Default)]
pub struct UsageFilter {
    pub since: Option<String>,
    pub until: Option<String>,
    pub repo_id: Option<String>,
    pub thread_id: Option<String>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub source: Option<String>,
}

impl Store {
    // ========================================================================
    // Token / Cache / Cost Ledger
    // ========================================================================

    pub fn record_usage(&self, entry: &UsageEntry) -> StoreResult<()> {
        let created_at = if entry.created_at.is_empty() {
            now_utc()
        } else {
            entry.created_at.clone()
        };
        let source = if entry.source.trim().is_empty() {
            "turn"
        } else {
            entry.source.as_str()
        };
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO usage_ledger (
               id, thread_id, repo_id, provider, model, turn,
               input_tokens, cached_input_tokens, cache_creation_tokens,
               output_tokens, reasoning_tokens,
               estimated_cost_usd, reported_cost_usd,
               source, worktree_id, profile_id, instance_id, duration_ms, created_at
             )
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)",
            params![
                entry.id,
                entry.thread_id,
                entry.repo_id,
                entry.provider,
                entry.model,
                entry.turn,
                entry.input_tokens,
                entry.cached_input_tokens,
                entry.cache_creation_tokens,
                entry.output_tokens,
                entry.reasoning_tokens,
                entry.estimated_cost_usd,
                entry.reported_cost_usd,
                source,
                entry.worktree_id,
                entry.profile_id,
                entry.instance_id,
                entry.duration_ms,
                created_at
            ],
        )?;
        Ok(())
    }

    pub fn usage_summary_filtered(
        &self,
        filter: &UsageFilter,
        daily_budget_usd: Option<f64>,
    ) -> StoreResult<UsageSummary> {
        let conn = self.lock_read_conn();
        let (where_sql, args) = build_usage_where(filter, "");
        let eff_cost = eff_cost_sql("");
        let savings = cache_savings_sql("");
        let sql = format!(
            "SELECT
               provider,
               COALESCE(SUM(input_tokens), 0),
               COALESCE(SUM(cached_input_tokens), 0),
               COALESCE(SUM(cache_creation_tokens), 0),
               COALESCE(SUM(output_tokens), 0),
               COALESCE(SUM(reasoning_tokens), 0),
               COALESCE(SUM({eff_cost}), 0.0),
               COALESCE(SUM({savings}), 0.0),
               COUNT(1)
             FROM usage_ledger{where_sql}
             GROUP BY provider
             ORDER BY COALESCE(SUM({eff_cost}), 0.0) DESC, provider ASC"
        );
        let mut stmt = conn.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(args.iter()))?;
        let mut summary = UsageSummary {
            daily_budget_usd,
            ..Default::default()
        };
        let mut by_provider = Vec::new();
        while let Some(r) = rows.next()? {
            let provider: String = r.get(0)?;
            let input: i64 = r.get(1)?;
            let cached: i64 = r.get(2)?;
            let cache_creation: i64 = r.get(3)?;
            let output: i64 = r.get(4)?;
            let reasoning: i64 = r.get(5)?;
            let cost = sanitize_non_neg(r.get::<_, f64>(6)?);
            let row_savings = sanitize_non_neg(r.get::<_, f64>(7)?);
            let request_count: i64 = r.get(8)?;

            summary.total_input_tokens += input;
            summary.total_cached_input_tokens += cached;
            summary.total_cache_creation_tokens += cache_creation;
            summary.total_output_tokens += output;
            summary.total_reasoning_tokens += reasoning;
            summary.total_cost_usd += cost;
            summary.cache_savings_usd += row_savings;

            by_provider.push(ProviderUsageBreakdown {
                provider,
                input_tokens: input,
                cached_input_tokens: cached,
                cache_creation_tokens: cache_creation,
                output_tokens: output,
                reasoning_tokens: reasoning,
                cache_hit_rate: compute_cache_hit_rate(input, cached),
                estimated_cost_usd: cost,
                request_count,
            });
        }

        summary.cache_hit_rate =
            compute_cache_hit_rate(summary.total_input_tokens, summary.total_cached_input_tokens);
        summary.by_provider = by_provider;

        let today_filter = today_scope_filter(filter);
        let (today_where, today_args) = build_usage_where(&today_filter, "");
        let today_sql =
            format!("SELECT COALESCE(SUM({eff_cost}), 0.0) FROM usage_ledger{today_where}");
        let today_cost_usd = sanitize_non_neg(conn.query_row(
            &today_sql,
            params_from_iter(today_args.iter()),
            |r| r.get::<_, f64>(0),
        )?);
        summary.today_cost_usd = today_cost_usd;
        summary.budget_exceeded =
            daily_budget_usd.is_some_and(|b| b > 0.0 && today_cost_usd >= b);
        Ok(summary)
    }

    pub fn usage_summary(
        &self,
        since_iso: &str,
        daily_budget_usd: Option<f64>,
    ) -> StoreResult<UsageSummary> {
        let trimmed = since_iso.trim();
        let filter = UsageFilter {
            since: (!trimmed.is_empty()).then(|| trimmed.to_string()),
            ..Default::default()
        };
        self.usage_summary_filtered(&filter, daily_budget_usd)
    }

    pub fn usage_analytics(
        &self,
        range: &str,
        bucket: &str,
        filter: &UsageFilter,
        daily_budget_usd: Option<f64>,
    ) -> StoreResult<UsageAnalyticsResponse> {
        let (normalized_range, default_since) = resolve_analytics_range(range);
        let normalized_bucket = match bucket.trim() {
            "day" => "day",
            "week" => "week",
            "month" => "month",
            "quarter" => "quarter",
            _ => match normalized_range {
                "all" => "month",
                _ => "day",
            },
        };

        let mut effective_filter = filter.clone();
        if non_empty_trimmed(&effective_filter.since).is_none() {
            effective_filter.since = default_since;
        }

        // All charts share the same snapshot even while new turns append.
        let read = self.lock_read_conn();
        let conn = read.unchecked_transaction()?;
        let totals = query_usage_totals(&conn, &effective_filter)?;
        let today = query_usage_totals(&conn, &today_scope_filter(&effective_filter))?;

        let (where_sql, args) = build_usage_where(&effective_filter, "");
        let (u_where_sql, u_args) = build_usage_where(&effective_filter, "u");
        let eff_cost = eff_cost_sql("");
        let u_eff_cost = eff_cost_sql("u.");

        let bucket_expr = match normalized_bucket {
            "week" => "COALESCE(date(substr(created_at, 1, 10), '-' || ((CAST(strftime('%w', substr(created_at, 1, 10)) AS INTEGER) + 6) % 7) || ' days'), substr(created_at, 1, 10))",
            "month" => "substr(created_at, 1, 7)",
            "quarter" => "substr(created_at, 1, 4) || '-Q' || (1 + (CAST(substr(created_at, 6, 2) AS INTEGER)-1)/3)",
            _ => "substr(created_at, 1, 10)",
        };
        let series_sql = format!(
            "SELECT
               {bucket_expr} AS bkt,
               COALESCE(SUM(input_tokens), 0),
               COALESCE(SUM(cached_input_tokens), 0),
               COALESCE(SUM(output_tokens), 0),
               COALESCE(SUM(reasoning_tokens), 0),
               COALESCE(SUM({eff_cost}), 0.0),
               COUNT(1),
               COUNT(*) FILTER (WHERE reported_cost_usd IS NULL AND estimated_cost_usd <= 0)
             FROM usage_ledger{where_sql}
             GROUP BY bkt
             ORDER BY bkt ASC"
        );
        let mut series_stmt = conn.prepare(&series_sql)?;
        let series_rows = series_stmt.query_map(params_from_iter(args.iter()), |r| {
            let input_tokens: i64 = r.get(1)?;
            let cached_input_tokens: i64 = r.get(2)?;
            let output_tokens: i64 = r.get(3)?;
            let reasoning_tokens: i64 = r.get(4)?;
            Ok(UsageSeriesPoint {
                bucket: r.get(0)?,
                input_tokens,
                cached_input_tokens,
                output_tokens,
                reasoning_tokens,
                total_tokens: input_tokens.saturating_add(output_tokens),
                estimated_cost_usd: sanitize_non_neg(r.get::<_, f64>(5)?),
                request_count: r.get(6)?,
                unpriced_request_count: r.get(7)?,
            })
        })?;
        let mut series = Vec::new();
        for item in series_rows {
            series.push(item?);
        }

        let by_provider_sql = format!(
            "SELECT
               provider,
               CASE WHEN provider = '' THEN 'Unknown' ELSE provider END,
               '',
               COALESCE(SUM(input_tokens), 0),
               COALESCE(SUM(cached_input_tokens), 0),
               COALESCE(SUM(cache_creation_tokens), 0),
               COALESCE(SUM(output_tokens), 0),
               COALESCE(SUM(reasoning_tokens), 0),
               COALESCE(SUM({eff_cost}), 0.0),
               COUNT(1),
               COUNT(*) FILTER (WHERE reported_cost_usd IS NULL AND estimated_cost_usd <= 0)
             FROM usage_ledger{where_sql}
             GROUP BY provider
             ORDER BY COALESCE(SUM({eff_cost}), 0.0) DESC,
                      (COALESCE(SUM(input_tokens), 0) + COALESCE(SUM(output_tokens), 0)) DESC,
                      provider ASC"
        );
        let by_provider = query_dimension_rows(&conn, &by_provider_sql, &args)?;

        let by_model_sql = format!(
            "SELECT
               model,
               CASE WHEN model = '' THEN 'Unknown' ELSE model END,
               COALESCE(MAX(provider), ''),
               COALESCE(SUM(input_tokens), 0),
               COALESCE(SUM(cached_input_tokens), 0),
               COALESCE(SUM(cache_creation_tokens), 0),
               COALESCE(SUM(output_tokens), 0),
               COALESCE(SUM(reasoning_tokens), 0),
               COALESCE(SUM({eff_cost}), 0.0),
               COUNT(1),
               COUNT(*) FILTER (WHERE reported_cost_usd IS NULL AND estimated_cost_usd <= 0)
             FROM usage_ledger{where_sql}
             GROUP BY model
             ORDER BY COALESCE(SUM({eff_cost}), 0.0) DESC,
                      (COALESCE(SUM(input_tokens), 0) + COALESCE(SUM(output_tokens), 0)) DESC,
                      model ASC"
        );
        let by_model = query_dimension_rows(&conn, &by_model_sql, &args)?;

        let by_repo_sql = format!(
            "SELECT
               u.repo_id,
               COALESCE(NULLIF(MAX(r.name), ''), NULLIF(u.repo_id, ''), 'Unassigned'),
               '',
               COALESCE(SUM(u.input_tokens), 0),
               COALESCE(SUM(u.cached_input_tokens), 0),
               COALESCE(SUM(u.cache_creation_tokens), 0),
               COALESCE(SUM(u.output_tokens), 0),
               COALESCE(SUM(u.reasoning_tokens), 0),
               COALESCE(SUM({u_eff_cost}), 0.0),
               COUNT(1),
               COUNT(*) FILTER (WHERE u.reported_cost_usd IS NULL AND u.estimated_cost_usd <= 0)
             FROM usage_ledger u
             LEFT JOIN repositories r ON r.id = u.repo_id
             {u_where_sql}
             GROUP BY u.repo_id
             ORDER BY COALESCE(SUM({u_eff_cost}), 0.0) DESC,
                      (COALESCE(SUM(u.input_tokens), 0) + COALESCE(SUM(u.output_tokens), 0)) DESC,
                      u.repo_id ASC"
        );
        let by_repo = query_dimension_rows(&conn, &by_repo_sql, &u_args)?;

        let by_source_sql = format!(
            "SELECT
               COALESCE(NULLIF(source, ''), 'turn') AS src,
               COALESCE(NULLIF(source, ''), 'turn'),
               '',
               COALESCE(SUM(input_tokens), 0),
               COALESCE(SUM(cached_input_tokens), 0),
               COALESCE(SUM(cache_creation_tokens), 0),
               COALESCE(SUM(output_tokens), 0),
               COALESCE(SUM(reasoning_tokens), 0),
               COALESCE(SUM({eff_cost}), 0.0),
               COUNT(1),
               COUNT(*) FILTER (WHERE reported_cost_usd IS NULL AND estimated_cost_usd <= 0)
             FROM usage_ledger{where_sql}
             GROUP BY src
             ORDER BY COALESCE(SUM({eff_cost}), 0.0) DESC,
                      (COALESCE(SUM(input_tokens), 0) + COALESCE(SUM(output_tokens), 0)) DESC,
                      src ASC"
        );
        let by_source = query_dimension_rows(&conn, &by_source_sql, &args)?;

        let top_threads_sql = format!(
            "SELECT
               u.thread_id,
               COALESCE(NULLIF(MAX(t.title), ''), NULLIF(u.thread_id, ''), 'Untitled'),
               COALESCE(NULLIF(MAX(r.name), ''), MAX(u.repo_id), ''),
               COALESCE(SUM(u.input_tokens), 0),
               COALESCE(SUM(u.cached_input_tokens), 0),
               COALESCE(SUM(u.cache_creation_tokens), 0),
               COALESCE(SUM(u.output_tokens), 0),
               COALESCE(SUM(u.reasoning_tokens), 0),
               COALESCE(SUM({u_eff_cost}), 0.0),
               COUNT(1),
               COUNT(*) FILTER (WHERE u.reported_cost_usd IS NULL AND u.estimated_cost_usd <= 0)
             FROM usage_ledger u
             LEFT JOIN threads t ON t.id = u.thread_id
             LEFT JOIN repositories r ON r.id = COALESCE(NULLIF(u.repo_id, ''), t.repo_id)
             {u_where_sql}
             GROUP BY u.thread_id
             ORDER BY COALESCE(SUM({u_eff_cost}), 0.0) DESC,
                      (COALESCE(SUM(u.input_tokens), 0) + COALESCE(SUM(u.output_tokens), 0)) DESC,
                      u.thread_id ASC
             LIMIT 20"
        );
        let top_threads = query_dimension_rows(&conn, &top_threads_sql, &u_args)?;

        let budget_exceeded =
            daily_budget_usd.is_some_and(|b| b > 0.0 && today.estimated_cost_usd >= b);
        Ok(UsageAnalyticsResponse {
            range: normalized_range.to_string(),
            bucket: normalized_bucket.to_string(),
            totals,
            today,
            daily_budget_usd: daily_budget_usd.unwrap_or(0.0),
            budget_exceeded,
            series,
            by_provider,
            by_model,
            by_repo,
            by_source,
            top_threads,
        })
    }

    pub fn usage_entries(
        &self,
        filter: &UsageFilter,
        limit: usize,
        offset: usize,
    ) -> StoreResult<(Vec<UsageEntry>, i64)> {
        self.usage_entries_page(filter, limit, offset, "", None)
            .map(|(rows, total, _)| (rows, total))
    }

    /// Search before pagination, pin an append ceiling for multi-page exports.
    pub fn usage_entries_page(
        &self,
        filter: &UsageFilter,
        limit: usize,
        offset: usize,
        query: &str,
        through_row: Option<i64>,
    ) -> StoreResult<(Vec<UsageEntry>, i64, i64)> {
        let clamped_limit = limit.clamp(1, 500) as i64;
        let offset_i64 = offset as i64;
        let conn = self.lock_read_conn();
        let tx=conn.unchecked_transaction()?;
        let conn=&tx;
        let highest:i64=conn.query_row("SELECT COALESCE(MAX(rowid),0) FROM usage_ledger",[],|row| row.get(0))?;
        let ceiling=through_row.unwrap_or(highest).clamp(0,highest.max(0));
        let (mut where_sql, mut base_args) = build_usage_where(filter, "u");
        let joins = " LEFT JOIN threads t ON t.id = u.thread_id
            LEFT JOIN repositories r ON r.id = COALESCE(NULLIF(u.repo_id, ''), t.repo_id)";
        if where_sql.is_empty(){
            where_sql=" WHERE 1=1".into();
        }
        if through_row.is_some() {
            base_args.push(SqlValue::Integer(ceiling));
            where_sql.push_str(&format!(" AND u.rowid <= ?{}",base_args.len()));
        }
        let searching=!query.trim().is_empty();
        if searching {
            base_args.push(SqlValue::Text(query.trim().to_owned()));
            where_sql.push_str(&format!(
             " AND instr(lower(u.provider || ' ' || u.model || ' ' || COALESCE(r.name,'') || ' ' ||
                u.repo_id || ' ' || COALESCE(t.title,'') || ' ' || u.thread_id || ' ' || u.source),lower(?{})) > 0", base_args.len()
            ));
        }
        let count_joins=if searching {joins} else {""};
        let count_sql = format!("SELECT COUNT(1) FROM usage_ledger u{count_joins}{where_sql}");
        let total_count: i64 =
            conn.query_row(&count_sql, params_from_iter(base_args.iter()), |r| r.get(0))?;

        let mut query_args = base_args;
        let limit_idx = query_args.len() + 1;
        let offset_idx = query_args.len() + 2;
        query_args.push(SqlValue::Integer(clamped_limit));
        query_args.push(SqlValue::Integer(offset_i64));

        let rows_sql = format!(
            "SELECT
               u.id,
               u.thread_id,
               u.repo_id,
               u.provider,
               u.model,
               u.turn,
               u.input_tokens,
               u.cached_input_tokens,
               u.cache_creation_tokens,
               u.output_tokens,
               u.reasoning_tokens,
               u.estimated_cost_usd,
               u.reported_cost_usd,
               u.source,
               u.worktree_id,
               u.profile_id,
               u.instance_id,
               u.duration_ms,
               COALESCE(t.title, ''),
               COALESCE(r.name, ''),
               u.created_at
             FROM usage_ledger u {joins}
             {where_sql}
             ORDER BY u.created_at DESC, u.id DESC
             LIMIT ?{limit_idx} OFFSET ?{offset_idx}"
        );
        let mut stmt = conn.prepare(&rows_sql)?;
        let rows = stmt.query_map(params_from_iter(query_args.iter()), |r| {
            Ok(UsageEntry {
                id: r.get(0)?,
                thread_id: r.get(1)?,
                repo_id: r.get(2)?,
                provider: r.get(3)?,
                model: r.get(4)?,
                turn: r.get(5)?,
                input_tokens: r.get(6)?,
                cached_input_tokens: r.get(7)?,
                cache_creation_tokens: r.get(8)?,
                output_tokens: r.get(9)?,
                reasoning_tokens: r.get(10)?,
                estimated_cost_usd: r.get(11)?,
                reported_cost_usd: r.get(12)?,
                source: r.get(13)?,
                worktree_id: r.get(14)?,
                profile_id: r.get(15)?,
                instance_id: r.get(16)?,
                duration_ms: r.get(17)?,
                thread_title: r.get(18)?,
                repo_name: r.get(19)?,
                created_at: r.get(20)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok((out, total_count, ceiling))
    }

    // ========================================================================
    // Orchestrator Tasks (Bot/Role Home Kanban)
    // ========================================================================

    pub fn upsert_orchestrator_task(&self, task: OrchestratorTask) -> StoreResult<OrchestratorTask> {
        self.save_task_with_source(task).map(|(task,_)|task)
    }

    pub fn save_task_with_source(
        &self, mut task: OrchestratorTask,
    ) -> StoreResult<(OrchestratorTask, Option<i64>)> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        task.title = task.title.trim().to_owned();
        if task.id.is_empty() || task.id.len()>160 || task.id.trim()!=task.id || task.id.chars().any(char::is_control)
            || task.title.is_empty() || task.title.len()>1024 || task.summary.len()>16384
            || task.owner_id.len()>160 || task.external_ref.len()>4096 || task.number<0
            || !matches!(task.status.as_str(),"planned"|"in_progress"|"needs_you"|"closed") {
            return Err(StoreError::Invalid("Invalid task fields".into()));
        }
        let scope_error=||StoreError::Invalid("Task target is unavailable or belongs to another project".into());
        if !task.thread_id.is_empty() {
            let (repo,tree):(String,String)=tx.query_row(
                "SELECT repo_id,worktree_id FROM threads WHERE id=?1 AND lifecycle IN ('','active')",
                [&task.thread_id],|r| Ok((r.get(0)?,r.get(1)?))).optional()?.ok_or_else(scope_error)?;
            if (!task.repo_id.is_empty() && task.repo_id!=repo) ||
                (!task.worktree_id.is_empty() && task.worktree_id!=tree) {return Err(scope_error());}
            task.repo_id=repo;
            task.worktree_id=tree;
        }
        if !task.worktree_id.is_empty() {
            let repo:String=tx.query_row("SELECT repo_id FROM worktrees WHERE id=?1",
                [&task.worktree_id],|r|r.get(0)).optional()?.ok_or_else(scope_error)?;
            if !task.repo_id.is_empty() && task.repo_id!=repo {return Err(scope_error());}
            task.repo_id=repo;
        }
        if !task.repo_id.is_empty() && !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM repositories WHERE id=?1)",[&task.repo_id],|r|r.get::<_,bool>(0))? {
            return Err(scope_error());
        }
        let existing:Option<(String,String,String,i64)>=tx.query_row(
            "SELECT repo_id,owner_id,created_at,revision FROM orchestrator_tasks WHERE id=?1",
            [&task.id],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?))).optional()?;
        let changed=|| StoreError::Invalid("Task changed. Reload before saving.".into());
        task.updated_at=now_utc();
        task.created_at=match existing {
            Some((repo,owner,created,revision)) if task.revision==revision && repo==task.repo_id && owner==task.owner_id => created,
            None if task.revision==0=>task.updated_at.clone(),
            _=>return Err(changed()),
        };
        task.revision+=1;
        tx.execute(
            "INSERT INTO orchestrator_tasks (id,owner_id,number,title,status,thread_id,worktree_id,external_ref,created_at,updated_at,repo_id,summary,priority,revision)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
             ON CONFLICT(id) DO UPDATE SET
               title=excluded.title,status=excluded.status,thread_id=excluded.thread_id,
               worktree_id=excluded.worktree_id,external_ref=excluded.external_ref,
               number=excluded.number,updated_at=excluded.updated_at,summary=excluded.summary,
               priority=excluded.priority,revision=excluded.revision",
            params![task.id,task.owner_id,task.number,task.title,task.status,task.thread_id,
                task.worktree_id,task.external_ref,task.created_at,task.updated_at,task.repo_id,
                task.summary,task.priority,task.revision],
        )?;
        let group = crate::groups::from_task(&tx, &task.thread_id, &task.worktree_id, &task.external_ref)?;
        tx.commit()?;
        Ok((task, group))
    }

    pub fn list_orchestrator_tasks(&self, owner_id: &str) -> StoreResult<Vec<OrchestratorTask>> {
        self.filtered_tasks(owner_id,"","")
    }

    pub fn filtered_tasks(&self, owner_id: &str,repo_id:&str,status:&str) -> StoreResult<Vec<OrchestratorTask>> {
        let conn = self.lock_read_conn();
        let mut sql=String::from(
            "SELECT id,owner_id,number,title,status,thread_id,worktree_id,external_ref,
             created_at,updated_at,repo_id,summary,priority,revision FROM orchestrator_tasks WHERE 1=1");
        let mut args=Vec::new();
        for (field,value) in [("owner_id",owner_id),("repo_id",repo_id),("status",status)] {
            if !value.is_empty(){sql.push_str(&format!(" AND {field}=?"));args.push(value);}
        }
        sql.push_str(" ORDER BY updated_at DESC,id");
        let mut stmt=conn.prepare(&sql)?;
        let rows=stmt.query_map(params_from_iter(args),scan_orchestrator_task)?;
        Ok(rows.collect::<Result<Vec<_>,_>>()?)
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
        let conn = self.lock_read_conn();
        let mut out = Vec::new();
        if thread_id.is_empty() {
            let mut stmt = conn.prepare(
                "SELECT id, parent_thread_id, parent_turn, child_thread_id, checkpoint_id, label, created_at
                 FROM dag_edges
                 ORDER BY created_at ASC",
            )?;
            for item in stmt.query_map([], scan_dag_edge)? {
                out.push(item?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, parent_thread_id, parent_turn, child_thread_id, checkpoint_id, label, created_at
                 FROM dag_edges
                 WHERE parent_thread_id = ?1 OR child_thread_id = ?1
                 ORDER BY created_at ASC",
            )?;
            for item in stmt.query_map(params![thread_id], scan_dag_edge)? {
                out.push(item?);
            }
        }
        Ok(out)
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
            "INSERT INTO repo_memories (id, repo_id, category, title, content, path_globs_json, pinned, enabled, updated_at, file_name, revision)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(repo_id, id) DO UPDATE SET
               category = excluded.category,
               title = excluded.title,
               content = excluded.content,
               path_globs_json = excluded.path_globs_json,
               pinned = excluded.pinned,
               enabled = excluded.enabled,
               updated_at = excluded.updated_at, file_name = excluded.file_name, revision = excluded.revision",
            params![
                entry.id,
                entry.repo_id,
                entry.category,
                entry.title,
                entry.content,
                globs,
                bool_to_i64(entry.pinned),
                bool_to_i64(entry.enabled),
                entry.updated_at, entry.file_name, entry.revision
            ],
        )?;
        Ok(())
    }

    pub fn list_repo_memories(&self, repo_id: &str) -> StoreResult<Vec<RepoMemoryEntry>> {
        let conn = self.lock_read_conn();
        let mut out = Vec::new();
        if repo_id.is_empty() {
            let mut stmt = conn.prepare(
                "SELECT id, repo_id, category, title, content, path_globs_json, pinned, enabled, updated_at, file_name, revision
                 FROM repo_memories ORDER BY pinned DESC, updated_at DESC",
            )?;
            for item in stmt.query_map([], scan_repo_memory)? {
                out.push(item?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, repo_id, category, title, content, path_globs_json, pinned, enabled, updated_at, file_name, revision
                 FROM repo_memories WHERE repo_id = ?1 ORDER BY pinned DESC, updated_at DESC",
            )?;
            for item in stmt.query_map(params![repo_id], scan_repo_memory)? {
                out.push(item?);
            }
        }
        Ok(out)
    }

    pub fn delete_repo_memory(&self, repo_id: &str, id: &str) -> StoreResult<bool> {
        let conn = self.lock_conn();
        let n = conn.execute("DELETE FROM repo_memories WHERE repo_id = ?1 AND id = ?2", params![repo_id, id])?;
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
        let rows = conn.execute(
            "INSERT INTO racing_sessions (id, repo_id, prompt, status, winner_thread_id, candidates_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(id) DO UPDATE SET
               status = excluded.status,
               winner_thread_id = excluded.winner_thread_id,
               candidates_json = excluded.candidates_json
             WHERE racing_sessions.status!='adopted' OR
              (excluded.status='adopted' AND racing_sessions.winner_thread_id=excluded.winner_thread_id)",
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
        if rows!=1 {
            return Err(StoreError::Invalid("The selected candidate changed".into()));
        }
        Ok(())
    }

    pub fn get_racing_session(&self, id: &str) -> StoreResult<RacingSession> {
        read_race(&self.lock_conn(),id)
    }

    /// A delayed external score cannot overwrite a manual choice, a newer
    /// review or a changed list of candidates, or recreate a deleted race.
    pub fn save_racing_judgment(&self, expected: &RacingSession, judged: &RacingSession) -> StoreResult<()> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        if judged.id != expected.id || judged.status != "judged" ||
            matches!(expected.status.as_str(), "cancelled"|"adopted"|"preparing")
            || &read_race(&tx,&expected.id)? != expected {
            return Err(StoreError::Invalid("The review changed. Refresh the comparison.".into()));
        }
        tx.execute(
            "UPDATE racing_sessions SET status='judged', winner_thread_id=?2, candidates_json=?3 WHERE id=?1",
            params![judged.id,judged.winner_thread_id,serde_json::to_string(&judged.candidates)?])?;
        tx.commit()?;
        Ok(())
    }

    pub fn list_racing_sessions(&self, repo_id: &str) -> StoreResult<Vec<RacingSession>> {
        let conn = self.lock_read_conn();
        let mut out = Vec::new();
        if repo_id.is_empty() {
            let mut stmt = conn.prepare(
                "SELECT id, repo_id, prompt, status, winner_thread_id, candidates_json, created_at
                 FROM racing_sessions ORDER BY created_at DESC",
            )?;
            for item in stmt.query_map([], scan_racing_session)? {
                out.push(item?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, repo_id, prompt, status, winner_thread_id, candidates_json, created_at
                 FROM racing_sessions WHERE repo_id = ?1 ORDER BY created_at DESC",
            )?;
            for item in stmt.query_map(params![repo_id], scan_racing_session)? {
                out.push(item?);
            }
        }
        Ok(out)
    }

    /// A candidate is registered before its agent is started. Only check
    /// worktrees with a matching owner, never infer ownership from a branch name.
    pub fn race_for_candidate(&self, repo: &str, worktree: &str, thread: &str) -> StoreResult<Option<String>> {
        let conn = self.lock_conn();
        Ok(conn.query_row(
            "SELECT s.id FROM racing_sessions s, json_each(s.candidates_json) AS c
             WHERE s.repo_id=?1 AND s.status!='adopted'
               AND json_extract(c.value, '$.worktreeId')=?2 AND json_extract(c.value, '$.threadId')=?3
             ORDER BY s.created_at DESC LIMIT 1",
            params![repo, worktree, thread], |r| r.get(0),
        ).optional()?)
    }

    pub fn save_verification_report(&self, mut rep: VerificationReport) -> StoreResult<()> {
        if rep.created_at.is_empty() {
            rep.created_at = now_utc();
        }
        let checks = serde_json::to_string(&rep.checks)?;
        let conn = self.lock_conn();
        let count = conn.execute(
            "INSERT INTO verification_reports (id, worktree_id, thread_id, turn, passed, auto_fix_round, checks_json, created_at, candidate_revision)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(id) DO UPDATE SET
               passed = excluded.passed,
               auto_fix_round = excluded.auto_fix_round,
               checks_json = excluded.checks_json,
               candidate_revision = excluded.candidate_revision
             WHERE verification_reports.worktree_id=excluded.worktree_id
               AND verification_reports.thread_id=excluded.thread_id AND verification_reports.turn=excluded.turn",
            params![
                rep.id,
                rep.worktree_id,
                rep.thread_id,
                rep.turn,
                bool_to_i64(rep.passed),
                rep.auto_fix_round,
                checks,
                rep.created_at,
                rep.candidate_revision
            ],
        )?;
        if count != 1 {
            return Err(StoreError::Invalid("The verification subject changed".into()));
        }
        Ok(())
    }

    pub fn list_verification_reports(&self, thread_id: &str) -> StoreResult<Vec<VerificationReport>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, worktree_id, thread_id, turn, passed, auto_fix_round, checks_json, created_at, candidate_revision
             FROM verification_reports WHERE thread_id = ?1 ORDER BY created_at DESC, rowid DESC",
        )?;
        let rows = stmt.query_map(params![thread_id], |r| {
            let passed: i64 = r.get(4)?;
            let checks: String = r.get(6)?;
            Ok(VerificationReport {
                candidate_revision: r.get(8)?,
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

    /// Creation never replaces a row. Updating a memory requires the exact
    /// server timestamp the editor or tool observed, including after a delete.
    pub fn save_global_memory(
        &self,
        mut m: GlobalMemoryEntry,
        expected: Option<&str>,
    ) -> StoreResult<GlobalMemoryEntry> {
        if m.id.is_empty() || m.title.trim().is_empty() || m.content.trim().is_empty()
            || m.title.len() > 512 || m.category.len() > 96 || m.content.len() > 16 * 1024
            || m.title.contains(['\r', '\n']) || m.category.contains(['\r', '\n'])
        {
            return Err(StoreError::Invalid("invalid global memory".into()));
        }
        if m.category.is_empty() {
            m.category = "preference".to_string();
        }
        if m.source.is_empty() {
            m.source = "manual".to_string();
        }
        let conn = self.lock_conn();
        let mut timestamp = Utc::now();
        if let Some(previous) = expected {
            let prev = chrono::DateTime::parse_from_rfc3339(previous)
                .map_err(|_| StoreError::Invalid("invalid memory revision".into()))?;
            if prev >= timestamp {
                timestamp = prev.checked_add_signed(Duration::nanoseconds(1))
                    .ok_or_else(|| StoreError::Invalid("invalid memory revision".into()))?
                    .with_timezone(&Utc);
            }
        }
        m.updated_at = timestamp.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        // One SQL statement is the linearization point even with two
        // connections. An update never inserts a missing/deleted row.
        let sql = if expected.is_some() {
            "UPDATE global_memories SET title=?2,category=?3,content=?4,pinned=?5,
               source=?6,updated_at=?7 WHERE id=?1 AND updated_at=?8"
        } else {
            "INSERT INTO global_memories (id,title,category,content,pinned,source,updated_at)
             SELECT ?1,?2,?3,?4,?5,?6,?7 WHERE ?8 IS NULL ON CONFLICT(id) DO NOTHING"
        };
        let n = conn.execute(sql, params![m.id, m.title, m.category, m.content, bool_to_i64(m.pinned),
                                          m.source, m.updated_at, expected])?;
        if n != 1 {
            return Err(StoreError::Invalid("memory_changed".into()));
        }
        Ok(m)
    }

    pub fn list_global_memories(&self) -> StoreResult<Vec<GlobalMemoryEntry>> {
        self.global_memory_rows(-1)
    }

    /// Do not materialize unpinned personal notes on every model turn.
    pub fn pinned_global_memories(&self) -> StoreResult<Vec<GlobalMemoryEntry>> {
        self.global_memory_rows(6)
    }

    fn global_memory_rows(&self, pinned_limit: i64) -> StoreResult<Vec<GlobalMemoryEntry>> {
        let conn = self.lock_read_conn();
        let mut stmt = conn.prepare(
            "SELECT id, title, category, content, pinned, source, updated_at
             FROM global_memories WHERE ?1 < 0 OR pinned = 1 ORDER BY pinned DESC, updated_at DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map([pinned_limit], |r| {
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

    pub fn delete_global_memory(&self, id: &str, expected: &str) -> StoreResult<()> {
        if expected.is_empty() || self.lock_conn().execute(
            "DELETE FROM global_memories WHERE id=?1 AND updated_at=?2", params![id, expected],
        )? != 1 {
            return Err(StoreError::Invalid("memory_changed".into()));
        }
        Ok(())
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
        let expected = std::mem::replace(&mut inst.updated_at, now);
        let env_json = serde_json::to_string(&inst.env)?;
        let custom_models_json = serde_json::to_string(&inst.custom_models)?;
        let conn = self.lock_conn();
        let written = conn.execute(
            "INSERT INTO provider_instances (id, driver, name, enabled, accent_color, binary_override, config_home, env_json, api_profile_id, default_model, custom_models, created_at, updated_at)
             SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13
             WHERE ?14='' OR EXISTS(SELECT 1 FROM provider_instances WHERE id=?1 AND updated_at=?14)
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
               updated_at = excluded.updated_at
             WHERE provider_instances.updated_at=?14 AND provider_instances.driver=excluded.driver",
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
                expected,
            ],
        )?;
        if written != 1 {
            return Err(StoreError::Invalid("instance changed or deleted, reopen settings".into()));
        }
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
        let conn = self.lock_read_conn();
        let mut out = Vec::new();
        if driver.is_empty() {
            let mut stmt = conn.prepare(
                "SELECT id, driver, name, enabled, accent_color, binary_override, config_home, env_json, api_profile_id, default_model, custom_models, created_at, updated_at
                 FROM provider_instances
                 ORDER BY created_at ASC, name ASC",
            )?;
            for item in stmt.query_map([], scan_provider_instance)? {
                out.push(item?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, driver, name, enabled, accent_color, binary_override, config_home, env_json, api_profile_id, default_model, custom_models, created_at, updated_at
                 FROM provider_instances
                 WHERE driver = ?1
                 ORDER BY created_at ASC, name ASC",
            )?;
            for item in stmt.query_map(params![driver], scan_provider_instance)? {
                out.push(item?);
            }
        }
        Ok(out)
    }

    pub fn delete_provider_instance(&self, id: &str) -> StoreResult<bool> {
        self.delete_provider_instance_at(id, None)
    }

    pub fn delete_provider_instance_at(&self, id: &str, expected: Option<&str>) -> StoreResult<bool> {
        let conn = self.lock_conn();
        let n = conn.execute(
            "DELETE FROM provider_instances WHERE id=?1 AND (?2 IS NULL OR updated_at=?2)",
            params![id, expected],
        )?;
        if n == 0 && expected.is_some() {
            return Err(StoreError::Invalid("instance changed or deleted, reopen settings".into()));
        }
        Ok(n > 0)
    }
}

fn sanitize_non_neg(v: f64) -> f64 {
    if v.is_finite() && v > 0.0 {
        v
    } else {
        0.0
    }
}

fn compute_cache_hit_rate(input_tokens: i64, cached_input_tokens: i64) -> f64 {
    if input_tokens <= 0 || cached_input_tokens <= 0 {
        return 0.0;
    }
    ((cached_input_tokens as f64) / (input_tokens as f64)).clamp(0.0, 1.0)
}

fn is_yyyy_mm_dd(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b[0..4].iter().all(u8::is_ascii_digit)
        && b[5..7].iter().all(u8::is_ascii_digit)
        && b[8..10].iter().all(u8::is_ascii_digit)
}

fn non_empty_trimmed(opt: &Option<String>) -> Option<&str> {
    opt.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

fn today_utc_start() -> String {
    format!("{}T00:00:00.000000000Z", Utc::now().format("%Y-%m-%d"))
}

fn today_scope_filter(filter: &UsageFilter) -> UsageFilter {
    UsageFilter {
        since: Some(today_utc_start()),
        until: None,
        repo_id: filter.repo_id.clone(),
        thread_id: filter.thread_id.clone(),
        provider: None,
        model: None,
        source: None,
    }
}

pub fn resolve_analytics_range(range: &str) -> (&'static str, Option<String>) {
    let today = Utc::now().date_naive();
    match range.trim() {
        "today" => ("today", Some(format!("{}T00:00:00.000000000Z", today.format("%Y-%m-%d")))),
        "7d" => (
            "7d",
            Some(format!(
                "{}T00:00:00.000000000Z",
                (today - Duration::days(6)).format("%Y-%m-%d")
            )),
        ),
        "30d" => (
            "30d",
            Some(format!(
                "{}T00:00:00.000000000Z",
                (today - Duration::days(29)).format("%Y-%m-%d")
            )),
        ),
        "all" => ("all", None),
        _ => (
            "30d",
            Some(format!(
                "{}T00:00:00.000000000Z",
                (today - Duration::days(29)).format("%Y-%m-%d")
            )),
        ),
    }
}

fn eff_cost_sql(prefix: &str) -> String {
    format!(
        "CASE WHEN {prefix}reported_cost_usd IS NOT NULL AND {prefix}reported_cost_usd > 0.0 \
         THEN {prefix}reported_cost_usd ELSE {prefix}estimated_cost_usd END"
    )
}

fn cache_savings_sql(prefix: &str) -> String {
    let cost = eff_cost_sql(prefix);
    let out_mult = format!(
        "CASE WHEN lower({prefix}model) LIKE '%claude%' \
         OR lower({prefix}model) LIKE '%opus%' \
         OR lower({prefix}model) LIKE '%sonnet%' \
         OR lower({prefix}model) LIKE '%haiku%' \
         THEN 5.0 ELSE 4.0 END"
    );
    let weighted = format!(
        "(MAX({prefix}input_tokens - {prefix}cached_input_tokens, 0) \
         + 0.1 * MAX({prefix}cached_input_tokens, 0) \
         + ({out_mult}) * MAX({prefix}output_tokens, 0))"
    );
    format!(
        "CASE WHEN {prefix}cached_input_tokens > 0 AND ({cost}) > 0.0 AND {weighted} > 0.0 \
         THEN ({prefix}cached_input_tokens * 0.9 * ({cost})) / {weighted} \
         ELSE 0.0 END"
    )
}

fn build_usage_where(filter: &UsageFilter, table_alias: &str) -> (String, Vec<SqlValue>) {
    let prefix = if table_alias.is_empty() {
        String::new()
    } else {
        format!("{table_alias}.")
    };
    let mut clauses: Vec<String> = Vec::new();
    let mut args: Vec<SqlValue> = Vec::new();

    if let Some(since) = non_empty_trimmed(&filter.since) {
        args.push(SqlValue::Text(since.to_string()));
        clauses.push(format!("{prefix}created_at >= ?{}", args.len()));
    }
    if let Some(until) = non_empty_trimmed(&filter.until) {
        let bound = if is_yyyy_mm_dd(until) {
            format!("{until}T23:59:59Z")
        } else {
            until.to_string()
        };
        args.push(SqlValue::Text(bound));
        clauses.push(format!("{prefix}created_at <= ?{}", args.len()));
    }
    if let Some(repo_id) = non_empty_trimmed(&filter.repo_id) {
        args.push(SqlValue::Text(repo_id.to_string()));
        clauses.push(format!("{prefix}repo_id = ?{}", args.len()));
    }
    if let Some(thread_id) = non_empty_trimmed(&filter.thread_id) {
        args.push(SqlValue::Text(thread_id.to_string()));
        clauses.push(format!("{prefix}thread_id = ?{}", args.len()));
    }
    if let Some(provider) = non_empty_trimmed(&filter.provider) {
        args.push(SqlValue::Text(provider.to_string()));
        clauses.push(format!("{prefix}provider = ?{}", args.len()));
    }
    if let Some(model) = non_empty_trimmed(&filter.model) {
        args.push(SqlValue::Text(model.to_string()));
        clauses.push(format!("{prefix}model = ?{}", args.len()));
    }
    if let Some(source) = non_empty_trimmed(&filter.source) {
        args.push(SqlValue::Text(source.to_string()));
        clauses.push(format!("{prefix}source = ?{}", args.len()));
    }

    if clauses.is_empty() {
        (String::new(), args)
    } else {
        (format!(" WHERE {}", clauses.join(" AND ")), args)
    }
}

fn query_usage_totals(
    conn: &rusqlite::Connection,
    filter: &UsageFilter,
) -> StoreResult<UsageTotals> {
    let (where_sql, args) = build_usage_where(filter, "");
    let eff_cost = eff_cost_sql("");
    let savings = cache_savings_sql("");
    let sql = format!(
        "SELECT
           COALESCE(SUM(input_tokens), 0),
           COALESCE(SUM(cached_input_tokens), 0),
           COALESCE(SUM(cache_creation_tokens), 0),
           COALESCE(SUM(output_tokens), 0),
           COALESCE(SUM(reasoning_tokens), 0),
           COALESCE(SUM({eff_cost}), 0.0),
           COALESCE(SUM({savings}), 0.0),
           COUNT(1),
           COUNT(*) FILTER (WHERE reported_cost_usd IS NULL AND estimated_cost_usd <= 0)
         FROM usage_ledger{where_sql}"
    );
    conn.query_row(&sql, params_from_iter(args.iter()), |r| {
        let input_tokens: i64 = r.get(0)?;
        let cached_input_tokens: i64 = r.get(1)?;
        let cache_creation_tokens: i64 = r.get(2)?;
        let output_tokens: i64 = r.get(3)?;
        let reasoning_tokens: i64 = r.get(4)?;
        let estimated_cost_usd = sanitize_non_neg(r.get::<_, f64>(5)?);
        let cache_savings_usd = sanitize_non_neg(r.get::<_, f64>(6)?);
        let request_count: i64 = r.get(7)?;
        Ok(UsageTotals {
            input_tokens,
            cached_input_tokens,
            cache_creation_tokens,
            output_tokens,
            reasoning_tokens,
            total_tokens: input_tokens.saturating_add(output_tokens),
            cache_hit_rate: compute_cache_hit_rate(input_tokens, cached_input_tokens),
            estimated_cost_usd,
            cache_savings_usd,
            request_count,
            unpriced_request_count: r.get(8)?,
        })
    })
    .map_err(Into::into)
}

fn query_dimension_rows(
    conn: &rusqlite::Connection,
    sql: &str,
    args: &[SqlValue],
) -> StoreResult<Vec<UsageDimensionRow>> {
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map(params_from_iter(args.iter()), scan_dimension_row)?;
    let mut out = Vec::new();
    for item in rows {
        out.push(item?);
    }
    Ok(out)
}

fn scan_dimension_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<UsageDimensionRow> {
    let input_tokens: i64 = r.get(3)?;
    let cached_input_tokens: i64 = r.get(4)?;
    let cache_creation_tokens: i64 = r.get(5)?;
    let output_tokens: i64 = r.get(6)?;
    let reasoning_tokens: i64 = r.get(7)?;
    let estimated_cost_usd = sanitize_non_neg(r.get::<_, f64>(8)?);
    let request_count: i64 = r.get(9)?;
    Ok(UsageDimensionRow {
        key: r.get(0)?,
        label: r.get(1)?,
        secondary: r.get(2)?,
        input_tokens,
        cached_input_tokens,
        cache_creation_tokens,
        output_tokens,
        reasoning_tokens,
        total_tokens: input_tokens.saturating_add(output_tokens),
        cache_hit_rate: compute_cache_hit_rate(input_tokens, cached_input_tokens),
        estimated_cost_usd,
        request_count,
        unpriced_request_count: r.get(10)?,
    })
}

fn scan_orchestrator_task(r: &rusqlite::Row<'_>) -> rusqlite::Result<OrchestratorTask> {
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
        repo_id:r.get(10)?,
        summary:r.get(11)?,
        priority:r.get(12)?,
        revision:r.get(13)?,
    })
}

pub(crate) fn scan_dag_edge(r: &rusqlite::Row<'_>) -> rusqlite::Result<DagEdge> {
    Ok(DagEdge {
        id: r.get(0)?,
        parent_thread_id: r.get(1)?,
        parent_turn: r.get(2)?,
        child_thread_id: r.get(3)?,
        checkpoint_id: r.get(4)?,
        label: r.get(5)?,
        created_at: r.get(6)?,
    })
}

fn scan_repo_memory(r: &rusqlite::Row<'_>) -> rusqlite::Result<RepoMemoryEntry> {
    let globs_str: String = r.get(5)?;
    let pinned: i64 = r.get(6)?;
    let enabled: i64 = r.get(7)?;
    let paths = serde_json::from_str(&globs_str);
    let metadata_invalid = paths.is_err() || !matches!(enabled, 0 | 1) || !matches!(pinned, 0 | 1);
    Ok(RepoMemoryEntry {
        metadata_invalid,
        file_name: r.get(9)?,
        revision: r.get(10)?,
        id: r.get(0)?,
        repo_id: r.get(1)?,
        category: r.get(2)?,
        title: r.get(3)?,
        content: if metadata_invalid { String::new() } else { r.get(4)? },
        path_globs: paths.unwrap_or_default(),
        pinned: !metadata_invalid && pinned == 1,
        enabled: !metadata_invalid && enabled == 1,
        updated_at: r.get(8)?,
    })
}

fn read_race(conn:&rusqlite::Connection, id:&str) -> StoreResult<RacingSession> {
    conn.query_row(
        "SELECT id, repo_id, prompt, status, winner_thread_id, candidates_json, created_at
         FROM racing_sessions WHERE id = ?1",
        [id],scan_racing_session
    ).optional()?.ok_or(StoreError::NotFound)
}

fn scan_racing_session(r: &rusqlite::Row<'_>) -> rusqlite::Result<RacingSession> {
    let cands: String = r.get(5)?;
    Ok(RacingSession {
        id: r.get(0)?,
        repo_id: r.get(1)?,
        prompt: r.get(2)?,
        status: r.get(3)?,
        winner_thread_id: r.get(4)?,
        candidates: serde_json::from_str::<Vec<RacingCandidate>>(&cands)
            .map_err(|e|rusqlite::Error::FromSqlConversionFailure(5,rusqlite::types::Type::Text,Box::new(e)))?,
        created_at: r.get(6)?,
    })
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
    use rover_protocol::AutomationTrigger;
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

        // Verify v9..v16 tables work immediately on the upgraded DB.
        s.record_usage(&UsageEntry {
            id: "u1".into(),
            thread_id: "th_legacy".into(),
            repo_id: "r1".into(),
            provider: "codex".into(),
            model: "gpt-5-codex".into(),
            turn: 1,
            input_tokens: 10_000,
            cached_input_tokens: 7_500,
            cache_creation_tokens: 0,
            output_tokens: 1_200,
            reasoning_tokens: 300,
            estimated_cost_usd: 0.04,
            reported_cost_usd: None,
            source: "turn".into(),
            worktree_id: "wt1".into(),
            profile_id: String::new(),
            instance_id: String::new(),
            duration_ms: 1500,
            thread_title: String::new(),
            repo_name: String::new(),
            created_at: String::new(),
        })
        .unwrap();
        let summary = s.usage_summary("", Some(5.0)).unwrap();
        assert_eq!(summary.total_input_tokens, 10_000);
        assert_eq!(summary.total_reasoning_tokens, 300);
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
        assert_eq!(child.state_version, 1);
        assert!(s.fork_conversation(&mut child, "imported", &evs[1].id).is_err());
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
            .save_global_memory(GlobalMemoryEntry {
                id: "gm_1".into(),
                title: "Zero CGO Rust".into(),
                category: "preference".into(),
                content: "Always prefer zero-CGO pure Rust crates.".into(),
                pinned: true,
                source: "rover".into(),
                ..Default::default()
            }, None)
            .unwrap();
        assert_eq!(s.list_global_memories().unwrap().len(), 1);
        assert!(s.save_global_memory(gm.clone(), None).is_err());
        let mut draft = gm.clone();
        draft.content = "updated".into();
        let changed = s.save_global_memory(draft, Some(&gm.updated_at)).unwrap();
        assert!(s.delete_global_memory(&gm.id, &gm.updated_at).is_err());
        assert!(s.save_global_memory(gm.clone(), Some(&gm.updated_at)).is_err());
        assert_eq!(s.list_global_memories().unwrap()[0].content, "updated");
        s.delete_global_memory(&gm.id, &changed.updated_at).unwrap();
        assert!(s.save_global_memory(gm, Some(&changed.updated_at)).is_err());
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

    fn make_test_usage(id: &str, thread_id: &str, repo_id: &str, created_at: &str) -> UsageEntry {
        UsageEntry {
            id: id.into(),
            thread_id: thread_id.into(),
            repo_id: repo_id.into(),
            provider: "codex".into(),
            model: "gpt-5-codex".into(),
            turn: 1,
            input_tokens: 10_000,
            cached_input_tokens: 5_000,
            cache_creation_tokens: 0,
            output_tokens: 1_000,
            reasoning_tokens: 200,
            estimated_cost_usd: 0.05,
            reported_cost_usd: None,
            source: "turn".into(),
            worktree_id: "wt_1".into(),
            profile_id: "prof_1".into(),
            instance_id: "inst_1".into(),
            duration_ms: 850,
            thread_title: String::new(),
            repo_name: String::new(),
            created_at: created_at.into(),
        }
    }

    #[test]
    fn migration_v16_creates_backup_on_disk_adds_columns_indexes_and_read_pool() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("upgrade_v15_to_v16.sqlite");

        // Build a v15 database by applying migrations 1..=15 manually.
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);",
            )
            .unwrap();
            for m in crate::migrations::MIGRATIONS.iter().filter(|m| m.version <= 15) {
                conn.execute_batch(m.sql).unwrap();
                conn.execute(
                    "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, '2026-12-01T00:00:00Z')",
                    params![m.version, m.name],
                )
                .unwrap();
            }
            conn.execute(
                "INSERT INTO usage_ledger (id, thread_id, repo_id, provider, model, turn, input_tokens, cached_input_tokens, output_tokens, estimated_cost_usd, created_at)
                 VALUES ('legacy_u1', 'th_old', 'r1', 'codex', 'gpt-5-codex', 1, 4000, 1000, 500, 0.02, '2026-12-10T08:00:00Z')",
                [],
            )
            .unwrap();
        }

        // Open with Store -> applies v16, creates pre-usage-perf-v16 backup, initializes WAL read pool.
        let store = Store::open(&db_path).unwrap();

        let backups: Vec<String> = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(".pre-usage-perf-v16.") && name.ends_with(".bak"))
            .collect();
        assert_eq!(backups.len(), 1, "expected exactly one v16 backup file");

        // Verify all 9 composite indexes exist and read pool sees migrated schema.
        let conn = store.lock_read_conn();
        for idx in [
            "idx_usage_repo_created",
            "idx_usage_provider_model_created",
            "idx_usage_source_created",
            "idx_threads_repo",
            "idx_threads_status",
            "idx_threads_updated",
            "idx_permissions_thread_status",
            "idx_thread_events_thread_kind",
            "idx_verification_thread_created",
        ] {
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(1) FROM sqlite_master WHERE type = 'index' AND name = ?1",
                    params![idx],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(exists, 1, "missing index {idx}");
        }
        drop(conn);

        // Legacy v15 row reads cleanly via usage_entries with default v16 column values.
        let (rows, total) = store.usage_entries(&UsageFilter::default(), 20, 0).unwrap();
        assert_eq!(total, 1);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "legacy_u1");
        assert_eq!(rows[0].source, "turn");
        assert_eq!(rows[0].reasoning_tokens, 0);
        assert_eq!(rows[0].cache_creation_tokens, 0);
        assert_eq!(rows[0].reported_cost_usd, None);
        assert_eq!(rows[0].duration_ms, 0);
    }

    #[test]
    fn get_worktree_direct_query_maps_kind_capabilities_and_not_found() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().join("wt.sqlite")).unwrap();
        store
            .upsert_repository(Repository {
                id: "repo_git".into(),
                name: "git-repo".into(),
                path: "/tmp/git-repo".into(),
                kind: "git".into(),
                ..Default::default()
            })
            .unwrap();
        store
            .upsert_worktree(Worktree {
                id: "wt_main".into(),
                repo_id: "repo_git".into(),
                name: "main".into(),
                branch: "main".into(),
                path: "/tmp/git-repo".into(),
                is_main: true,
                ..Default::default()
            })
            .unwrap();
        store
            .upsert_worktree(Worktree {
                id: "wt_feat".into(),
                repo_id: "repo_git".into(),
                name: "feat".into(),
                branch: "feat/x".into(),
                path: "/tmp/git-repo-feat".into(),
                is_main: false,
                ..Default::default()
            })
            .unwrap();

        let main_wt = store.get_worktree("wt_main", true).unwrap();
        assert_eq!(main_wt.kind, "git");
        assert!(main_wt.capabilities.contains(&"terminal".to_string()));
        assert!(main_wt.capabilities.contains(&"git".to_string()));

        let feat_wt = store.get_worktree("wt_feat", false).unwrap();
        assert_eq!(feat_wt.kind, "worktree");
        assert!(!feat_wt.capabilities.contains(&"terminal".to_string()));
        assert!(feat_wt.capabilities.contains(&"worktree".to_string()));

        assert!(matches!(
            store.get_worktree("wt_missing", false),
            Err(StoreError::NotFound)
        ));
    }

    #[test]
    fn latest_failed_verifications_by_thread_returns_only_unresolved_latest_failures() {
        let store = Store::open_in_memory().unwrap();

        // Thread 1: failed earlier, then passed -> must NOT appear.
        store
            .save_verification_report(VerificationReport {
                candidate_revision: String::new(),
                id: "vr_t1_1".into(),
                worktree_id: "wt1".into(),
                thread_id: "t1".into(),
                turn: 1,
                passed: false,
                auto_fix_round: 0,
                checks: vec![],
                created_at: "2026-12-20T10:00:00Z".into(),
            })
            .unwrap();
        store
            .save_verification_report(VerificationReport {
                candidate_revision: String::new(),
                id: "vr_t1_2".into(),
                worktree_id: "wt1".into(),
                thread_id: "t1".into(),
                turn: 2,
                passed: true,
                auto_fix_round: 1,
                checks: vec![],
                created_at: "2026-12-20T11:00:00Z".into(),
            })
            .unwrap();

        // Thread 2: passed earlier, then failed -> latest failure MUST appear.
        store
            .save_verification_report(VerificationReport {
                candidate_revision: String::new(),
                id: "vr_t2_1".into(),
                worktree_id: "wt2".into(),
                thread_id: "t2".into(),
                turn: 1,
                passed: true,
                auto_fix_round: 0,
                checks: vec![],
                created_at: "2026-12-20T09:00:00Z".into(),
            })
            .unwrap();
        store
            .save_verification_report(VerificationReport {
                candidate_revision: String::new(),
                id: "vr_t2_2".into(),
                worktree_id: "wt2".into(),
                thread_id: "t2".into(),
                turn: 2,
                passed: false,
                auto_fix_round: 0,
                checks: vec![VerificationCheckOutcome {
                    name: "cargo test".into(),
                    command: "cargo test".into(),
                    passed: false,
                    exit_code: 1,
                    duration_ms: 420,
                    output_tail: "test failed".into(),
                }],
                created_at: "2026-12-20T12:00:00Z".into(),
            })
            .unwrap();

        // Thread 3: two failures at same timestamp -> deterministic id DESC tie-break picks vr_t3_b.
        store
            .save_verification_report(VerificationReport {
                candidate_revision: String::new(),
                id: "vr_t3_a".into(),
                worktree_id: "wt3".into(),
                thread_id: "t3".into(),
                turn: 1,
                passed: false,
                auto_fix_round: 0,
                checks: vec![],
                created_at: "2026-12-20T10:30:00Z".into(),
            })
            .unwrap();
        store
            .save_verification_report(VerificationReport {
                candidate_revision: String::new(),
                id: "vr_t3_b".into(),
                worktree_id: "wt3".into(),
                thread_id: "t3".into(),
                turn: 2,
                passed: false,
                auto_fix_round: 1,
                checks: vec![],
                created_at: "2026-12-20T10:30:00Z".into(),
            })
            .unwrap();

        let failed = store.latest_failed_verifications_by_thread().unwrap();
        assert_eq!(failed.len(), 2);
        assert_eq!(failed[0].id, "vr_t2_2");
        assert_eq!(failed[0].checks.len(), 1);
        assert_eq!(failed[1].id, "vr_t3_b");
    }

    #[test]
    fn prune_old_events_respects_both_retain_rows_and_retain_days() {
        let store = Store::open_in_memory().unwrap();
        let old_ts = (Utc::now() - Duration::days(30)).to_rfc3339();
        let fresh_ts = Utc::now().to_rfc3339();

        // Insert 6 old events followed by 2 fresh events (total = 8, event_id 1..=8).
        {
            let conn = store.lock_conn();
            for i in 1..=6 {
                conn.execute(
                    "INSERT INTO events (stream, method, payload, created_at) VALUES (?1, 'node.alert', '{}', ?2)",
                    params![format!("s:{i}"), old_ts],
                )
                .unwrap();
            }
            for i in 7..=8 {
                conn.execute(
                    "INSERT INTO events (stream, method, payload, created_at) VALUES (?1, 'node.alert', '{}', ?2)",
                    params![format!("s:{i}"), fresh_ts],
                )
                .unwrap();
            }
        }

        // retain_rows=10 > 8 total -> deletes 0 even though 6 rows are 30 days old.
        assert_eq!(store.prune_old_events(10, 7).unwrap(), 0);

        // retain_rows=4, retain_days=7 -> newest 4 are IDs 5..=8 (5 & 6 are old but protected by retain_rows);
        // IDs 1..=4 are beyond newest 4 AND older than 7 days -> deletes exactly 4 rows!
        assert_eq!(store.prune_old_events(4, 7).unwrap(), 4);
        let (remaining, _) = store.list_events_after(0, 100).unwrap();
        let ids: Vec<i64> = remaining.iter().map(|e| e.event_id).collect();
        assert_eq!(ids, vec![5, 6, 7, 8]);

        // retain_rows=1, retain_days=7 -> newest 1 is ID 8; ID 7 is fresh (protected by retain_days);
        // IDs 5 & 6 are old AND beyond newest 1 -> deletes 2 rows, leaving 7 & 8!
        assert_eq!(store.prune_old_events(1, 7).unwrap(), 2);
        let (remaining2, _) = store.list_events_after(0, 100).unwrap();
        let ids2: Vec<i64> = remaining2.iter().map(|e| e.event_id).collect();
        assert_eq!(ids2, vec![7, 8]);
    }

    #[test]
    fn usage_summary_filtered_isolates_daily_budget_from_all_time_spend() {
        let store = Store::open_in_memory().unwrap();
        let today_iso = format!("{}T09:00:00Z", Utc::now().format("%Y-%m-%d"));
        let yesterday_iso = format!(
            "{}T18:00:00Z",
            (Utc::now().date_naive() - Duration::days(1)).format("%Y-%m-%d")
        );

        // Yesterday: huge $12.00 spend on repo_a.
        let mut old_entry = make_test_usage("u_old", "th_1", "repo_a", &yesterday_iso);
        old_entry.estimated_cost_usd = 12.0;
        old_entry.provider = "anthropic".into();
        old_entry.model = "claude-sonnet-4".into();
        old_entry.cache_creation_tokens = 2_000;
        store.record_usage(&old_entry).unwrap();

        // Today: modest $1.50 spend on repo_a (reported_cost_usd overrides estimated_cost_usd).
        let mut today_entry = make_test_usage("u_today", "th_2", "repo_a", &today_iso);
        today_entry.estimated_cost_usd = 1.0;
        today_entry.reported_cost_usd = Some(1.5);
        today_entry.provider = "codex".into();
        today_entry.model = "gpt-5-codex".into();
        store.record_usage(&today_entry).unwrap();

        // Today: $4.00 spend on repo_b.
        let mut today_other = make_test_usage("u_today_b", "th_3", "repo_b", &today_iso);
        today_other.estimated_cost_usd = 4.0;
        today_other.provider = "codex".into();
        today_other.source = "bot".into();
        store.record_usage(&today_other).unwrap();

        // All-time global with $10 daily budget: total = $17.50, today = $5.50 -> NOT exceeded!
        let all_summary = store.usage_summary("", Some(10.0)).unwrap();
        assert!((all_summary.total_cost_usd - 17.5).abs() < 1e-6);
        assert!((all_summary.today_cost_usd - 5.5).abs() < 1e-6);
        assert!(!all_summary.budget_exceeded);
        assert_eq!(all_summary.total_cache_creation_tokens, 2_000);
        assert_eq!(all_summary.total_reasoning_tokens, 600);
        assert!(all_summary.cache_savings_usd > 0.0 && all_summary.cache_savings_usd.is_finite());
        assert_eq!(all_summary.by_provider.len(), 2);

        // Same data with $5 daily budget -> global today ($5.50) exceeds $5.00!
        let exceeded = store.usage_summary("", Some(5.0)).unwrap();
        assert!(exceeded.budget_exceeded);

        // Repo-filtered summary for repo_a with $5 daily budget:
        // repo_a all-time = $13.50, repo_a today = $1.50 -> NOT exceeded!
        let repo_a_summary = store
            .usage_summary_filtered(
                &UsageFilter {
                    repo_id: Some("repo_a".into()),
                    ..Default::default()
                },
                Some(5.0),
            )
            .unwrap();
        assert!((repo_a_summary.total_cost_usd - 13.5).abs() < 1e-6);
        assert!((repo_a_summary.today_cost_usd - 1.5).abs() < 1e-6);
        assert!(!repo_a_summary.budget_exceeded);
    }

    #[test]
    fn usage_distinguishes_missing_prices_from_a_reported_zero_and_keeps_paths_private() {
        let store = Store::open(":memory:").unwrap();
        let mut row = make_test_usage("unknown", "th", "repo", "2025-02-01T05:00:00Z");
        row.estimated_cost_usd = 0.0;
        row.reported_cost_usd = None;
        store.record_usage(&row).unwrap();
        row.id = "free".into();
        row.reported_cost_usd = Some(0.0);
        store.record_usage(&row).unwrap();
        row.id = "priced".into();
        row.estimated_cost_usd = 0.25;
        row.reported_cost_usd = None;
        store.record_usage(&row).unwrap();
        let report = store.usage_analytics("all", "day", &UsageFilter::default(), None).unwrap();
        assert_eq!(report.totals.request_count, 3);
        assert_eq!(report.totals.unpriced_request_count, 1);
        assert_eq!(report.totals.estimated_cost_usd, 0.25);
        assert_eq!(report.series[0].unpriced_request_count, 1);
        for dimension in [report.by_model, report.by_source, report.by_repo, report.by_provider, report.top_threads] {
            assert_eq!(dimension[0].unpriced_request_count, 1);
        }
    }

    #[test]
    fn usage_analytics_computes_breakdowns_series_buckets_and_entries_pagination() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().join("analytics.sqlite")).unwrap();

        store
            .upsert_repository(Repository {
                id: "repo_1".into(),
                name: "PrismRover".into(),
                path: "/tmp/prism".into(),
                ..Default::default()
            })
            .unwrap();
        store
            .upsert_repository(Repository {
                id: "repo_2".into(),
                name: "Sidecar".into(),
                path: "/tmp/sidecar".into(),
                ..Default::default()
            })
            .unwrap();
        store
            .upsert_thread(Thread {
                id: "th_alpha".into(),
                worktree_id: "wt_1".into(),
                repo_id: "repo_1".into(),
                title: "Refactor SQLite Analytics".into(),
                provider: "codex".into(),
                ..Default::default()
            })
            .unwrap();
        store
            .upsert_thread(Thread {
                id: "th_beta".into(),
                worktree_id: "wt_2".into(),
                repo_id: "repo_2".into(),
                title: "Audit Security Rules".into(),
                provider: "claude_code".into(),
                ..Default::default()
            })
            .unwrap();

        let today = Utc::now().date_naive();
        let d_today = format!("{}T10:00:00Z", today.format("%Y-%m-%d"));
        let d_2days = format!("{}T14:00:00Z", (today - Duration::days(2)).format("%Y-%m-%d"));
        let d_40days = format!(
            "{}T08:00:00Z",
            (today - Duration::days(40)).format("%Y-%m-%d")
        );

        let mut e1 = make_test_usage("u_1", "th_alpha", "repo_1", &d_today);
        e1.provider = "codex".into();
        e1.model = "gpt-5-codex".into();
        e1.source = "turn".into();
        e1.input_tokens = 20_000;
        e1.cached_input_tokens = 15_000;
        e1.output_tokens = 2_000;
        e1.reasoning_tokens = 500;
        e1.estimated_cost_usd = 0.20;
        store.record_usage(&e1).unwrap();

        let mut e2 = make_test_usage("u_2", "th_beta", "repo_2", &d_2days);
        e2.provider = "claude_code".into();
        e2.model = "claude-sonnet-4".into();
        e2.source = "compaction".into();
        e2.input_tokens = 10_000;
        e2.cached_input_tokens = 2_000;
        e2.cache_creation_tokens = 1_500;
        e2.output_tokens = 1_000;
        e2.reasoning_tokens = 0;
        e2.estimated_cost_usd = 0.50;
        store.record_usage(&e2).unwrap();

        let mut e3 = make_test_usage("u_3", "th_alpha", "repo_1", &d_40days);
        e3.provider = "codex".into();
        e3.model = "gpt-5-mini".into();
        e3.source = "bot".into();
        e3.input_tokens = 5_000;
        e3.cached_input_tokens = 0;
        e3.output_tokens = 500;
        e3.reasoning_tokens = 0;
        e3.estimated_cost_usd = 0.05;
        store.record_usage(&e3).unwrap();

        // 7d analytics excludes 40-day-old entry, keeps today + 2-days-ago.
        let a7 = store
            .usage_analytics("7d", "day", &UsageFilter::default(), Some(0.15))
            .unwrap();
        assert_eq!(a7.range, "7d");
        assert_eq!(a7.bucket, "day");
        assert_eq!(a7.totals.request_count, 2);
        assert_eq!(a7.totals.input_tokens, 30_000);
        assert_eq!(a7.totals.output_tokens, 3_000);
        assert_eq!(a7.totals.total_tokens, 33_000);
        assert_eq!(a7.totals.cache_creation_tokens, 1_500);
        assert_eq!(a7.totals.reasoning_tokens, 500);
        assert!((a7.totals.estimated_cost_usd - 0.70).abs() < 1e-6);
        assert!(a7.totals.cache_savings_usd > 0.0);
        assert_eq!(a7.today.request_count, 1);
        assert!((a7.today.estimated_cost_usd - 0.20).abs() < 1e-6);
        assert!((a7.daily_budget_usd - 0.15).abs() < 1e-6);
        assert!(a7.budget_exceeded);

        // Series sorted ascending by day.
        assert_eq!(a7.series.len(), 2);
        assert!(a7.series[0].bucket < a7.series[1].bucket);
        assert_eq!(a7.series[0].request_count, 1);
        assert_eq!(a7.series[1].request_count, 1);

        // 5-way breakdowns.
        assert_eq!(a7.by_provider.len(), 2);
        assert_eq!(a7.by_provider[0].key, "claude_code"); // $0.50 > $0.20
        assert_eq!(a7.by_provider[1].key, "codex");

        assert_eq!(a7.by_model.len(), 2);
        assert_eq!(a7.by_model[0].key, "claude-sonnet-4");
        assert_eq!(a7.by_model[0].secondary, "claude_code");

        assert_eq!(a7.by_repo.len(), 2);
        assert_eq!(a7.by_repo[0].key, "repo_2");
        assert_eq!(a7.by_repo[0].label, "Sidecar");
        assert!(a7.by_repo[0].secondary.is_empty());
        assert_eq!(a7.by_repo[1].label, "PrismRover");

        assert_eq!(a7.by_source.len(), 2);
        assert_eq!(a7.by_source[0].key, "compaction");
        assert_eq!(a7.by_source[1].key, "turn");

        assert_eq!(a7.top_threads.len(), 2);
        assert_eq!(a7.top_threads[0].key, "th_beta");
        assert_eq!(a7.top_threads[0].label, "Audit Security Rules");
        assert_eq!(a7.top_threads[0].secondary, "Sidecar");
        assert_eq!(a7.top_threads[1].label, "Refactor SQLite Analytics");
        assert_eq!(a7.top_threads[1].secondary, "PrismRover");

        // All-time with week & month buckets verify Monday ISO week alignment and YYYY-MM grouping.
        let mut mon_entry = make_test_usage("u_wed", "th_alpha", "repo_1", "2026-06-10T12:00:00Z"); // Wednesday
        mon_entry.estimated_cost_usd = 0.10;
        let mut sun_entry = make_test_usage("u_sun", "th_alpha", "repo_1", "2026-06-14T12:00:00Z"); // Sunday (same ISO week -> Mon 2026-06-08)
        sun_entry.estimated_cost_usd = 0.10;
        store.record_usage(&mon_entry).unwrap();
        store.record_usage(&sun_entry).unwrap();

        let week_resp = store
            .usage_analytics(
                "all",
                "week",
                &UsageFilter {
                    since: Some("2026-06-01T00:00:00Z".into()),
                    until: Some("2026-06-30".into()),
                    ..Default::default()
                },
                None,
            )
            .unwrap();
        assert_eq!(week_resp.series.len(), 1);
        assert_eq!(week_resp.series[0].bucket, "2026-06-08");
        assert_eq!(week_resp.series[0].request_count, 2);

        let month_resp = store
            .usage_analytics(
                "all",
                "month",
                &UsageFilter {
                    since: Some("2026-06-01T00:00:00Z".into()),
                    until: Some("2026-06-30".into()),
                    ..Default::default()
                },
                None,
            )
            .unwrap();
        assert_eq!(month_resp.series.len(), 1);
        assert_eq!(month_resp.series[0].bucket, "2026-06");
        let quarter_resp=store.usage_analytics("all","quarter",&UsageFilter{
            since:Some("2026-06-01".into()),until:Some("2026-06-30".into()),..Default::default()
        },None).unwrap();
        assert_eq!(quarter_resp.series[0].bucket,"2026-Q2");
        assert_eq!(quarter_resp.series[0].request_count,2);
        let (one,_,through)=store.usage_entries_page(&UsageFilter::default(),1,0,"",None).unwrap();
        let query=one[0].provider.to_ascii_uppercase();
        let (found,count,_)=store.usage_entries_page(&UsageFilter::default(),1,0,&query,Some(through)).unwrap();
        assert!(!found.is_empty() && count>0);
        assert_eq!(found[0].id,one[0].id);
        assert_eq!(store.usage_entries_page(&UsageFilter::default(),100,0,"%",None).unwrap().1,0);
        assert_eq!(store.usage_entries_page(&UsageFilter::default(),100,0,"",Some(0)).unwrap().1,0);

        // usage_entries pagination + joined thread_title & repo_name + limit clamping.
        let (page1, total) = store.usage_entries(&UsageFilter::default(), 2, 0).unwrap();
        assert_eq!(total, 5);
        assert_eq!(page1.len(), 2);
        assert_eq!(page1[0].id, "u_1");
        assert_eq!(page1[0].thread_title, "Refactor SQLite Analytics");
        assert_eq!(page1[0].repo_name, "PrismRover");
        assert_eq!(page1[1].id, "u_2");
        assert_eq!(page1[1].thread_title, "Audit Security Rules");
        assert_eq!(page1[1].repo_name, "Sidecar");

        // Clamping limit=0 -> 1.
        let (clamped, total2) = store.usage_entries(&UsageFilter::default(), 0, 2).unwrap();
        assert_eq!(total2, 5);
        assert_eq!(clamped.len(), 1);
        assert_eq!(clamped[0].id, "u_3");

        // Filter by source + provider.
        let (filtered_entries, filtered_total) = store
            .usage_entries(
                &UsageFilter {
                    provider: Some("codex".into()),
                    source: Some("bot".into()),
                    ..Default::default()
                },
                50,
                0,
            )
            .unwrap();
        assert_eq!(filtered_total, 1);
        assert_eq!(filtered_entries.len(), 1);
        assert_eq!(filtered_entries[0].id, "u_3");
    }

    #[test]
    fn split_sql_branches_return_filtered_and_unfiltered_rows_accurately() {
        let store = Store::open_in_memory().unwrap();
        store
            .upsert_orchestrator_task(OrchestratorTask {
                id: "tk_1".into(),
                owner_id: "bot_a".into(),
                number: 1,
                title: "A1".into(),
                status: "planned".into(),
                thread_id: String::new(),
                worktree_id: String::new(),
                external_ref: String::new(),
                ..Default::default()
            })
            .unwrap();
        store
            .upsert_orchestrator_task(OrchestratorTask {
                id: "tk_2".into(),
                owner_id: "bot_b".into(),
                number: 2,
                title: "B1".into(),
                status: "in_progress".into(),
                thread_id: String::new(),
                worktree_id: String::new(),
                external_ref: String::new(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(store.list_orchestrator_tasks("").unwrap().len(), 2);
        assert_eq!(store.list_orchestrator_tasks("bot_a").unwrap().len(), 1);

        store
            .add_dag_edge(DagEdge {
                id: "e1".into(),
                parent_thread_id: "p1".into(),
                parent_turn: 1,
                child_thread_id: "c1".into(),
                checkpoint_id: String::new(),
                label: "fork".into(),
                created_at: String::new(),
            })
            .unwrap();
        store
            .add_dag_edge(DagEdge {
                id: "e2".into(),
                parent_thread_id: "p2".into(),
                parent_turn: 1,
                child_thread_id: "c2".into(),
                checkpoint_id: String::new(),
                label: "fork".into(),
                created_at: String::new(),
            })
            .unwrap();
        assert_eq!(store.list_dag_edges("").unwrap().len(), 2);
        assert_eq!(store.list_dag_edges("p1").unwrap().len(), 1);
        assert_eq!(store.list_dag_edges("c2").unwrap().len(), 1);

        store
            .upsert_automation_trigger(&AutomationTrigger {
                id: "tr_1".into(),
                owner_id: "bot_a".into(),
                name: "Nightly".into(),
                trigger_kind: "cron".into(),
                schedule_or_pattern: "0 0 * * *".into(),
                prompt: "check".into(),
                enabled: true,
                max_budget_usd: None,
                last_run_at: String::new(),
                last_status: String::new(),
                ..Default::default()
            })
            .unwrap();
        store
            .upsert_automation_trigger(&AutomationTrigger {
                id: "tr_2".into(),
                owner_id: "bot_b".into(),
                name: "OnPush".into(),
                trigger_kind: "git_hook".into(),
                schedule_or_pattern: "post-commit".into(),
                prompt: "lint".into(),
                enabled: true,
                max_budget_usd: None,
                last_run_at: String::new(),
                last_status: String::new(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(store.list_automation_triggers("").unwrap().len(), 2);
        assert_eq!(store.list_automation_triggers("bot_b").unwrap().len(), 1);
        let mut delivered = store.list_automation_triggers("bot_b").unwrap().remove(0);
        let mut current = delivered.clone();
        assert!(!current.revision.is_empty());
        assert!(store.claim_trigger(&current).is_ok());
        assert!(store.pause_trigger(&current.id,"stale").is_err());
        store.pause_trigger(&current.id,&current.revision).unwrap();
        assert!(store.claim_trigger(&current).is_err());
        delivered.last_status = "accepted".into();
        assert!(!store.record_trigger_delivery(&delivered).unwrap());
        current=store.list_automation_triggers("bot_b").unwrap().remove(0);
        assert!(!current.enabled);
        assert!(store.save_automation_trigger(&current,Some(&delivered.revision)).is_err());
        current.enabled=true;
        current.thread_id = "new_target".into();
        current=store.save_automation_trigger(&current,Some(&current.revision)).unwrap();
        assert!(store.claim_trigger(&current).is_ok());
        assert!(!store.record_trigger_delivery(&delivered).unwrap());
        assert!(!store.delete_automation_trigger(&current.id,&delivered.revision).unwrap());
        assert!(store.delete_automation_trigger(&current.id,&current.revision).unwrap());
        assert!(store.claim_trigger(&current).is_err());
        assert!(!store.record_trigger_delivery(&delivered).unwrap());
        assert!(store.list_automation_triggers("bot_b").unwrap().is_empty());
    }

    #[test]
    fn wal_read_pool_supports_concurrent_reads_and_writes_on_disk() {
        let dir = tempfile::tempdir().unwrap();
        let store = std::sync::Arc::new(Store::open(dir.path().join("wal_pool.sqlite")).unwrap());
        let today_iso = format!("{}T10:00:00Z", Utc::now().format("%Y-%m-%d"));
        store
            .record_usage(&make_test_usage("seed_1", "th_seed", "repo_seed", &today_iso))
            .unwrap();

        std::thread::scope(|s| {
            let st_w = store.clone();
            let ts = today_iso.clone();
            s.spawn(move || {
                for i in 0..20 {
                    st_w.record_usage(&make_test_usage(
                        &format!("u_conc_{i}"),
                        "th_seed",
                        "repo_seed",
                        &ts,
                    ))
                    .unwrap();
                }
            });
            for _ in 0..4 {
                let st_r = store.clone();
                s.spawn(move || {
                    for _ in 0..15 {
                        let resp = st_r
                            .usage_analytics("today", "day", &UsageFilter::default(), Some(10.0))
                            .unwrap();
                        assert!(resp.totals.request_count >= 1);
                    }
                });
            }
        });

        let (rows, total) = store.usage_entries(&UsageFilter::default(), 50, 0).unwrap();
        assert_eq!(total, 21);
        assert_eq!(rows.len(), 21);
    }
}
