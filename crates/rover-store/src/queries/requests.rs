//! Decisions belong to one turn. Never write a stale Thread snapshot just to
//! toggle its waiting state; the checkout, CLI binding or title may have changed.
use super::*;

impl Store {
    pub fn begin_permission(&self, th: &Thread, request: PermissionRequest) -> StoreResult<Thread> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        if request.thread_id != th.id
            || request.worktree_id != th.worktree_id
            || request.status != "pending"
            || request.id.is_empty()
            || tx.execute(
                "UPDATE threads SET status='blocked',updated_at=?1
                WHERE id=?2 AND turn_count=?3 AND worktree_id=?4 AND provider=?5 AND profile_id=?6
                    AND instance_id=?7 AND role_id=?8 AND model=?9 AND policy=?10
                    AND lifecycle IN ('','active','archiving')
                    AND NOT EXISTS(SELECT 1 FROM permissions WHERE id=?11)",
                params![
                    now_utc(),
                    th.id,
                    th.turn_count,
                    th.worktree_id,
                    th.provider,
                    th.profile_id,
                    th.instance_id,
                    th.role_id,
                    th.model,
                    th.policy,
                    request.id
                ],
            )? != 1
        {
            return Err(StoreError::Invalid("approval recipient changed".into()));
        }
        Self::write_permission(&tx, request)?;
        let current = Self::read_thread(&tx, &th.id)?;
        tx.commit()?;
        Ok(current)
    }

    /// The caller fences in-memory questions while this transaction checks for
    /// pending approvals, including requests opened while another was answered.
    pub fn resume_after_wait(
        &self,
        id: &str,
        turn: i32,
        running: bool,
    ) -> StoreResult<Option<Thread>> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let status = if running { "working" } else { "idle" };
        if tx.execute(
            "UPDATE threads SET status=?1,updated_at=?2
            WHERE id=?3 AND turn_count=?4 AND status='blocked'
              AND lifecycle IN ('','active','archiving')
              AND NOT EXISTS (SELECT 1 FROM permissions WHERE thread_id=?3 AND status='pending')",
            params![status, now_utc(), id, turn],
        )? != 1
        {
            return Ok(None);
        }
        if !running {
            Self::execute_thread_command_tx(
                &tx,
                id,
                None,
                crate::ThreadCommand::RecordTurnCompleted {
                    turn,
                    status: status.into(),
                    is_plan: false,
                },
            )
            .map_err(StoreError::Invalid)?;
        }
        let current = Self::read_thread(&tx, id)?;
        tx.commit()?;
        Ok(Some(current))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permission_wait_and_resolution_keep_newer_runtime_and_other_waiters() {
        let store = Store::open_in_memory().unwrap();
        let original = Thread {
            id: "discussion".into(),
            worktree_id: "wt".into(),
            turn_count: 3,
            status: "working".into(),
            ..Default::default()
        };
        let request = |id: &str| PermissionRequest {
            id: id.into(),
            thread_id: original.id.clone(),
            worktree_id: "wt".into(),
            status: "pending".into(),
            ..Default::default()
        };
        let mut next = original.clone();
        next.codex_thread_id = "native".into();
        next.title = "edited while processing".into();
        next.title_locked = true;
        store.upsert_thread(next.clone()).unwrap();
        assert_eq!(
            store
                .begin_permission(&original, request("one"))
                .unwrap()
                .title,
            next.title
        );
        assert_eq!(
            store
                .begin_permission(&original, request("two"))
                .unwrap()
                .codex_thread_id,
            "native"
        );
        let deny = |id| {
            store
                .upsert_permission(PermissionRequest {
                    status: "denied".into(),
                    ..request(id)
                })
                .unwrap()
        };
        deny("one");
        assert!(store
            .resume_after_wait("discussion", 3, true)
            .unwrap()
            .is_none());
        deny("two");
        let current = store
            .resume_after_wait("discussion", 3, true)
            .unwrap()
            .unwrap();
        assert_eq!(current.status, "working");
        assert_eq!(current.title, next.title);
        next.turn_count += 1;
        store.upsert_thread(next).unwrap();
        assert!(store.begin_permission(&original, request("three")).is_err());
        assert!(store
            .list_permissions("discussion", "pending")
            .unwrap()
            .is_empty());
        store.mark_waiting("discussion", 4).unwrap();
        assert!(store
            .resume_after_wait("discussion", 3, false)
            .unwrap()
            .is_none());
        assert_eq!(store.get_thread("discussion").unwrap().status, "blocked");
    }
}
