//! A bot is a reusable definition. Only the host can bind its first session.
//! Synchronize edits and runtime swaps with normal prompt admission.
use super::*;

impl AgentManager {
    pub fn save_bot(&self, bot: BotConfig, expected: Option<&BotConfig>) -> AgentResult<BotConfig> {
        let _admission = self
            .admission
            .lock()
            .map_err(|_| AgentError::Internal("admission unavailable".into()))?;
        let current = match self.store.get_bot(&bot.id) {
            Ok(current) => Some(current),
            Err(StoreError::NotFound) => None,
            Err(e) => return Err(e.into()),
        };
        if current.as_ref() != expected {
            return Err(AgentError::CommandConflict(
                "bot changed. Refresh and retry".into(),
            ));
        }
        if bot.thread_id
            != current
                .as_ref()
                .map(|b| b.thread_id.as_str())
                .unwrap_or_default()
            || current
                .as_ref()
                .is_some_and(|b| !b.thread_id.is_empty() && b.repo_id != bot.repo_id)
        {
            return Err(AgentError::InvalidParams(
                "cannot rebind this bot to a different session or project".into(),
            ));
        }
        if bot.id.is_empty()
            || bot.id.len() > 96
            || !bot
                .id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        {
            return Err(AgentError::InvalidParams("invalid bot id".into()));
        }
        self.check_bot_conversations(&bot, current.is_none())?;
        let bot = self.store.upsert_bot(bot)?;
        self.bus.publish_ephemeral(
            rover_protocol::EVENT_AUTOMATION_CHANGED,
            &serde_json::json!({"scope":"bot"}),
        );
        Ok(bot)
    }

    pub fn delete_bot(&self, id: &str, expected: Option<&str>) -> AgentResult<bool> {
        let _admission = self
            .admission
            .lock()
            .map_err(|_| AgentError::Internal("admission unavailable".into()))?;
        let bot = match self.store.get_bot(id) {
            Ok(b) => b,
            Err(StoreError::NotFound) => return Ok(false),
            Err(e) => return Err(e.into()),
        };
        if expected.is_some_and(|rev| rev != bot.updated_at) {
            return Err(AgentError::CommandConflict(
                "bot changed. Refresh and retry".into(),
            ));
        }
        self.check_bot_conversations(&bot, false)?;
        let deleted = self.store.delete_bot(id)?;
        self.bus.publish_ephemeral(
            rover_protocol::EVENT_AUTOMATION_CHANGED,
            &serde_json::json!({"scope":"bot"}),
        );
        Ok(deleted)
    }

    fn check_bot_conversations(&self, bot: &BotConfig, create: bool) -> AgentResult<()> {
        for tid in self.store.bot_conversation_ids(&bot.id, &bot.thread_id)? {
            if create {
                return Err(AgentError::CommandConflict(
                    "bot ID still owns conversation history".into(),
                ));
            }
            let th = self.store.get_thread(&tid)?;
            if matches!(th.lifecycle.as_str(), "archived" | "trashed") {
                continue;
            }
            self.idle_for_runtime_change(&tid)?;
            if !self.store.load_thread_aggregate(&tid)?.queue.is_empty() {
                return Err(AgentError::CommandConflict(
                    "finish or withdraw queued bot messages first".into(),
                ));
            }
        }
        Ok(())
    }

    /// Only the daemon assigns this reserved role. An independent bot
    /// conversation never changes the primary thread or inherits its history.
    pub fn new_bot_conversation(
        &self,
        bot: &BotConfig,
        receipt: rover_store::PromptReceipt<'_>,
    ) -> AgentResult<Thread> {
        let _admission = self
            .admission
            .lock()
            .map_err(|_| AgentError::Internal("admission unavailable".into()))?;
        let current = self.current_bot(bot)?;
        if current.thread_id.is_empty() || current.updated_at != bot.updated_at {
            return Err(AgentError::CommandConflict(
                "open the bot home first".into(),
            ));
        }
        let mut th = self.preview_bot_thread(&current)?;
        let home = self.get_thread(&current.thread_id)?;
        if home.worktree_id != th.worktree_id
            || home.repo_id != th.repo_id
            || (home.role_id != th.role_id && home.role_id != current.id)
            || !matches!(home.lifecycle.as_str(), "" | "active")
        {
            return Err(AgentError::CommandConflict("bot binding changed".into()));
        }
        let checkout = if !th.repo_id.is_empty() {
            let wt = self
                .git
                .get_worktree(&th.worktree_id)
                .map_err(|_| AgentError::InvalidParams("missing checkout".into()))?;
            if wt.status != "ready"
                || wt.repo_id != th.repo_id
                || !wt.is_main
                || !matches!(wt.target_id.as_str(), "" | "local")
            {
                return Err(AgentError::InvalidParams(
                    "choose an available local bot project".into(),
                ));
            }
            Some(
                self.git
                    .try_checkout_activity(&wt.path, "new bot conversation")
                    .map_err(|e| AgentError::CommandConflict(e.to_string()))?,
            )
        } else {
            None
        };
        self.resolve_thread_instance_runtime(&th)?;
        th.title = String::new();
        let outcome = self.store.accept_new_thread(&mut th, Some(receipt))?;
        drop(checkout);
        match outcome {
            ScopedReceiptAdmission::Fresh => {
                self.publish_thread_updated(&th);
                Ok(th)
            }
            ScopedReceiptAdmission::Replay(rec) => {
                let id = rec.result["thread"]["id"].as_str().ok_or_else(|| {
                    AgentError::InvalidParams("bot conversation unavailable".into())
                })?;
                let existing = self.get_thread(id)?;
                if existing.role_id != th.role_id
                    || existing.repo_id != th.repo_id
                    || !matches!(existing.lifecycle.as_str(), "" | "active")
                {
                    return Err(AgentError::CommandConflict(
                        "original bot conversation unavailable".into(),
                    ));
                }
                Ok(existing)
            }
            ScopedReceiptAdmission::Conflict(_) => {
                Err(AgentError::CommandConflict("request already used".into()))
            }
        }
    }

    pub(super) fn bound_bot(&self, th: &Thread) -> AgentResult<Option<BotConfig>> {
        let Some(id) = th.role_id.strip_prefix("bot:") else {
            return Ok(None);
        };
        let bot = self
            .store
            .get_bot(id)
            .map_err(|_| AgentError::InvalidParams("bot no longer available".into()))?;
        if !bot.enabled
            || bot.repo_id != th.repo_id
            || (bot.repo_id.is_empty() && th.worktree_id != "wt_rover_main")
        {
            return Err(AgentError::CommandConflict(
                "bot disabled or project changed".into(),
            ));
        }
        Ok(Some(bot))
    }

    pub(super) fn current_bot(&self, requested: &BotConfig) -> AgentResult<BotConfig> {
        let saved = self.store.get_bot(&requested.id)?;
        if !saved.enabled {
            return Err(AgentError::InvalidParams("bot disabled".into()));
        }
        if &saved != requested {
            // A concurrent first open may have populated the binding. Nothing
            // else, including policy, model or the target project, can drift.
            let mut bound = requested.clone();
            if bound.thread_id.is_empty() {
                bound.thread_id.clone_from(&saved.thread_id);
                bound.updated_at.clone_from(&saved.updated_at);
            }
            if saved != bound {
                return Err(AgentError::CommandConflict(
                    "bot changed. Refresh and retry".into(),
                ));
            }
        }
        Ok(saved)
    }
}
