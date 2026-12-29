//! Admission, settlement and lifecycle changes share the thread's SQLite transaction.
//! A stale UI snapshot or a late provider result must never reopen a group, revive
//! a stopped member, lose another worker's spending, or advance an undelivered cursor.
use super::*;
use rover_protocol::Thread;
use rusqlite::Transaction;

fn unavailable() -> StoreError {
    StoreError::Invalid("Swarm is inactive, over budget, or its membership changed".into())
}

fn member(tx: &Transaction<'_>, th: &Thread) -> StoreResult<Option<(String, String, i64)>> {
    if !th.role_id.starts_with("swarm:") {
        return Ok(None);
    }
    tx.query_row(
        "SELECT swarm_id, id, token_count FROM swarm_members
        WHERE thread_id=? AND worktree_id=? AND ('swarm:' || swarm_id || ':' || name)=?",
        params![th.id, th.worktree_id, th.role_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
    .optional()
    .map_err(Into::into)
}

pub(crate) fn admit(
    tx: &Transaction<'_>,
    th: &Thread,
    cursor: Option<&serde_json::Value>,
) -> StoreResult<()> {
    let Some((group, id, _)) = member(tx, th)? else {
        if th.role_id.starts_with("swarm:") || cursor.is_some() {
            return Err(unavailable());
        }
        return Ok(());
    };
    let (version, seen) = if let Some(c) = cursor {
        let version = c["turn"]
            .as_i64()
            .filter(|x| *x >= 0)
            .ok_or_else(unavailable)?;
        let seen = c["through"]
            .as_i64()
            .filter(|x| *x >= 0)
            .ok_or_else(unavailable)?;
        (Some(version), Some(seen))
    } else {
        (None, None)
    };
    let now = now_utc();
    if tx.execute(
        "UPDATE swarms SET used_turns=used_turns+1, updated_at=?1
        WHERE id=?2 AND status='active' AND used_turns < max_turns AND used_tokens < max_tokens",
        params![now, group],
    )? != 1
    {
        return Err(unavailable());
    }
    if tx.execute(
        "UPDATE swarm_members SET turn_count=turn_count+1, state='working',
             last_seen_seq=coalesce(?1,last_seen_seq),updated_at=?2
        WHERE id=?3 AND swarm_id=?4 AND state NOT IN ('done','killed')
          AND (?5 IS NULL OR (turn_count=?5 AND last_seen_seq<=?1 AND state='waiting'))",
        params![seen, now, id, group, version],
    )? != 1
    {
        return Err(unavailable());
    }
    Ok(())
}

pub(crate) fn settle(tx: &Transaction<'_>, th: &Thread) -> StoreResult<()> {
    let Some((group, id, previous)) = member(tx, th)? else {
        return Ok(());
    };
    let used = th
        .input_tokens
        .max(0)
        .saturating_add(th.output_tokens.max(0))
        .max(previous);
    let delta = used.saturating_sub(previous);
    let now = now_utc();
    let new_state = if th.status == "blocked" {
        "blocked"
    } else {
        "waiting"
    };
    tx.execute(
        "UPDATE swarm_members SET token_count=?1, updated_at=?2,
        state=CASE WHEN state IN ('done','killed') THEN state ELSE ?3 END
        WHERE id=?4 AND swarm_id=?5",
        params![used, now, new_state, id, group],
    )?;
    tx.execute("UPDATE swarms SET updated_at=?1,
        used_tokens=cast(min(9223372036854775807, used_tokens+?2) AS INTEGER),
        status=CASE WHEN status='active' AND (used_tokens+?2>=max_tokens OR
          (used_turns>=max_turns AND NOT EXISTS (SELECT 1 FROM swarm_members WHERE swarm_id=?3 AND state='working')))
          THEN 'paused' ELSE status END
        WHERE id=?3",params![now,delta,group])?;
    Ok(())
}

impl Store {
    /// No read-modify-write of the entire session. Close admission before
    /// reading the list of live turns to cancel.
    pub fn transition_swarm(&self, id: &str, next: &str) -> StoreResult<SwarmSessionRecord> {
        if !matches!(next, "paused" | "active" | "aborted") {
            return Err(unavailable());
        }
        {
            let mut conn = self.lock_conn();
            let tx = conn.transaction()?;
            let now = now_utc();
            if tx.execute(
                "UPDATE swarms SET status=?1,updated_at=?2
                 WHERE id=?3 AND status IN ('active','paused') AND
                  (?1!='active' OR (used_tokens<max_tokens AND used_turns<max_turns))",
                params![next, now, id],
            )? != 1
            {
                return Err(unavailable());
            }
            if next == "aborted" {
                tx.execute(
                    "INSERT INTO swarm_board(swarm_id,from_member,kind,text,created_at)
                     VALUES (?1,'system','system','Swarm closed.',?2)",
                    params![id, now],
                )?;
                tx.execute("UPDATE swarm_members SET state='killed',updated_at=? WHERE swarm_id=? AND state!='done'",params![now,id])?;
            }
            tx.commit()?;
        }
        self.get_swarm(id)
    }

    pub fn set_swarm_merge_state(
        &self,
        group: &str,
        member_id: &str,
        status: &str,
    ) -> StoreResult<()> {
        let conn = self.lock_conn();
        if conn.execute(
            "UPDATE swarm_members SET merge_status=?1,updated_at=?2,
            state=CASE WHEN ?1='merged' AND state!='killed' THEN 'done' ELSE state END
            WHERE swarm_id=?3 AND id=?4 AND merge_status!='merged'",
            params![status, now_utc(), group, member_id],
        )? != 1
        {
            return Err(unavailable());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rover_protocol::{ThreadEvent, ThreadEventNotification};
    use serde_json::json;
    use std::sync::{Arc, Barrier};

    fn seed(limit: i64) -> Arc<Store> {
        let s = Arc::new(Store::open_in_memory().unwrap());
        for id in ["group", "other"] {
            s.upsert_swarm(SwarmSessionRecord {
                id: id.into(),
                max_turns: limit,
                max_tokens: 1000,
                ..Default::default()
            })
            .unwrap();
        }
        for id in ["one", "two"] {
            s.upsert_swarm_member(SwarmMemberRecord {
                id: id.into(),
                name: id.into(),
                thread_id: id.into(),
                swarm_id: "group".into(),
                worktree_id: "wt".into(),
                state: "waiting".into(),
                ..Default::default()
            })
            .unwrap();
            s.upsert_thread(Thread {
                id: id.into(),
                role_id: format!("swarm:group:{id}"),
                worktree_id: "wt".into(),
                status: "idle".into(),
                lifecycle: "active".into(),
                ..Default::default()
            })
            .unwrap();
        }
        s
    }

    fn send(s: &Store, id: &str, member_turn: i64) -> StoreResult<Thread> {
        let mut th = s.get_thread(id)?;
        let event = ThreadEventNotification {
            event: ThreadEvent {
                id: format!("{id}-{}", th.turn_count),
                thread_id: id.into(),
                turn: th.turn_count + 1,
                kind: "user_message".into(),
                event_id: 0,
                timestamp: now_utc(),
                payload: json!({"text":"wake","swarmCursor":{"turn":member_turn,"through":10}}),
            },
        };
        s.accept_prompt(&mut th, &event, None)?;
        Ok(th)
    }

    #[test]
    fn concurrent_admissions_compete_for_exactly_one_last_turn() {
        let s = seed(1);
        let start = Arc::new(Barrier::new(2));
        let workers = ["one", "two"].map(|id| {
            let (s, start) = (s.clone(), start.clone());
            std::thread::spawn(move || {
                start.wait();
                send(&s, id, 0)
            })
        });
        let mut winners: Vec<_> = workers
            .into_iter()
            .filter_map(|w| w.join().unwrap().ok())
            .collect();
        assert_eq!(winners.len(), 1);
        let mut winner = winners.pop().unwrap();
        assert_eq!(s.get_swarm("group").unwrap().used_turns, 1);
        let members = s.list_swarm_members("group").unwrap();
        assert_eq!(
            members
                .iter()
                .filter(|m| m.turn_count == 1 && m.last_seen_seq == 10)
                .count(),
            1
        );
        assert_eq!(
            members
                .iter()
                .filter(|m| m.turn_count == 0 && m.last_seen_seq == 0)
                .count(),
            1
        );
        winner.status = "idle".into();
        s.finish_thread_turn(winner, false).unwrap();
        assert_eq!(s.get_swarm("group").unwrap().status, "paused");
        assert!(s.transition_swarm("group", "active").is_err());
    }

    #[test]
    fn rolled_back_wake_does_not_consume_messages_and_blocked_completion_is_counted_once() {
        let s = seed(9);
        s.lock_conn()
            .execute_batch(
                "CREATE TEMP TRIGGER no_disk BEFORE INSERT ON thread_events
            BEGIN SELECT RAISE(ABORT,'no disk'); END;",
            )
            .unwrap();
        assert!(send(&s, "one", 0)
            .unwrap_err()
            .to_string()
            .contains("no disk"));
        assert_eq!(s.get_swarm("group").unwrap().used_turns, 0);
        assert!(s
            .list_swarm_members("group")
            .unwrap()
            .iter()
            .all(|m| m.last_seen_seq == 0));
        s.lock_conn().execute_batch("DROP TRIGGER no_disk").unwrap();
        let mut a = send(&s, "one", 0).unwrap();
        let mut b = send(&s, "two", 0).unwrap();
        s.set_swarm_merge_state("group", "one", "ready").unwrap();
        a.input_tokens = 60;
        a.output_tokens = 15;
        a.status = "blocked".into();
        s.finish_thread_turn(a.clone(), false).unwrap();
        let _ = s.finish_thread_turn(a, false);
        assert_eq!(s.get_swarm("group").unwrap().used_tokens, 75);
        assert!(send(&s, "one", 0).is_err());
        assert_eq!(s.get_swarm("group").unwrap().used_turns, 2);
        let one = s
            .list_swarm_members("group")
            .unwrap()
            .into_iter()
            .find(|m| m.name == "one")
            .unwrap();
        assert_eq!(one.state, "blocked");
        assert_eq!(one.merge_status, "ready");
        s.transition_swarm("group", "aborted").unwrap();
        b.output_tokens = 41;
        b.status = "idle".into();
        s.finish_thread_turn(b, false).unwrap();
        let group = s.get_swarm("group").unwrap();
        assert_eq!(group.status, "aborted");
        assert_eq!(group.used_tokens, 116);
        assert!(s
            .list_swarm_members("group")
            .unwrap()
            .iter()
            .all(|m| m.state == "killed"));
        assert!(s.transition_swarm("group", "paused").is_err());
        assert!(send(&s, "two", 1).is_err());
    }

    #[test]
    fn a_single_unassigned_task_has_one_winner_and_no_stale_patch() {
        let s = seed(5);
        let pending = s
            .upsert_swarm_task(SwarmTaskRecord {
                id: "test".into(),
                title: "Review".into(),
                swarm_id: "group".into(),
                depends_on: vec!["a".into(), "b".into()],
                ..Default::default()
            })
            .unwrap();
        let start = Arc::new(Barrier::new(2));
        let workers = ["one", "two"].map(|id| {
            let (s, start, prev) = (s.clone(), start.clone(), pending.clone());
            std::thread::spawn(move || {
                start.wait();
                s.compare_member_task(
                    id,
                    Some(&prev),
                    SwarmTaskRecord {
                        owner_member: id.into(),
                        status: "claimed".into(),
                        ..prev.clone()
                    },
                )
            })
        });
        let won = workers
            .into_iter()
            .filter_map(|j| j.join().unwrap().ok())
            .collect::<Vec<_>>();
        assert_eq!(won.len(), 1);
        let assigned = &won[0];
        assert_eq!(assigned.depends_on, pending.depends_on);
        assert!(s
            .compare_member_task(&assigned.owner_member, Some(&pending), assigned.clone())
            .is_err());
        s.transition_swarm("group", "paused").unwrap();
        assert!(s
            .compare_member_task(&assigned.owner_member, Some(assigned), assigned.clone())
            .is_err());
        assert_eq!(s.list_swarm_tasks("group").unwrap(), won);
    }

    #[test]
    fn task_updates_must_stay_on_the_original_swarm() {
        let s = seed(5);
        let initial = s
            .upsert_swarm_task(SwarmTaskRecord {
                id: "task".into(),
                swarm_id: "group".into(),
                title: "Unchanged".into(),
                ..Default::default()
            })
            .unwrap();
        assert!(s
            .upsert_swarm_task(SwarmTaskRecord {
                swarm_id: "other".into(),
                title: "Wrong board".into(),
                ..initial.clone()
            })
            .is_err());
        let current = s.list_swarm_tasks("group").unwrap();
        assert_eq!(current, std::slice::from_ref(&initial));
        s.transition_swarm("group", "aborted").unwrap();
        assert!(s.upsert_swarm_task(initial).is_err());
        assert!(s
            .append_swarm_post(SwarmBoardPostRecord {
                swarm_id: "group".into(),
                from_member: "system".into(),
                kind: "system".into(),
                text: "late".into(),
                ..Default::default()
            })
            .is_err());
        let posts = s.list_swarm_board("group", 0, 10).unwrap();
        assert_eq!(posts.len(), 1);
        assert_eq!(posts[0].text, "Swarm closed.");
    }
}
