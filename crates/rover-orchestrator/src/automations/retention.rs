use super::{OrchestratorDesk, ThreadLifecycle, Value};
use std::collections::HashMap;

impl OrchestratorDesk {
    /// Re-run at startup and hourly while the host is open. Resume large
    /// backlogs at the next tick without ever claiming a whole database lock.
    pub(super) fn cleanup_due(&self, now: i64) -> Result<Option<i64>, String> {
        let mut current = self.state.lock().expect("desk lock poisoned");
        if !matches!(current.retention, 7 | 30 | 90)
            || (current.last_cleanup != 0
                && now >= current.last_cleanup
                && now - current.last_cleanup < 3600)
        {
            return Ok(None);
        }
        let cutoff = now.saturating_sub(i64::from(current.retention) * 86_400);
        let mut candidates = self
            .store
            .expired_sessions(cutoff)
            .map_err(|e| e.to_string())?;
        // Previously protected sessions must not starve other expired items.
        candidates.sort_by_key(|(id, _)| {
            current
                .cleanup_skipped
                .get(id)
                .is_some_and(|s| s != "scheduled")
        });
        let mut st = current.clone();
        st.last_cleanup = now;
        let mut skipped = HashMap::new();
        let mut removed = 0;
        for (index, (id, version)) in candidates.into_iter().enumerate() {
            if index >= 32 {
                let reason = current
                    .cleanup_skipped
                    .get(&id)
                    .map_or("scheduled", String::as_str);
                if reason == "scheduled" {
                    st.last_cleanup = 0;
                }
                skipped.insert(id, reason.to_string());
                continue;
            }
            let reason = if st.jobs.iter().any(|j| j.thread_id == id && j.running) {
                "running"
            } else {
                match self.store.purge_expired_session(&id, version, cutoff) {
                    Ok(true) => {
                        st.jobs.retain(|j| j.thread_id != id);
                        removed += 1;
                        continue;
                    }
                    Ok(false) => continue,
                    Err(rover_store::StoreError::Invalid(_)) => "protected",
                    Err(_) => "storage",
                }
            };
            skipped.insert(id, reason.to_string());
        }
        if removed == 0 && skipped == current.cleanup_skipped {
            current.last_cleanup = st.last_cleanup;
            return Ok(None);
        }
        st.cleanup_skipped = skipped;
        st.version += 1;
        // In the event of disk failure the per-thread outbox will retry
        // schedule removal. Never silently commit an updated policy in RAM.
        self.persist_zone2_state(&st)?;
        let version = st.version;
        *current = st;
        Ok(Some(version))
    }

    /// Legacy jobs can still arrive after restore. The worker has no authority
    /// to abort a turn or disable a new generation of the session.
    pub(super) fn finish_cleanup(&self, topic: &str, payload: &Value) -> Result<(), String> {
        let id = payload
            .get("threadId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or("missing cleanup target")?;
        let mut current = self.state.lock().expect("desk lock poisoned");
        let target = self
            .store
            .load_thread_aggregate(id)
            .map_err(|e| e.to_string())?;
        let mut st = current.clone();
        match (topic, target.lifecycle) {
            ("thread.trashed.cleanup", ThreadLifecycle::Trashed) => {
                if payload
                    .get("version")
                    .and_then(Value::as_i64)
                    .is_some_and(|v| v != target.version)
                    || !st.jobs.iter().any(|j| j.thread_id == id && j.enabled)
                {
                    return Ok(());
                }
                for job in st.jobs.iter_mut().filter(|j| j.thread_id == id) {
                    job.enabled = false;
                }
            }
            ("thread.purged.cleanup", ThreadLifecycle::Purged) => {
                let len = st.jobs.len();
                st.jobs.retain(|j| j.thread_id != id);
                if st.jobs.len() == len {
                    return Ok(());
                }
            }
            _ => return Ok(()),
        }
        st.version += 1;
        self.persist_zone2_state(&st)?;
        *current = st;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::automations::{DeskEditRequest, DeskSchedule};
    use rover_store::{Store, ThreadCommand};
    use serde_json::json;
    use std::sync::Arc;

    fn desk() -> OrchestratorDesk {
        let store = Arc::new(Store::open_in_memory().unwrap());
        for id in ["a", "b", "c"] {
            store
                .accept_new_thread(
                    &mut rover_protocol::Thread {
                        id: id.into(),
                        status: "idle".into(),
                        ..Default::default()
                    },
                    None,
                )
                .unwrap();
        }
        OrchestratorDesk::load(store)
    }
    fn action(action: &str, id: &str) -> DeskEditRequest {
        DeskEditRequest {
            action: action.into(),
            thread_id: id.into(),
            confirm: Some(true),
            ..Default::default()
        }
    }
    #[test]
    fn retention_starts_forever_checks_again_after_restart_and_protects_restore() {
        let desk = desk();
        let store = &desk.store;
        let now = chrono::Utc::now().timestamp();
        let week = 7 * 86_400;
        let trash = |id: &str, at: i64| {
            store
                .execute_thread_command(
                    id,
                    None,
                    ThreadCommand::SetLifecycle {
                        target: ThreadLifecycle::Trashed,
                        confirm: true,
                        now_ts: at,
                    },
                )
                .unwrap()
                .aggregate
                .version
        };
        let va = trash("a", now);
        trash("b", now);
        trash("c", now);
        desk.cleanup_due(now + week * 2).unwrap();
        assert!(store.get_thread("b").is_ok());
        let policy = |days| DeskEditRequest {
            action: "retention".into(),
            days: Some(days),
            ..Default::default()
        };
        assert!(desk.edit(policy(1)).is_err());
        desk.edit(policy(7)).unwrap();
        desk.edit(action("restore", "a")).unwrap();
        assert!(!desk.snapshot().sessions["a"]["paused"].as_bool().unwrap());
        trash("a", now + 30);
        assert!(!store.purge_expired_session("a", va, now + 9999).unwrap());
        store
            .execute_thread_command(
                "c",
                None,
                ThreadCommand::RecordQuestion {
                    question_id: "q".into(),
                    pending: true,
                },
            )
            .unwrap();
        let after = OrchestratorDesk::load(store.clone());
        assert!(after.cleanup_due(now + week).unwrap().is_some());
        assert!(store.get_thread("b").is_err());
        assert!(store.get_thread("a").is_ok());
        assert_eq!(after.snapshot().cleanup_skipped["c"], "protected");
        assert!(after.cleanup_due(now + week + 60).unwrap().is_none());
        store
            .execute_thread_command(
                "c",
                None,
                ThreadCommand::RecordQuestion {
                    question_id: "q".into(),
                    pending: false,
                },
            )
            .unwrap();
        assert!(after.cleanup_due(now + week + 3600).unwrap().is_some());
        assert!(after.snapshot().sessions.is_empty());
        assert!(after.snapshot().cleanup_skipped.is_empty());
    }

    #[test]
    fn exact_retention_boundary_for_all_intervals() {
        for days in [7, 30, 90] {
            let desk = desk();
            desk.edit(DeskEditRequest {
                action: "retention".into(),
                days: Some(days),
                ..Default::default()
            })
            .unwrap();
            let now = 1_700_000_000;
            desk.store
                .execute_thread_command(
                    "b",
                    None,
                    ThreadCommand::SetLifecycle {
                        target: ThreadLifecycle::Trashed,
                        confirm: true,
                        now_ts: now,
                    },
                )
                .unwrap();
            let end = now + i64::from(days) * 86_400;
            desk.cleanup_due(end - 1).unwrap();
            assert!(desk.store.get_thread("b").is_ok());
            let restart = OrchestratorDesk::load(desk.store.clone());
            restart.cleanup_due(end).unwrap();
            assert!(desk.store.get_thread("b").is_err());
        }
    }

    #[test]
    fn stale_cleanup_and_late_receipts_cannot_change_a_restored_session() {
        let desk = desk();
        let mut req = action("trash", "a");
        req.command_id = Some("once".into());
        req.expected_version = Some(1);
        desk.edit_as("device:x", req.clone(), None).unwrap();
        desk.edit(action("restore", "a")).unwrap();
        let restored = desk.snapshot();
        assert_eq!(
            desk.edit_as("device:x", req.clone(), None).unwrap().version,
            restored.version
        );
        assert!(desk.edit_as("device:y", req.clone(), None).is_err());
        req.thread_id = "b".into();
        assert!(desk.edit_as("device:x", req.clone(), None).is_err());
        desk.edit_as("device:y", req, None).unwrap();
        desk.state.lock().unwrap().jobs.push(DeskSchedule {
            thread_id: "a".into(),
            enabled: true,
            ..Default::default()
        });
        let version = desk.snapshot().version;
        desk.finish_cleanup("thread.trashed.cleanup", &json!({"threadId":"a"}))
            .unwrap();
        assert!(desk.snapshot().jobs[0].enabled);
        assert_eq!(desk.snapshot().version, version);
        assert_eq!(desk.store.get_thread("a").unwrap().lifecycle, "active");
    }
}
