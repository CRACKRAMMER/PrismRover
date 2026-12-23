//! High-entropy edge-case & regression tests for `rover-store`:
//! monotonic event replay, WAL concurrency, atomic thread projection,
//! FTS5 CJK/symbol search & delete tombstones, and migration idempotency.

use crate::{Store, VaultDocInput};
use rover_protocol::{Thread, ThreadEvent, Worktree};
use serde_json::json;
use std::sync::Arc;
use tempfile::tempdir;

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
