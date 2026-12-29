use crate::{hardening_tests::make_test_agent, manager::PromptOptions};
use std::{sync::atomic::Ordering, time::Duration};

#[derive(Clone, Copy)]
enum Release {
    Confirm,
    ReceiverChanged,
    Never,
}

// A blocking provider teardown cannot be aborted by Tokio. Only the guard
// dropping releases the actual slot. No provider or wall-clock guess should
// take the place of that evidence.
async fn exercise(release: Release) {
    let dir = tempfile::tempdir().unwrap();
    let (manager, store) = make_test_agent(dir.path());
    let mut thread = manager.ensure_rover_thread("api", "", "").unwrap();
    thread.status = "working".into();
    thread.turn_count = 1;
    let id = thread.id.clone();
    store.upsert_thread(thread).unwrap();
    let opts = PromptOptions {
        thread_id: id.clone(),
        text: "Replacement".into(),
        mode: "execute".into(),
        ..Default::default()
    };
    let (ready, started) = tokio::sync::oneshot::channel();
    let (stop, wait) = std::sync::mpsc::channel();
    manager.active_turns.fetch_add(1, Ordering::AcqRel);
    let guard = super::super::ActiveTurnGuard {
        manager: manager.clone(),
        thread_id: id.clone(),
        receipt: None,
        finalized: false,
        delegation_start: None,
    };
    let previous = tokio::task::spawn_blocking(move || {
        let _guard = guard;
        ready.send(()).unwrap();
        let _ = wait.recv_timeout(Duration::from_secs(12));
    });
    manager
        .running_tasks
        .lock()
        .unwrap()
        .insert(id.clone(), previous.abort_handle());
    started.await.unwrap();
    let mut replacing =
        Box::pin(manager.interrupt_and_send(opts.clone(), 1, "replace", "local", None));
    // Let more than the old fixed 120ms delay elapse while teardown is held.
    let still_waiting = tokio::time::timeout(Duration::from_millis(175), &mut replacing).await;
    assert!(still_waiting.is_err(), "{still_waiting:?}");
    assert!(manager.is_thread_running(&id));
    let mut current = store.get_thread(&id).unwrap();
    assert_eq!(current.turn_count, 1);
    assert!(manager.prompt(opts.clone()).await.is_err());
    assert!(manager
        .interrupt_and_send(opts, 1, "racing", "local", None)
        .await
        .is_err());
    if matches!(release, Release::Never) {
        let error = replacing.await.unwrap_err();
        assert!(error.to_string().contains("still stopping"), "{error}");
        assert!(manager.is_thread_running(&id));
        stop.send(()).unwrap();
        previous.await.unwrap();
        assert_eq!(store.get_thread(&id).unwrap().turn_count, 1);
    } else {
        if matches!(release, Release::ReceiverChanged) {
            current.model = "different".into();
            store.upsert_thread(current).unwrap();
        }
        stop.send(()).unwrap();
        previous.await.unwrap();
        let result = replacing.await;
        if matches!(release, Release::ReceiverChanged) {
            assert!(result.unwrap_err().to_string().contains("receiver_drifted"));
            assert_eq!(store.get_thread(&id).unwrap().turn_count, 1);
        } else {
            assert_eq!(result.unwrap().turn, 2);
            manager.cancel_and_wait(&id).await.unwrap();
        }
    }
    assert!(manager.interrupting.lock().unwrap().is_empty());
    assert_eq!(manager.active_turn_count(), 0);
}

#[tokio::test]
async fn interrupt_needs_teardown_confirmation_and_rechecks_the_receiver() {
    exercise(Release::Confirm).await;
    exercise(Release::ReceiverChanged).await;
}

#[tokio::test]
async fn interrupt_timeout_never_accepts_a_replacement_even_after_late_teardown() {
    exercise(Release::Never).await;
}
