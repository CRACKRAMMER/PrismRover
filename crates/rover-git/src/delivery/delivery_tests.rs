use super::merge::{combine, diff};
use super::*;
use rover_platform::Product;
use std::{fs, process::Command, sync::Arc};

fn git(root: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{args:?} {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap()
}
fn manager(top: &Path) -> GitManager {
    let store =
        Arc::new(rover_store::Store::open(top.join("delivery.sqlite").to_str().unwrap()).unwrap());
    let mut cfg = crate::DaemonConfig::default_for_product("prism-rover").unwrap();
    cfg.data_dir = top.join("host").to_string_lossy().into_owned();
    GitManager::new(store, cfg, Product::embedded_prism_rover(), None)
}
fn v(text: &str) -> Image {
    Image {
        text: text.into(),
        executable: false,
    }
}
#[test]
fn exact_lines_empty_files_and_crlf() {
    for a in ["", "\r\n", "a\r\nb\r\nc", "a\nx\nx\n", "x", "α\nβ\nγ\nd"] {
        for b in ["", "\n", "x", "a\nx\nb\n", "α-\nβ\nγ+\nd"] {
            let first = Some(v(a));
            let second = Some(v(b));
            let mut hunks = diff("a", "f", &first, &second).unwrap();
            assert_eq!(combine(&first, &mut hunks), Some(second));
        }
    }
    let base = Some(v("first\nmiddle\nlast"));
    let mut a = diff("a", "f", &base, &Some(v("A\nmiddle\nlast"))).unwrap();
    let b = diff("b", "f", &base, &Some(v("first\nmiddle\nB"))).unwrap();
    a.extend(b);
    assert_eq!(combine(&base, &mut a), Some(Some(v("A\nmiddle\nB"))));
    a.extend(diff("c", "f", &base, &Some(v("C\nmiddle\nlast"))).unwrap());
    assert_eq!(combine(&base, &mut a), None);
}
#[tokio::test]
async fn two_branches_keep_user_index_and_common_dirty_baseline() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("source");
    fs::create_dir_all(source.join("shared")).unwrap();
    git(&source, &["init", "-b", "main"]);
    git(&source, &["config", "user.name", "Test"]);
    git(&source, &["config", "user.email", "test@example.invalid"]);
    fs::write(
        source.join("prover.yaml"),
        "worktree:\n  sharedDirectories:\n    - shared\n",
    )
    .unwrap();
    fs::write(source.join("shared/note"), "private").unwrap();
    fs::write(source.join("a.txt"), "first\nstart\nlast\n").unwrap();
    fs::write(source.join("kept"), "keep\n").unwrap();
    fs::write(source.join(".env"), "dummy").unwrap();
    git(&source, &["add", "."]);
    git(&source, &["commit", "-m", "source"]);
    fs::write(source.join("note.md"), "snapshot").unwrap();
    fs::write(source.join("a.txt"), "partially staged\n").unwrap();
    git(&source, &["add", "a.txt"]);
    let index = git(&source, &["write-tree"]);
    fs::write(source.join("a.txt"), "first\nuser\nlast\n").unwrap();
    let g = manager(dir.path());
    let repo = g
        .open_workspace(source.to_str().unwrap(), "demo", "git")
        .await
        .unwrap();
    let wt = g.delivery_source(&repo.id, "").unwrap();
    let proposal = g.source_snapshot(&wt).await.unwrap();
    git(&source, &["switch", "-qc", "identical-head"]);
    let switched = g.source_snapshot(&wt).await.unwrap();
    assert_ne!(switched.stamp, proposal.stamp);
    assert_eq!(switched.branch, "identical-head");
    git(&source, &["switch", "-q", "main"]);
    assert_eq!(proposal.paths.len(), 2);
    let paths = vec!["a.txt".to_owned(), "note.md".to_owned()];
    let b = g
        .freeze_delivery("race", &wt, &proposal.stamp, Some(&paths))
        .await
        .unwrap();
    let a = g.copy_baseline(&b, "A", "alpha").await.unwrap();
    let c = g.copy_baseline(&b, "B", "beta").await.unwrap();
    let (alpha, beta) = (Path::new(&a.path), Path::new(&c.path));
    for p in [alpha, beta] {
        assert!(!p.join("shared/note").exists());
        assert!(!p.join(".env").exists());
        assert_eq!(fs::read_to_string(p.join("note.md")).unwrap(), "snapshot");
        assert_eq!(
            fs::read_to_string(p.join("a.txt")).unwrap(),
            "first\nuser\nlast\n"
        );
    }
    fs::write(alpha.join("a.txt"), "A\nuser\nNO\n").unwrap();
    git(alpha, &["add", "a.txt"]);
    git(alpha, &["commit", "-m", "completed"]);
    fs::write(beta.join("a.txt"), "first\nuser\nB\n").unwrap();
    fs::write(beta.join("tests.md"), "new file\n").unwrap();
    let left = g.compare_candidate(&b, &a).await.unwrap();
    let right = g.compare_candidate(&b, &c).await.unwrap();
    assert_eq!(left.hunks.len(), 2);
    assert_eq!(right.hunks.len(), 2);
    let mut choices = vec![
        Choice {
            worktree_id: a.id.clone(),
            hunks: left.hunks.iter().map(|h| h.id.clone()).collect(),
        },
        Choice {
            worktree_id: c.id.clone(),
            hunks: right.hunks.iter().map(|h| h.id.clone()).collect(),
        },
    ];
    assert_eq!(
        g.compose_delivery(&b, &wt, &choices)
            .await
            .unwrap()
            .conflicts,
        ["a.txt"]
    );
    choices[0].hunks.truncate(1);
    let plan = g.compose_delivery(&b, &wt, &choices).await.unwrap();
    assert!(plan.conflicts.is_empty());
    let revision = plan.revision.clone();
    let guard = g
        .try_acquire_checkout_lease(&wt.id, "test delivery")
        .unwrap();
    fs::write(source.join("a.txt"), "late edit").unwrap();
    assert!(g
        .publish_delivery("race", plan, &revision, &guard, |_| true)
        .await
        .is_err());
    assert!(!source.join("tests.md").exists());
    fs::write(source.join("a.txt"), "first\nuser\nlast\n").unwrap();
    let plan = g.compose_delivery(&b, &wt, &choices).await.unwrap();
    git(&source, &["add", "note.md"]);
    assert!(g
        .publish_delivery("race", plan, &revision, &guard, |_| panic!(
            "stale preview must not consume confirmation"
        ))
        .await
        .is_err());
    git(&source, &["restore", "--staged", "note.md"]);
    let plan = g.compose_delivery(&b, &wt, &choices).await.unwrap();
    assert!(g
        .publish_delivery("race", plan, &revision, &guard, |_| false)
        .await
        .is_err());
    assert!(g.last_delivery("race").unwrap().is_none());
    let plan = g.compose_delivery(&b, &wt, &choices).await.unwrap();
    let receipt = g
        .publish_delivery("race", plan, &revision, &guard, |_| true)
        .await
        .unwrap();
    assert_eq!(receipt.status, "applied");
    assert_eq!(
        fs::read_to_string(source.join("a.txt")).unwrap(),
        "A\nuser\nB\n"
    );
    assert_eq!(git(&source, &["write-tree"]), index);
    assert_eq!(git(&source, &["branch", "--show-current"]).trim(), "main");
    drop(guard);
    drop(g);
    let g = manager(dir.path());
    let guard = g
        .try_acquire_checkout_lease(&wt.id, "test restore")
        .unwrap();
    fs::write(source.join("tests.md"), "later").unwrap();
    assert!(g
        .preview_restore("race", &receipt.id, &guard)
        .await
        .is_err());
    let conflict = g.inspect_delivery("race").await.unwrap().unwrap();
    assert_eq!(conflict.conflicts, ["tests.md"]);
    assert_eq!(
        fs::read_to_string(source.join("tests.md")).unwrap(),
        "later"
    );
    fs::write(source.join("tests.md"), "new file\n").unwrap();
    let reverse = g
        .preview_restore("race", &receipt.id, &guard)
        .await
        .unwrap();
    assert!(reverse
        .hunks
        .iter()
        .any(|h| h.kind == "delete" && h.path == "tests.md"));
    git(&source, &["switch", "-q", "identical-head"]);
    assert_eq!(
        g.inspect_delivery("race").await.unwrap().unwrap().blocked,
        Some("checkout")
    );
    assert!(g
        .preview_restore("race", &receipt.id, &guard)
        .await
        .is_err());
    assert!(g
        .recover_delivery(
            "race",
            &reverse.receipt_id,
            &reverse.revision,
            &guard,
            || true
        )
        .await
        .is_err());
    git(&source, &["switch", "-q", "main"]);
    git(&source, &["add", "tests.md"]);
    assert_eq!(
        g.inspect_delivery("race").await.unwrap().unwrap().blocked,
        Some("index")
    );
    assert!(g
        .preview_restore("race", &receipt.id, &guard)
        .await
        .is_err());
    assert!(
        g.recover_delivery(
            "race",
            &reverse.receipt_id,
            &reverse.revision,
            &guard,
            || true
        )
        .await
        .is_err(),
        "an older reverse diff must not supersede later staging"
    );
    git(&source, &["restore", "--staged", "tests.md"]);
    let reverse = g
        .preview_restore("race", &receipt.id, &guard)
        .await
        .unwrap();
    assert!(g
        .recover_delivery(
            "race",
            &reverse.receipt_id,
            &reverse.revision,
            &guard,
            || false
        )
        .await
        .is_err());
    assert_eq!(g.last_delivery("race").unwrap().unwrap().status, "applied");
    let recovered = g
        .recover_delivery(
            "race",
            &reverse.receipt_id,
            &reverse.revision,
            &guard,
            || true,
        )
        .await
        .unwrap();
    assert_eq!(recovered.receipt.status, "recovered");
    assert_eq!(
        fs::read_to_string(source.join("a.txt")).unwrap(),
        "first\nuser\nlast\n"
    );
    assert!(!source.join("tests.md").exists());
    assert_eq!(git(&source, &["write-tree"]), index);
}
#[tokio::test]
async fn folder_copies_are_explicit_and_reject_bad_json() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("plain");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("first.json"), "{}").unwrap();
    fs::write(source.join(".env"), "private").unwrap();
    fs::write(source.join("second"), "unselected").unwrap();
    let g = manager(dir.path());
    let r = g
        .open_workspace(source.to_str().unwrap(), "plain", "folder")
        .await
        .unwrap();
    let wt = g.delivery_source(&r.id, "").unwrap();
    let p = g.source_snapshot(&wt).await.unwrap();
    assert_eq!(p.paths.len(), 2);
    assert!(g.freeze_delivery("race", &wt, "", None).await.is_err());
    let b = g
        .freeze_delivery("race", &wt, &p.stamp, Some(&["first.json".into()]))
        .await
        .unwrap();
    let a = g.copy_baseline(&b, "A", "alpha").await.unwrap();
    assert!(!Path::new(&a.path).join("second").exists());
    fs::write(Path::new(&a.path).join("first.json"), "{").unwrap();
    let diff = g.compare_candidate(&b, &a).await.unwrap();
    let chosen = vec![Choice {
        worktree_id: a.id,
        hunks: vec![diff.hunks[0].id.clone()],
    }];
    let plan = g.compose_delivery(&b, &wt, &chosen).await.unwrap();
    assert_eq!(plan.conflicts, ["first.json"]);
    assert_eq!(fs::read_to_string(source.join("first.json")).unwrap(), "{}");
}

thread_local! {
    static ABRUPT_STOP: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

pub(super) fn stop_after_publish_if_armed() {
    if ABRUPT_STOP.get() {
        // Exit the disposable worker without running any Rust drops or finalizing the log.
        std::process::exit(73);
    }
}

#[tokio::test]
async fn restore_recognizes_prepared_batch_after_crash_and_never_replays_it() {
    const WORKER: &str = "PRISM_TEST_ONE_DELIVERY";
    if std::env::var_os(WORKER).is_some() {
        let id = std::io::stdin().lines().next().unwrap().unwrap();
        let root = std::env::current_dir().unwrap();
        let g = manager(&root);
        let guard = g.try_acquire_checkout_lease(&id, "delivery").unwrap();
        let plan = Composition {
            target_id: id.clone(),
            target_branch: String::new(),
            binding: g
                .delivery_binding(&g.get_worktree(&id).unwrap())
                .await
                .unwrap(),
            revision: "bound".into(),
            sources: BTreeMap::new(),
            checks: vec![],
            hunks: vec![],
            conflicts: vec![],
            updates: vec![
                merge::Update {
                    path: "first.txt".into(),
                    before: Some(v("before")),
                    after: Some(v("written")),
                },
                merge::Update {
                    path: "second.txt".into(),
                    before: Some(v("original")),
                    after: Some(v("never written")),
                },
            ],
        };
        ABRUPT_STOP.set(true);
        let result = g
            .publish_delivery("partial", plan, "bound", &guard, |_| true)
            .await;
        panic!("worker returned before simulated power loss: {result:?}");
    }
    use std::io::Write;
    use std::process::Stdio;
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("workspace");
    fs::create_dir_all(&source).unwrap();
    let a = source.join("first.txt");
    let b = source.join("second.txt");
    fs::write(&a, "before").unwrap();
    fs::write(&b, "original").unwrap();
    let g = manager(dir.path());
    let r = g
        .open_workspace(source.to_str().unwrap(), "plain", "folder")
        .await
        .unwrap();
    let wt = g.delivery_source(&r.id, "").unwrap();
    drop(g);
    let mut worker=Command::new(std::env::current_exe().unwrap())
        .arg("--exact")
        .arg("delivery::delivery_tests::restore_recognizes_prepared_batch_after_crash_and_never_replays_it")
        .env(WORKER,"yes").current_dir(dir.path())
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
        .spawn().unwrap();
    writeln!(worker.stdin.take().unwrap(), "{}", wt.id).unwrap();
    let output = worker.wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(73), "{output:?}");
    assert_eq!(fs::read_to_string(&a).unwrap(), "written");
    assert_eq!(fs::read_to_string(&b).unwrap(), "original");
    let open = manager(dir.path());
    let state = open.inspect_delivery("partial").await.unwrap().unwrap();
    assert_eq!(state.receipt.status, "prepared");
    assert_eq!(state.blocked, None);
    assert!(state.conflicts.is_empty());
    assert_eq!(state.original, ["second.txt"]);
    assert_eq!(state.written, ["first.txt"]);
    let guard = open.try_acquire_checkout_lease(&wt.id, "recover").unwrap();
    assert!(open
        .preview_restore("partial", "wrong", &guard)
        .await
        .is_err());
    let reverse = open
        .preview_restore("partial", &state.receipt.id, &guard)
        .await
        .unwrap();
    assert_eq!(reverse.hunks.len(), 1);
    assert_eq!(reverse.hunks[0].path, "first.txt");
    assert_eq!(reverse.unchanged, ["second.txt"]);
    assert_eq!(fs::read_to_string(&b).unwrap(), "original");
    // An interrupted delivery created by a previous version must remain
    // visible without granting it write access to an unverified checkout.
    let key = "delivery.latest:partial";
    let saved = open.store.get_meta(key).unwrap();
    let mut legacy: serde_json::Value = serde_json::from_str(&saved).unwrap();
    legacy.as_object_mut().unwrap().remove("binding");
    open.store.set_meta(key, &legacy.to_string()).unwrap();
    let unavailable = open.inspect_delivery("partial").await.unwrap().unwrap();
    assert_eq!(unavailable.blocked, Some("legacy"));
    assert_eq!(unavailable.receipt.id, state.receipt.id);
    assert!(open
        .preview_restore("partial", &state.receipt.id, &guard)
        .await
        .is_err());
    assert!(open
        .recover_delivery(
            "partial",
            &reverse.receipt_id,
            &reverse.revision,
            &guard,
            || panic!("unknown checkout")
        )
        .await
        .is_err());
    assert_eq!(fs::read_to_string(&a).unwrap(), "written");
    open.store.set_meta(key, &saved).unwrap();
    let recovered = open
        .recover_delivery(
            "partial",
            &reverse.receipt_id,
            &reverse.revision,
            &guard,
            || true,
        )
        .await
        .unwrap();
    assert_eq!(recovered.receipt.status, "recovered");
    assert_eq!(fs::read_to_string(a).unwrap(), "before");
    assert_eq!(fs::read_to_string(b).unwrap(), "original");
    assert!(open
        .recover_delivery(
            "partial",
            &reverse.receipt_id,
            &reverse.revision,
            &guard,
            || true
        )
        .await
        .is_err());
}
#[cfg(unix)]
#[test]
fn publish_rejects_replaced_parent_and_file_links() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("workspace");
    fs::create_dir(&root).unwrap();
    let original = dir.path().join("target");
    fs::write(&original, "unrelated").unwrap();
    symlink(&original, root.join("fake")).unwrap();
    symlink(dir.path(), root.join("linked")).unwrap();
    assert!(journal::publish(
        &root,
        "fake",
        &Some(v("unrelated")),
        &Some(v("replacement"))
    )
    .is_err());
    assert!(journal::publish(&root, "linked/new", &None, &Some(v("new"))).is_err());
    assert_eq!(fs::read_to_string(original).unwrap(), "unrelated");
    assert!(!dir.path().join("new").exists());
}

#[test]
fn swarm_merge_excludes_shared_secret_and_non_regular_paths_on_both_sides() {
    let shared = vec!["reports/private".to_owned()];
    let id = "a".repeat(40);
    let entry = |a: &str, b: &str, name: &str| format!(":{a} {b} {id} {id} M\0{name}\0");
    let good = entry("100644", "100755", "reports/公开 1.sql");
    validate_merge_paths(&good, &shared).unwrap();
    for bad in [
        entry("100644", "100644", "Reports/private/data.csv"),
        entry("100644", "100644", "scratch/.env.local"),
        entry("100644", "100644", "../elsewhere"),
        entry("120000", "100644", "file"),
        entry("100644", "160000", "module"),
        good.trim_end_matches('\0').to_owned(),
        ":100644 100644 M\0oops\0".to_owned(),
    ] {
        assert!(validate_merge_paths(&(good.clone() + &bad), &shared).is_err());
    }
}
