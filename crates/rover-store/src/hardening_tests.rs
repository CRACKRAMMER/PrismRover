//! High-entropy edge-case & regression tests for `rover-store`:
//! monotonic event replay, WAL concurrency, atomic thread projection,
//! FTS5 CJK/symbol search & delete tombstones, and migration idempotency.

use crate::{Store, VaultDocInput};
use rover_protocol::{Thread, ThreadEvent, Worktree};
use serde_json::json;
use std::sync::Arc;
use tempfile::tempdir;

#[test]
fn late_conversation_switches_forks_receipts_and_completion_are_not_first_page_queries() {
    let store = Store::open_in_memory().unwrap();
    store.upsert_thread(Thread {
        id: "long".into(),
        worktree_id: "wt".into(),
        repo_id: "fixture".into(),
        target_id: "local".into(),
        ..Default::default()
    }).unwrap();
    let append = |i: i64, turn, kind: &str, payload| {
        store.append_thread_event(ThreadEvent {
            id: format!("ev{i}"), event_id: i, thread_id: "long".into(), turn,
            kind: kind.into(), payload, timestamp: String::new(),
        }).unwrap();
    };
    append(1, 1, "assistant_message", json!({"text":"old"}));
    for i in 2..=1200 {
        append(i, 1, "tool_result", json!({}));
    }
    append(1201, 1, "context_compacted", json!({"summaryMarkdown":"first"}));
    append(1202, 2, "user_message", json!({"text":"second", "requestId":"key"}));
    append(1203, 2, "assistant_message", json!({"text":"answer"}));
    append(1204, 3, "context_rebuilt", json!({"reason":"notice only"}));
    append(1205, 3, "error", json!({"message":"interrupted"}));
    append(1206, 4, "assistant_message", json!({"text":"latest"}));
    let window = store.conversation_window("long", 200).unwrap();
    assert_eq!(window.iter().map(|e| e.event_id).collect::<Vec<_>>(), [1201,1202,1203,1206]);
    assert_eq!(store.conversation_window("long", 2).unwrap()[0].event_id, 1203);
    assert_eq!(store.accepted_prompt("long", "key").unwrap().unwrap().0, 2);
    assert_eq!(store.assistant_message_through("long", 3).unwrap().as_deref(), Some("ev1203"));
    assert_eq!(store.turn_outcome("long", 3).unwrap(), (false, Some("interrupted".into())));
    assert_eq!(store.turn_outcome("long", 4).unwrap(), (true, None));
    append(1207, 4, "context_rebuilt", json!({"summaryMarkdown":"restart"}));
    assert_eq!(store.recent_conversation("long").unwrap().len(), 1);
    assert!(store.recent_conversation("different").unwrap().is_empty());
    assert_eq!(store.turn_reply("long", 4).unwrap(), (Some("latest".into()), None));
    assert_eq!(
        store.turn_artifact("long", 4).unwrap(),
        Some(crate::TurnArtifact::Reply { event_id: 1206, text: "latest".into() })
    );
    assert_eq!(store.turn_reply("long", 5).unwrap(), (None, None));
    append(1208, 5, "assistant_message", json!({"text":"partial"}));
    append(1209, 5, "error", json!({"message":"interrupted"}));
    append(1210, 5, "assistant_message", json!({"text":"late"}));
    assert_eq!(store.turn_reply("long", 5).unwrap(), (None, Some("interrupted".into())));
}

#[test]
fn last_event_id_pagination_boundaries_and_out_of_range_replay() {
    let store = Store::open_in_memory().unwrap();
    for i in 1..=25 {
        let ev = store
            .append_event("thread:t1", "thread.event", &json!({ "seq": i }))
            .unwrap();
        assert_eq!(ev.event_id, i);
    }
    assert_eq!(store.latest_event_id().unwrap(), 25);

    // Page 1: after=0, limit=10 -> 1..=10, has_more=true
    let (p1, more1) = store.list_events_after(0, 10).unwrap();
    assert_eq!(p1.len(), 10);
    assert!(more1);
    assert_eq!(p1.first().unwrap().event_id, 1);
    assert_eq!(p1.last().unwrap().event_id, 10);

    // Page 2: after=10, limit=10 -> 11..=20, has_more=true
    let (p2, more2) = store.list_events_after(10, 10).unwrap();
    assert_eq!(p2.len(), 10);
    assert!(more2);
    assert_eq!(p2.first().unwrap().event_id, 11);
    assert_eq!(p2.last().unwrap().event_id, 20);

    // Page 3: after=20, limit=10 -> 21..=25, has_more=false
    let (p3, more3) = store.list_events_after(20, 10).unwrap();
    assert_eq!(p3.len(), 5);
    assert!(!more3);
    assert_eq!(p3.first().unwrap().event_id, 21);
    assert_eq!(p3.last().unwrap().event_id, 25);

    // At head and beyond head -> empty, has_more=false
    let (at_head, more_head) = store.list_events_after(25, 10).unwrap();
    assert!(at_head.is_empty());
    assert!(!more_head);
    let (beyond, more_beyond) = store.list_events_after(999, 10).unwrap();
    assert!(beyond.is_empty());
    assert!(!more_beyond);
}

#[test]
fn concurrent_wal_writers_preserve_monotonic_event_ids_without_sqlite_busy() {
    let dir = tempdir().unwrap();
    let db = dir.path().join("wal_concurrent.db");
    let store = Arc::new(Store::open(&db).unwrap());

    std::thread::scope(|s| {
        for worker in 0..6 {
            let st = store.clone();
            s.spawn(move || {
                for step in 0..40 {
                    st.append_event(
                        &format!("worker:{worker}"),
                        "thread.event",
                        &json!({ "worker": worker, "step": step }),
                    )
                    .unwrap();
                }
            });
        }
    });

    assert_eq!(store.latest_event_id().unwrap(), 240);
    let (events, has_more) = store.list_events_after(0, 500).unwrap();
    assert!(!has_more);
    assert_eq!(events.len(), 240);
    for (idx, ev) in events.iter().enumerate() {
        assert_eq!(ev.event_id, (idx + 1) as i64);
    }
}

#[test]
fn append_with_thread_reopen_preserves_projection_status_turns_and_rename() {
    let dir = tempdir().unwrap();
    let db = dir.path().join("projection.db");
    {
        let store = Store::open(&db).unwrap();
        let mut th = Thread {
            id: "th_proj_1".into(),
            worktree_id: "wt_1".into(),
            repo_id: "repo_1".into(),
            target_id: "local".into(),
            title: "Initial".into(),
            provider: "codex".into(),
            model: "gpt-6-luna".into(),
            status: "idle".into(),
            turn_count: 0,
            ..Default::default()
        };
        store.upsert_thread(th.clone()).unwrap();

        th.status = "working".into();
        th.turn_count = 1;
        store
            .append_with_thread(
                "thread:th_proj_1",
                "thread.event",
                &json!({ "kind": "status_changed", "current": "working" }),
                Some(th.clone()),
            )
            .unwrap();

        th.title = "Renamed Session".into();
        th.status = "idle".into();
        th.turn_count = 2;
        store
            .append_with_thread(
                "thread:th_proj_1",
                "thread.event",
                &json!({ "kind": "status_changed", "current": "idle" }),
                Some(th.clone()),
            )
            .unwrap();

        store
            .append_thread_event(ThreadEvent {
                id: "ev_u1".into(),
                event_id: 1,
                thread_id: "th_proj_1".into(),
                turn: 1,
                kind: "user_message".into(),
                timestamp: String::new(),
                payload: json!({ "text": "hello" }),
            })
            .unwrap();
        store
            .append_thread_event(ThreadEvent {
                id: "ev_a1".into(),
                event_id: 2,
                thread_id: "th_proj_1".into(),
                turn: 1,
                kind: "assistant_message".into(),
                timestamp: String::new(),
                payload: json!({ "text": "world" }),
            })
            .unwrap();
    }

    // Reopen from disk: migrations are idempotent and projection matches final state.
    let reopened = Store::open(&db).unwrap();
    let loaded = reopened.get_thread("th_proj_1").unwrap();
    assert_eq!(loaded.title, "Renamed Session");
    assert_eq!(loaded.status, "idle");
    assert_eq!(loaded.turn_count, 2);

    let thread_evs = reopened.list_thread_events("th_proj_1", 0, 50).unwrap();
    assert_eq!(thread_evs.len(), 2);
    assert_eq!(thread_evs[0].kind, "user_message");
    assert_eq!(thread_evs[1].kind, "assistant_message");

    let (durable, _) = reopened.list_events_after(0, 50).unwrap();
    assert_eq!(durable.len(), 2);
}

#[test]
fn fts5_upsert_update_and_delete_eliminate_ghost_hits_across_cjk_and_symbols() {
    let store = Store::open_in_memory().unwrap();
    store
        .upsert_vault_doc(&VaultDocInput {
            doc_id: "doc_1".into(),
            source_kind: "thread".into(),
            ref_id: "th_1".into(),
            thread_id: "th_1".into(),
            title: "修复 ConPTY 滚动锁".into(),
            body: "crates/rover-git/src/checkout_guard.rs 处理中文检索与符号校验".into(),
            file_path: "crates/rover-git/src/checkout_guard.rs".into(),
            mtime_ms: 1000,
            size_bytes: 64,
            updated_at: String::new(),
        })
        .unwrap();

    // Matches symbol & CJK token safely even with punctuation
    let hits = store
        .search_vault_fts("checkout_guard.rs 滚动锁", Some("thread"), 10)
        .unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].doc_id, "doc_1");

    // Wrong source_kind filters out cleanly
    let wrong_kind = store
        .search_vault_fts("checkout_guard", Some("memory"), 10)
        .unwrap();
    assert!(wrong_kind.is_empty());

    // Update doc_1 with completely new terms -> old term must NOT produce ghost hits
    store
        .upsert_vault_doc(&VaultDocInput {
            doc_id: "doc_1".into(),
            source_kind: "thread".into(),
            ref_id: "th_1".into(),
            thread_id: "th_1".into(),
            title: "Updated Title".into(),
            body: "completely_fresh_token_xyz".into(),
            file_path: String::new(),
            mtime_ms: 2000,
            size_bytes: 32,
            updated_at: String::new(),
        })
        .unwrap();
    assert!(store
        .search_vault_fts("checkout_guard", None, 10)
        .unwrap()
        .is_empty());
    assert_eq!(
        store
            .search_vault_fts("completely_fresh_token_xyz", None, 10)
            .unwrap()
            .len(),
        1
    );

    // Delete doc_1 -> zero hits and stats drop to 0
    store.delete_vault_doc("doc_1").unwrap();
    assert!(store
        .search_vault_fts("completely_fresh_token_xyz", None, 10)
        .unwrap()
        .is_empty());
    assert_eq!(store.vault_fts_stats().unwrap().total_docs, 0);
}

#[test]
fn worktree_and_meta_crud_survive_repeated_reopen_idempotently() {
    let dir = tempdir().unwrap();
    let db = dir.path().join("idempotent.db");
    {
        let s = Store::open(&db).unwrap();
        s.set_meta("desk.state", r#"{"version":3}"#).unwrap();
        s.upsert_repository(rover_protocol::Repository {
            id: "repo_alpha".into(),
            name: "alpha-repo".into(),
            path: "/tmp/alpha".into(),
            default_branch: "main".into(),
            ..Default::default()
        })
        .unwrap();
        s.upsert_worktree(Worktree {
            id: "wt_alpha".into(),
            repo_id: "repo_alpha".into(),
            target_id: "local".into(),
            name: "alpha".into(),
            branch: "feat/alpha".into(),
            path: "/tmp/alpha".into(),
            ..Default::default()
        })
        .unwrap();
    }
    // Reopen twice in succession to confirm migrations never clobber existing state
    let s2 = Store::open(&db).unwrap();
    assert_eq!(s2.get_meta("desk.state").unwrap(), r#"{"version":3}"#);
    assert_eq!(s2.count_worktrees().unwrap(), 1);
    drop(s2);

    let s3 = Store::open(&db).unwrap();
    let wt = s3.get_worktree("wt_alpha", false).unwrap();
    assert_eq!(wt.branch, "feat/alpha");
    assert!(s3.delete_worktree("wt_alpha").unwrap());
    assert_eq!(s3.count_worktrees().unwrap(), 0);
}

#[test]
fn prompt_failure_rolls_back_receipt_turn_and_cursor_then_retries_exactly_once() {
    use crate::{PromptReceipt, ScopedReceiptAdmission, ThreadCommand, ThreadLifecycle};
    let store = Store::open_in_memory().unwrap();
    let mut th = Thread {
        id: "atomic".into(), worktree_id: "wt".into(), status: "idle".into(),
        lifecycle: "active".into(), ..Default::default()
    };
    store.upsert_thread(th.clone()).unwrap();
    let receipt = || Some(PromptReceipt { subject: "local", command_id: "request",
        input_digest: "same", node_id:"t", auth_epoch:0 });
    let event = rover_protocol::ThreadEventNotification { event: ThreadEvent {
        id: "first".into(), turn: 1, event_id: 0, timestamp: "2026-01-01T00:00:00Z".into(),
        thread_id: th.id.clone(), kind: "user_message".into(), payload:json!({"text":"Hello","requestId":"request"}),
    }};
    store.lock_conn().execute_batch("CREATE TEMP TRIGGER fail_bubble BEFORE INSERT ON thread_events
        BEGIN SELECT RAISE(ABORT, 'simulated full disk'); END;").unwrap();
    let before = th.clone();
    let err = store.accept_prompt(&mut th,&event,receipt()).unwrap_err();
    assert!(err.to_string().contains("simulated full disk"), "{err}");
    assert_eq!(th, before);
    assert!(store.lookup_scoped_command_receipt("local","request").unwrap().is_none());
    assert_eq!(store.load_thread_aggregate("atomic").unwrap().version,0);
    assert!(store.accepted_prompt("atomic","request").unwrap().is_none());
    store.lock_conn().execute_batch("DROP TRIGGER fail_bubble;").unwrap();
    assert!(matches!(store.accept_prompt(&mut th,&event,receipt()).unwrap(), (ScopedReceiptAdmission::Fresh,Some(_))));
    assert_eq!(th.turn_count,1);
    assert_eq!(store.accepted_prompt("atomic","request").unwrap().unwrap().0,1);
    let mut retry = before.clone();
    assert!(matches!(store.accept_prompt(&mut retry,&event,receipt()).unwrap(),(ScopedReceiptAdmission::Replay(_),None)));
    assert_eq!(store.get_thread("atomic").unwrap().turn_count,1);
    store.execute_thread_command("atomic",None,ThreadCommand::SetLifecycle {
        target: ThreadLifecycle::Archiving, confirm:false, now_ts:0,
    }).unwrap();
    store.execute_thread_command("atomic",None,ThreadCommand::RecordTurnCompleted {
        turn:1,status:"idle".into(),is_plan:false,
    }).unwrap();
    let mut stale = th;
    stale.status = "idle".into();
    store.upsert_thread(stale.clone()).unwrap();
    assert_eq!(store.get_thread("atomic").unwrap().lifecycle,"archived");
    assert!(store.execute_thread_command("atomic",None,ThreadCommand::Purge{confirm:true}).is_err());
    store.execute_thread_command("atomic",None,ThreadCommand::SetLifecycle {
        target: ThreadLifecycle::Trashed,confirm:true,now_ts:1,
    }).unwrap();
    store.execute_thread_command("atomic",None,ThreadCommand::Purge {confirm:true}).unwrap();
    assert!(store.upsert_thread(stale).is_err());
    assert!(store.get_thread("atomic").is_err());
}

#[test]
fn corrupt_snapshot_or_event_must_not_reset_the_queue_or_permit_removal() {
    use crate::{ThreadCommand, ThreadLifecycle};
    let store = Store::open_in_memory().unwrap();
    store.upsert_thread(Thread {id:"safe".into(),..Default::default()}).unwrap();
    store.execute_thread_command("safe",None,ThreadCommand::EnqueuePrompt {
        id:"protected".into(),text:"keep".into(),prompt:None,
    }).unwrap();
    assert!(store.execute_thread_command("safe",None,ThreadCommand::Purge{confirm:true}).is_err());
    store.lock_conn().execute_batch("UPDATE domain_snapshots SET state_json='{}';").unwrap();
    assert!(store.execute_thread_command("safe",None,ThreadCommand::SetLifecycle {
        target:ThreadLifecycle::Trashed,confirm:true,now_ts:1,
    }).is_err());
    assert_eq!(store.rebuild_thread_projection_from_events("safe").unwrap().queue.len(),1);
    store.lock_conn().execute_batch("UPDATE domain_events SET payload_json='{}';").unwrap();
    assert!(store.rebuild_thread_projection_from_events("safe").is_err());
}

#[test]
fn purge_retires_history_search_and_delayed_callbacks_without_deleting_independent_work() {
    use crate::{ThreadCommand as C, ThreadLifecycle as L};
    let store = Store::open_in_memory().unwrap();
    let id = "to_delete";
    let secret = "disposable_draft_never_display";
    let mut th = Thread { id: id.into(),title:secret.into(),..Default::default() };
    store.accept_new_thread(&mut th,None).unwrap();
    let command = |c|store.execute_thread_command(id,None,c);
    let doc = VaultDocInput {
        doc_id:"session-index".into(), source_kind:"thread".into(),
        ref_id:id.into(),thread_id:id.into(),title:secret.into(),body:secret.into(),
        file_path:String::new(),mtime_ms:0,size_bytes:40,updated_at:String::new(),
    };
    store.upsert_vault_doc(&doc).unwrap();
    store.upsert_vault_doc(&VaultDocInput {doc_id:"other-index".into(),thread_id:"independent".into(),
        ref_id:"independent".into(),..doc.clone()}).unwrap();
    command(C::EnqueuePrompt {id:"queue".into(), text:secret.into(),prompt:None}).unwrap();
    command(C::ClearQueue).unwrap();
    command(C::SetLifecycle { target:L::Trashed,confirm:true,now_ts:4 }).unwrap();
    let deleted=command(C::Purge{confirm:true}).unwrap().aggregate;
    assert_eq!(store.search_vault_fts(secret, None, 5).unwrap().len(),1);
    assert!(store.upsert_vault_doc(&doc).is_err());
    assert!(store.upsert_thread(th).is_err());
    assert!(store.append_with_thread(&format!("thread:{id}"),rover_protocol::EVENT_THREAD_EVENT,
        &json!({"message":secret}),None).is_err());
    assert_eq!(deleted.title,"");
    assert_eq!(deleted.lifecycle,L::Purged);
    assert_eq!(deleted,store.rebuild_thread_projection_from_events(id).unwrap());
    assert_eq!(deleted,store.load_thread_aggregate(id).unwrap());
    assert_eq!(store.lock_conn().query_row(
        "SELECT COUNT(*) FROM domain_events WHERE instr(payload_json,?1)>0",
        [secret],|r| r.get::<_,i64>(0)).unwrap(),0);
}

#[test]
fn busy_thread_must_not_disappear_or_be_left_archiving_after_restart() {
    use crate::{ThreadCommand as C, ThreadLifecycle as L};
    let store = Store::open_in_memory().unwrap();
    let id = "in_progress";
    let mut th = Thread {id:id.into(),status:"idle".into(),..Default::default()};
    store.accept_new_thread(&mut th,None).unwrap();
    let command=|c|store.execute_thread_command(id,None,c);
    assert!(command(C::Purge {confirm:true}).is_err());
    command(C::RecordTurnStarted{turn:1}).unwrap();
    let mut th = store.get_thread(id).unwrap();
    th.status="working".into();
    th.turn_count=1;
    store.upsert_thread(th).unwrap();
    assert!(command(C::SetLifecycle{target:L::Trashed,confirm:true,now_ts:50}).is_err());
    command(C::SetLifecycle{target:L::Archiving,confirm:false,now_ts:51}).unwrap();
    command(C::RecordTurnCompleted {turn:1,status:"blocked".into(),is_plan:true}).unwrap();
    assert_eq!(store.get_thread(id).unwrap().lifecycle,"archiving");
    store.mark_orphan_ptys_exited().unwrap();
    let after=store.load_thread_aggregate(id).unwrap();
    assert_eq!(after.status,"idle");
    assert_eq!(after.lifecycle,L::Archived);
    assert_eq!(after.last_plan_turn,1);
    assert_eq!(after,store.rebuild_thread_projection_from_events(id).unwrap());
}

#[test]
fn delayed_pty_creation_cannot_resurrect_an_exited_shell() {
    let store = Store::open_in_memory().unwrap();
    let opening = rover_protocol::PtySession {
        id: "shell".into(),
        status: "running".into(),
        ..Default::default()
    };
    let closed = rover_protocol::PtySession {
        status: "exited".into(),
        exit_code: Some(2),
        exited_at: "2026-12-27T00:00:00Z".into(),
        ..opening.clone()
    };
    store.save_pty_session(&closed).unwrap();
    store.save_pty_session(&opening).unwrap();
    let record: (String, i32, String) = store.lock_conn().query_row(
        "SELECT status, exit_code, exited_at FROM pty_sessions WHERE id='shell'",
        [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    ).unwrap();
    assert_eq!(record, ("exited".into(), 2, closed.exited_at));
}
