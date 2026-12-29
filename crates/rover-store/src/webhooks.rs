//! Authorization for local automation. Credentials are tied to a live
//! definition. The replay ledger contains opaque digests, never requests.
use crate::{Store, StoreError, StoreResult};
use rusqlite::{params, OptionalExtension};

pub struct WebhookKey {
    pub secret: String,
    pub generation: String,
}

pub enum WebhookAdmission {
    Accepted,
    Duplicate,
    Throttled,
}

impl Store {
    pub fn webhook_key(&self, id: &str) -> StoreResult<Option<WebhookKey>> {
        Ok(self
            .lock_read_conn()
            .query_row(
                "SELECT secret,generation FROM automation_webhook_keys WHERE trigger_id=?1",
                [id],
                |r| {
                    Ok(WebhookKey {
                        secret: r.get(0)?,
                        generation: r.get(1)?,
                    })
                },
            )
            .optional()?)
    }

    /// A concurrent delete / re-create must not inherit an old signing key.
    pub fn change_webhook_key(
        &self,
        id: &str,
        revision: &str,
        new_key: Option<&str>,
    ) -> StoreResult<()> {
        let mut db = self.lock_conn();
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let current:bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM automation_triggers WHERE id=?1 AND revision=?2
                AND trigger_kind='webhook' AND (?3=0 OR (max_budget_usd IS NULL AND target_status='bound' AND receiver_digest<>'')))",
            params![id,revision,new_key.is_some()],|r|r.get(0)
        )?;
        if !current || revision.is_empty() {
            return Err(StoreError::Invalid("webhook no longer available".into()));
        }
        if let Some(key) = new_key {
            tx.execute("INSERT INTO automation_webhook_keys(trigger_id,secret,generation)
                VALUES(?1,?2,lower(hex(randomblob(16))))
                ON CONFLICT(trigger_id) DO UPDATE SET secret=excluded.secret,generation=excluded.generation",
                params![id,key])?;
        } else {
            tx.execute(
                "DELETE FROM automation_webhook_keys WHERE trigger_id=?1",
                [id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Claim once for a five-minute window before resolving a session or
    /// creating a worktree. A full ledger rejects traffic without evicting
    /// unexpired proofs. Both rates and duplicates survive a daemon restart.
    pub fn admit_webhook(
        &self,
        id: &str,
        revision: &str,
        generation: &str,
        proof: &str,
        delivery: Option<&str>,
        now: i64,
    ) -> StoreResult<WebhookAdmission> {
        let mut db = self.lock_conn();
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let current:bool=tx.query_row("SELECT EXISTS(
            SELECT 1 FROM automation_triggers t INNER JOIN automation_webhook_keys k ON k.trigger_id=t.id
             WHERE t.id=?1 AND t.revision=?2 AND t.enabled=1 AND t.max_budget_usd IS NULL AND t.target_status='bound'
               AND t.trigger_kind='webhook' AND k.generation=?3
        )", params![id,revision,generation], |r|r.get(0))?;
        if !current {
            return Err(StoreError::Invalid("webhook revoked or paused".into()));
        }
        tx.execute(
            "DELETE FROM automation_webhook_receipts WHERE received<?1",
            [now.saturating_sub(300)],
        )?;
        let (all, rate): (i64, i64) = tx.query_row(
            "SELECT COUNT(*),COUNT(*) FILTER (WHERE trigger_id=?1 AND received>?2)
             FROM automation_webhook_receipts",
            params![id, now.saturating_sub(60)],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if rate >= 20 || all >= 4096 {
            return Ok(WebhookAdmission::Throttled);
        }
        let added = tx.execute(
            "INSERT INTO automation_webhook_receipts(trigger_id,proof,delivery_id,received)
            VALUES(?1,?2,?3,?4) ON CONFLICT DO NOTHING",
            params![id, proof, delivery, now],
        )?;
        tx.commit()?;
        Ok(if added == 1 {
            WebhookAdmission::Accepted
        } else {
            WebhookAdmission::Duplicate
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rover_protocol::AutomationTrigger;

    #[test]
    fn webhook_receipts_and_keys_follow_authority_across_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.db");
        let (saved, generation) = {
            let s = Store::open(&path).unwrap();
            let t = s
                .save_automation_trigger(
                    &AutomationTrigger {
                        id: "t".into(),
                        name: "Test".into(),
                        trigger_kind: "webhook".into(),
                        receiver_digest: "scope".into(),
                        enabled: true,
                        ..Default::default()
                    },
                    Some(""),
                )
                .unwrap();
            s.change_webhook_key("t", &t.revision, Some("temporary"))
                .unwrap();
            let g = s.webhook_key("t").unwrap().unwrap().generation;
            assert!(matches!(
                s.admit_webhook("t", &t.revision, &g, "a", Some("d"), 100)
                    .unwrap(),
                WebhookAdmission::Accepted
            ));
            (t, g)
        };
        let s = Store::open(&path).unwrap();
        let claim = |proof: &str, delivery, now| {
            s.admit_webhook("t", &saved.revision, &generation, proof, delivery, now)
                .unwrap()
        };
        assert!(matches!(claim("a", None, 101), WebhookAdmission::Duplicate));
        assert!(matches!(
            claim("b", Some("d"), 101),
            WebhookAdmission::Duplicate
        ));
        for i in 1..20 {
            assert!(matches!(
                claim(&format!("p{i}"), None, 101),
                WebhookAdmission::Accepted
            ));
        }
        assert!(matches!(
            claim("limited", None, 102),
            WebhookAdmission::Throttled
        ));
        assert!(matches!(claim("a", None, 400), WebhookAdmission::Duplicate));
        assert!(matches!(claim("a", None, 401), WebhookAdmission::Accepted));
        s.pause_trigger("t", &saved.revision).unwrap();
        assert!(s
            .admit_webhook("t", &saved.revision, &generation, "old", None, 402)
            .is_err());
        let paused = s.automation_trigger("t").unwrap();
        assert!(s.change_webhook_key("t", &saved.revision, None).is_err());
        let mut edit = s
            .save_automation_trigger(&saved, Some(&paused.revision))
            .unwrap();
        assert!(s.webhook_key("t").unwrap().is_some());
        edit.prompt = "different task".into();
        let replaced = s
            .save_automation_trigger(&edit, Some(&edit.revision))
            .unwrap();
        assert!(s.webhook_key("t").unwrap().is_none());
        s.change_webhook_key("t", &replaced.revision, Some("temporary"))
            .unwrap();
        assert!(s
            .admit_webhook("t", &replaced.revision, &generation, "old", None, 402)
            .is_err());
        assert!(s
            .delete_automation_trigger("t", &replaced.revision)
            .unwrap());
        let recreated = s.save_automation_trigger(&saved, Some("")).unwrap();
        assert!(s.webhook_key("t").unwrap().is_none());
        assert!(s
            .change_webhook_key("t", &replaced.revision, Some("ignored"))
            .is_err());
        assert_ne!(recreated.revision, saved.revision);
    }
}
