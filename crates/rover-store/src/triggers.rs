//! Persistent definitions and checkout admission for automation triggers.
use crate::{bool_to_i64, Store, StoreError, StoreResult};
use rover_protocol::AutomationTrigger;
use rusqlite::{params, OptionalExtension};

const COLUMNS: &str = "id, owner_id, name, trigger_kind, schedule_or_pattern, prompt, enabled, max_budget_usd, last_run_at, last_status,
                        repo_id, worktree_id, provider, mode, missed_policy, target_status, thread_id, profile_id, model, revision, instance_id, reasoning_effort, receiver_digest, source_cursor, next_due, created_at";

fn scan_automation_trigger(r: &rusqlite::Row<'_>) -> rusqlite::Result<AutomationTrigger> {
    let enabled: i64 = r.get(6)?;
    // Older hosts persisted a USD limit without enforcing it. Project the
    // rule as blocked, keeping the original row and amount for owner review.
    let max_budget_usd: Option<String> = r.get(7)?;
    let budget_blocked = max_budget_usd.is_some();
    Ok(AutomationTrigger {
        revision: r.get(19)?,
        instance_id: r.get(20)?,
        reasoning_effort: r.get(21)?,
        receiver_digest: r.get(22)?,
        source_cursor: r.get(23)?,
        next_due: r.get(24)?,
        created_at: r.get(25)?,
        id: r.get(0)?,
        owner_id: r.get(1)?,
        name: r.get(2)?,
        trigger_kind: r.get(3)?,
        schedule_or_pattern: r.get(4)?,
        prompt: r.get(5)?,
        enabled: enabled == 1 && !budget_blocked,
        max_budget_usd,
        last_run_at: r.get(8)?,
        last_status: r.get(9)?,
        repo_id: r.get(10)?,
        worktree_id: r.get(11)?,
        provider: r.get(12)?,
        mode: r.get(13)?,
        missed_policy: r.get(14)?,
        target_status: if budget_blocked {
            "requiresBinding".into()
        } else {
            r.get(15)?
        },
        thread_id: r.get(16)?,
        profile_id: r.get(17)?,
        model: r.get(18)?,
    })
}

impl Store {
    // ========================================================================
    // Automation Triggers
    // ========================================================================

    pub fn upsert_automation_trigger(&self, trigger: &AutomationTrigger) -> StoreResult<()> {
        self.save_automation_trigger(trigger, None).map(|_| ())
    }

    fn lock_triggers(&self) -> StoreResult<std::sync::MutexGuard<'_, ()>> {
        self.trigger_admission
            .lock()
            .map_err(|_| StoreError::Invalid("trigger state unavailable".into()))
    }

    pub fn claim_trigger<'a>(
        &'a self,
        trigger: &AutomationTrigger,
    ) -> StoreResult<std::sync::MutexGuard<'a, ()>> {
        let guard = self.lock_triggers()?;
        let active:bool=self.lock_conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM automation_triggers WHERE id=?1 AND revision=?2 AND enabled=1 AND max_budget_usd IS NULL AND target_status='bound')",
            params![trigger.id,trigger.revision],|r|r.get(0))?;
        if !active || trigger.revision.is_empty() {
            return Err(StoreError::Invalid("trigger disabled or changed".into()));
        }
        Ok(guard)
    }

    pub fn pause_trigger(&self, id: &str, expected: &str) -> StoreResult<()> {
        let _guard = self.lock_triggers()?;
        if expected.is_empty()
            || self.lock_conn().execute(
                "UPDATE automation_triggers SET enabled=0,revision=lower(hex(randomblob(16)))
             WHERE id=?1 AND revision=?2 AND enabled=1",
                params![id, expected],
            )? != 1
        {
            return Err(StoreError::Invalid(
                "trigger changed. Refresh and retry".into(),
            ));
        }
        Ok(())
    }

    pub fn save_automation_trigger(
        &self,
        trigger: &AutomationTrigger,
        expected: Option<&str>,
    ) -> StoreResult<AutomationTrigger> {
        if trigger.enabled && trigger.max_budget_usd.is_some() {
            return Err(StoreError::Invalid("unsupported trigger budget".into()));
        }
        let _guard = self.lock_triggers()?;
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if let Some(expected) = expected {
            let saved: String = tx.query_row(
                "SELECT COALESCE((SELECT revision FROM automation_triggers WHERE id=?1),'')",
                params![trigger.id],
                |r| r.get(0),
            )?;
            if expected != saved {
                return Err(StoreError::Invalid(
                    "trigger changed. Refresh and retry".into(),
                ));
            }
        }
        let mode = if trigger.mode.trim().is_empty() {
            "reuse"
        } else {
            trigger.mode.trim()
        };
        let missed_policy = if trigger.missed_policy.trim().is_empty() {
            "skip"
        } else {
            trigger.missed_policy.trim()
        };
        let target_status = if trigger.target_status.trim().is_empty() {
            "bound"
        } else {
            trigger.target_status.trim()
        };
        let saved=tx.query_row(
            &format!("INSERT INTO automation_triggers
               (id, owner_id, name, trigger_kind, schedule_or_pattern, prompt, enabled, max_budget_usd, last_run_at, last_status,
                repo_id, worktree_id, provider, mode, missed_policy, target_status, thread_id, profile_id, model, revision, instance_id, reasoning_effort, receiver_digest, source_cursor, next_due, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, lower(hex(randomblob(16))), ?20, ?21, ?22, ?23, ?24, ?25)
             ON CONFLICT(id) DO UPDATE SET
               owner_id = excluded.owner_id,
               name = excluded.name,
               trigger_kind = excluded.trigger_kind,
               schedule_or_pattern = excluded.schedule_or_pattern,
               prompt = excluded.prompt,
               enabled = excluded.enabled,
               max_budget_usd = excluded.max_budget_usd,
               instance_id = excluded.instance_id,
               reasoning_effort = excluded.reasoning_effort,
               receiver_digest = excluded.receiver_digest,
               source_cursor = excluded.source_cursor,
               next_due = excluded.next_due,
               repo_id = excluded.repo_id,
               worktree_id = excluded.worktree_id,
               provider = excluded.provider,
               mode = excluded.mode,
               missed_policy = excluded.missed_policy,
               target_status = excluded.target_status,
               thread_id = excluded.thread_id,
               profile_id = excluded.profile_id,
               model = excluded.model,
               revision = excluded.revision
             RETURNING {COLUMNS}"),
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
                trigger.last_status,
                trigger.repo_id,
                trigger.worktree_id,
                trigger.provider,
                mode,
                missed_policy,
                target_status,
                trigger.thread_id,
                trigger.profile_id,
                trigger.model,
                trigger.instance_id,
                trigger.reasoning_effort,
                trigger.receiver_digest,
                trigger.source_cursor,
                trigger.next_due,
                trigger.created_at,
            ],
            scan_automation_trigger,
        )?;
        tx.commit()?;
        Ok(saved)
    }

    pub fn automation_trigger(&self, id: &str) -> StoreResult<AutomationTrigger> {
        self.lock_read_conn()
            .query_row(
                &format!("SELECT {COLUMNS} FROM automation_triggers WHERE id=?1"),
                [id],
                scan_automation_trigger,
            )
            .optional()?
            .ok_or(StoreError::NotFound)
    }

    pub fn list_automation_triggers(&self, owner_id: &str) -> StoreResult<Vec<AutomationTrigger>> {
        let conn = self.lock_read_conn();
        let mut stmt = conn.prepare_cached(&format!(
            "SELECT {COLUMNS} FROM automation_triggers
             WHERE ?1='' OR owner_id=?1 OR repo_id=?1 ORDER BY name, id"
        ))?;
        let rows = stmt.query_map([owner_id], scan_automation_trigger)?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Persist consumption before dispatch. A restart or duplicate scheduler
    /// tick must not redeliver a nominal instant or changed file generation.
    pub fn advance_trigger(
        &self,
        t: &AutomationTrigger,
        next: i64,
        cursor: &str,
    ) -> StoreResult<bool> {
        let _guard = self.lock_triggers()?;
        if t.revision.is_empty() || (t.next_due == next && t.source_cursor == cursor) {
            return Ok(false);
        }
        Ok(self.lock_conn().execute(
            "UPDATE automation_triggers SET next_due=?1,source_cursor=?2
             WHERE id=?3 AND revision=?4 AND enabled=1 AND max_budget_usd IS NULL AND target_status='bound' AND next_due=?5 AND source_cursor=?6",
             params![next,cursor,t.id,t.revision,t.next_due,t.source_cursor])?==1)
    }

    /// An in-flight callback must never recreate a deleted trigger, overwrite an
    /// edited target, or re-enable a schedule a user just paused.
    pub fn record_trigger_delivery(&self, t: &AutomationTrigger) -> StoreResult<bool> {
        let _guard = self.lock_triggers()?;
        let changed = self.lock_conn().execute(
            "UPDATE automation_triggers SET last_run_at = ?1, last_status = ?2,
                  target_status = ?3, enabled = CASE WHEN ?3 = 'requiresBinding' THEN 0 ELSE enabled END,
                  revision = CASE WHEN ?3 = 'requiresBinding' THEN lower(hex(randomblob(16))) ELSE revision END
             WHERE id = ?4 AND owner_id = ?5 AND repo_id = ?6 AND worktree_id = ?7
               AND thread_id = ?8 AND mode = ?9 AND provider = ?10 AND profile_id = ?11 AND model = ?12
               AND trigger_kind = ?13 AND schedule_or_pattern = ?14 AND prompt = ?15
               AND target_status != 'requiresBinding' AND revision=?16 AND enabled=1",
            params![t.last_run_at, t.last_status, t.target_status, t.id, t.owner_id, t.repo_id,
                t.worktree_id, t.thread_id, t.mode, t.provider, t.profile_id, t.model,
                t.trigger_kind, t.schedule_or_pattern, t.prompt, t.revision],
        )?;
        Ok(changed == 1)
    }

    pub fn delete_automation_trigger(&self, id: &str, revision: &str) -> StoreResult<bool> {
        let _guard = self.lock_triggers()?;
        let conn = self.lock_conn();
        let n = conn.execute(
            "DELETE FROM automation_triggers WHERE id = ?1 AND revision=?2 AND revision!=''",
            params![id, revision],
        )?;
        Ok(n > 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rover_protocol::BotConfig;

    #[test]
    fn an_old_currency_limit_blocks_automatic_runs_including_same_revision_claims() {
        let s = Store::open_in_memory().unwrap();
        let before = s
            .save_automation_trigger(
                &AutomationTrigger {
                    id: "blocked".into(),
                    name: "Review the legacy budget".into(),
                    trigger_kind: "webhook".into(),
                    enabled: true,
                    ..Default::default()
                },
                Some(""),
            )
            .unwrap();
        // A previous installation stored the requested limit, but never
        // accounted for provider-specific spend. Keep it for the host to review.
        s.lock_conn()
            .execute(
                "UPDATE automation_triggers SET max_budget_usd='3.25' WHERE id='blocked'",
                [],
            )
            .unwrap();
        let loaded = s.automation_trigger("blocked").unwrap();
        assert!(!loaded.enabled);
        assert_eq!(loaded.target_status, "requiresBinding");
        assert_eq!(loaded.max_budget_usd.as_deref(), Some("3.25"));
        assert!(s.claim_trigger(&before).is_err());
        assert!(s.claim_trigger(&loaded).is_err());
    }

    #[test]
    fn bot_edits_revoke_webhooks_but_binding_the_first_chat_preserves_the_schedule() {
        let s = Store::open_in_memory().unwrap();
        let mut bot = s
            .upsert_bot(BotConfig {
                id: "weekly".into(),
                name: "Weekly".into(),
                enabled: true,
                ..Default::default()
            })
            .unwrap();
        let rule = s
            .save_automation_trigger(
                &AutomationTrigger {
                    id: "trigger".into(),
                    name: "Run".into(),
                    owner_id: "bot:weekly".into(),
                    trigger_kind: "webhook".into(),
                    receiver_digest: "scope".into(),
                    enabled: true,
                    ..Default::default()
                },
                Some(""),
            )
            .unwrap();
        s.change_webhook_key("trigger", &rule.revision, Some("disposable"))
            .unwrap();
        bot.thread_id = "home".into();
        bot = s.upsert_bot(bot).unwrap();
        assert_eq!(s.automation_trigger("trigger").unwrap(), rule);
        bot.system_prompt = "updated instructions".into();
        s.upsert_bot(bot).unwrap();
        let paused = s.automation_trigger("trigger").unwrap();
        assert!(!paused.enabled);
        assert_eq!(paused.target_status, "requiresBinding");
        assert_ne!(rule.revision, paused.revision);
        assert!(s.webhook_key("trigger").unwrap().is_none());
        s.save_automation_trigger(&rule, Some(&paused.revision))
            .unwrap();
        s.delete_bot("weekly").unwrap();
        assert!(!s.automation_trigger("trigger").unwrap().enabled);
    }
}
