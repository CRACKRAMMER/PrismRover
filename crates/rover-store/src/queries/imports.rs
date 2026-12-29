use super::*;
use crate::{ThreadCommand, ThreadLifecycle};

impl Store {
    /// Bind an imported conversation and its source events to one fresh
    /// local stream. A source machine's cursor must never advance ours.
    pub fn import_history(&self, child: &mut Thread, entries: Vec<ThreadEvent>) -> StoreResult<()> {
        self.import_prepared_history(child, entries, None)
    }

    /// A failed event append must leave neither a session nor an orphan
    /// worktree in the project catalog. Never replace a registered checkout.
    pub fn import_prepared_history(
        &self,
        child: &mut Thread,
        entries: Vec<ThreadEvent>,
        prepared: Option<&Worktree>,
    ) -> StoreResult<()> {
        if child.id.is_empty() || child.state_version != 0 || child.turn_count < 0 {
            return Err(StoreError::Invalid(
                "invalid imported session identity".into(),
            ));
        }
        let mut db = self.lock_conn();
        let tx = db.transaction()?;
        if tx.query_row("SELECT EXISTS(SELECT 1 FROM threads WHERE id=?1 UNION ALL SELECT 1 FROM domain_events WHERE stream_id=?2)",
            params![child.id,crate::thread_stream_id(&child.id)], |r|r.get::<_,bool>(0))? {
            return Err(StoreError::Invalid("import requires a fresh session".into()));
        }
        if (!child.codex_thread_id.is_empty() || !child.claude_session_id.is_empty())
            && tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM threads WHERE (?1 <> '' AND codex_thread_id=?1)
                 OR (?2 <> '' AND claude_session_id=?2))",
                params![child.codex_thread_id, child.claude_session_id],
                |row| row.get::<_, bool>(0),
            )?
        {
            return Err(StoreError::Invalid(
                "this CLI session is already open; import a copy instead".into(),
            ));
        }
        if let Some(tree) = prepared {
            if tree.id.is_empty()
                || tree.id != child.worktree_id
                || tree.repo_id != child.repo_id
                || tree.is_main
                || tree.target_id != "local"
                || tree.path.is_empty()
                || tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM worktrees WHERE id=?1 OR path=?2)",
                    params![tree.id, tree.path],
                    |r| r.get::<_, bool>(0),
                )?
            {
                return Err(StoreError::Invalid(
                    "import requires a fresh checkout".into(),
                ));
            }
            Self::write_worktree(&tx, tree)?;
        }
        if !child.worktree_id.is_empty()
            && !tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM worktrees w JOIN repositories r ON r.id=w.repo_id
             WHERE w.id=?1 AND w.repo_id=?2)",
                params![child.worktree_id, child.repo_id],
                |r| r.get::<_, bool>(0),
            )?
        {
            return Err(StoreError::Invalid("import target has changed".into()));
        }
        upsert_thread_tx(&tx, child.clone())?;
        Self::execute_thread_command_tx(
            &tx,
            &child.id,
            None,
            ThreadCommand::MigrateFromLegacy {
                thread_id: child.id.clone(),
                title: child.title.clone(),
                title_locked: child.title_locked,
                lifecycle: ThreadLifecycle::Active,
                removed_at: 0,
                queue: vec![],
                paused: false,
                status: "idle".into(),
                turn_count: child.turn_count,
                forked_turn: 0,
            },
        )
        .map_err(StoreError::Invalid)?;
        let stream = crate::thread_stream_id(&child.id);
        let mut previous = 0;
        for (n, mut event) in entries.into_iter().enumerate() {
            if event.turn < previous
                || event.turn > child.turn_count
                || !matches!(
                    event.kind.as_str(),
                    "user_message" | "assistant_message" | "context_rebuilt" | "handoff" | "system"
                )
            {
                return Err(StoreError::Invalid(
                    "invalid imported session history".into(),
                ));
            }
            previous = event.turn;
            event.thread_id.clone_from(&child.id);
            event.id = format!("import_{}_{n}", child.id);
            event.timestamp.clone_from(&child.created_at);
            event.event_id = 0;
            Self::append_tx(
                &tx,
                &stream,
                EVENT_THREAD_EVENT,
                &ThreadEventNotification { event },
                None,
            )?;
        }
        let fresh = Self::read_thread(&tx, &child.id)?;
        tx.commit()?;
        *child = fresh;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn prepared_import_and_worktree_commit_or_rollback_together() {
        let db = Store::open_in_memory().unwrap();
        let id = "test_repo";
        let root = tempfile::tempdir().unwrap();
        db.upsert_repository(Repository {
            id: id.into(),
            path: root.path().to_string_lossy().to_string(),
            name: "test".into(),
            ..Default::default()
        })
        .unwrap();
        let wt = Worktree {
            id: "wt_transfer".into(),
            repo_id: id.into(),
            path: root.path().join("temporary").to_string_lossy().to_string(),
            target_id: "local".into(),
            status: "ready".into(),
            ..Default::default()
        };
        let mut t = Thread {
            id: "peer_target".into(),
            repo_id: id.into(),
            worktree_id: wt.id.clone(),
            ..Default::default()
        };
        let last = ThreadEvent {
            id: "retargeted".into(),
            thread_id: String::new(),
            turn: 0,
            event_id: 0,
            timestamp: String::new(),
            kind: "system".into(),
            payload: json!({"message":"Transferred."}),
        };
        db.lock_conn().execute_batch("CREATE TRIGGER rollback_import BEFORE INSERT ON thread_events BEGIN SELECT RAISE(ABORT,'full'); END;").unwrap();
        assert!(db
            .import_prepared_history(&mut t, vec![last.clone()], Some(&wt))
            .is_err());
        assert!(db.get_worktree(&wt.id, false).is_err());
        assert!(db.get_thread(&t.id).is_err());
        db.lock_conn()
            .execute_batch("DROP TRIGGER rollback_import")
            .unwrap();
        db.import_prepared_history(&mut t, vec![last.clone()], Some(&wt))
            .unwrap();
        assert_eq!(db.get_worktree(&wt.id, false).unwrap().path, wt.path);
        let mut next = Thread {
            id: "peer_other".into(),
            repo_id: id.into(),
            worktree_id: wt.id.clone(),
            ..Default::default()
        };
        assert!(db
            .import_prepared_history(&mut next, vec![last], Some(&wt))
            .is_err());
        assert!(db.get_thread(&next.id).is_err());
    }

    #[test]
    fn imported_turns_replay_with_local_cursors_and_rollback_together() {
        let db = Store::open_in_memory().unwrap();
        let mut th = Thread {
            id: "new_history".into(),
            title: "Imported".into(),
            ..Default::default()
        };
        let mut items = vec![];
        for n in 1..=4 {
            for role in ["user", "assistant"] {
                items.push(HistoryMessage {
                    role: role.into(),
                    text: format!("{role} {n}"),
                });
            }
        }
        db.lock_conn().execute_batch("CREATE TRIGGER fail_tail BEFORE INSERT ON thread_events WHEN NEW.turn=4 BEGIN SELECT RAISE(ABORT,'no space'); END;").unwrap();
        let start = db.latest_event_id().unwrap();
        assert!(db.import_conversation(&mut th, &items).is_err());
        assert_eq!(start, db.latest_event_id().unwrap());
        assert!(db.get_thread(&th.id).is_err());
        db.lock_conn()
            .execute_batch("DROP TRIGGER fail_tail")
            .unwrap();
        db.import_conversation(&mut th, &items).unwrap();
        assert_eq!((th.state_version, th.turn_count), (1, 4));
        let page = db.list_thread_events(&th.id, 0, 100).unwrap();
        assert_eq!(page.len(), 8);
        assert_eq!(page.last().unwrap().event_id, db.latest_event_id().unwrap());
        assert!(page
            .windows(2)
            .all(|pair| pair[0].event_id < pair[1].event_id));
        let next = db
            .execute_thread_command(
                &th.id,
                None,
                ThreadCommand::Rename {
                    title: "Next".into(),
                    manual: true,
                },
            )
            .unwrap();
        assert_eq!(next.aggregate.turn_count, 4);
        th.state_version = 0;
        assert!(db.import_conversation(&mut th, &items).is_err());
        assert_eq!(db.get_thread(&th.id).unwrap().title, "Next");
    }
}
