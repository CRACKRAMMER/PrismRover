use super::*;
use std::{fs, path::Path};

fn make(path: &Path, data: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, data).unwrap();
}

fn repo() -> (tempfile::TempDir, Worktree) {
    let root = tempfile::tempdir().unwrap();
    let path = root.path();
    tests::run_git(path, &["init", "-b", "main"]);
    make(&path.join("app.rs"), "main");
    make(&path.join("build/tracked.rs"), "source");
    tests::run_git(path, &["add", "."]);
    tests::run_git(path, &["commit", "-m", "base"]);
    let wt = tests::mk_wt("one", path, "main", true);
    (root, wt)
}
fn preview(path: &Path, wt: &Worktree, ctx: &CleanupRuntimeContext) -> WorktreeSpaceEntry {
    analyze_repo_worktrees_space("repo_1", path, "main", std::slice::from_ref(wt), ctx)
        .entries
        .remove(0)
}

#[test]
fn missing_from_index_nested_repository_and_pending_messages_are_protected() {
    let (root, wt) = repo();
    let path = root.path();
    tests::run_git(path, &["rm", "--cached", "build/tracked.rs"]);
    make(&path.join("venv/staged"), "new source");
    tests::run_git(path, &["add", "venv"]);
    make(&path.join("dist/inner/.git"), "gitdir: ../elsewhere");
    make(&path.join("dist/owned"), "new work");
    make(&path.join(".next/child/.git/config"), "unrelated");
    make(&path.join("target/cache"), "temporary");
    let ctx = CleanupRuntimeContext::default();
    let first = preview(path, &wt, &ctx);
    assert_eq!(
        first
            .artifacts
            .iter()
            .map(|a| &a.rel_path)
            .collect::<Vec<_>>(),
        ["target"]
    );
    assert_eq!(first.artifact_bytes, 9);
    let review = ReviewedCleanup {
        mode: "prune_artifacts".into(),
        expected_revision: first.revision.clone(),
        acknowledged_holds: vec![],
    };
    assert!(check_review(&first, &review).is_ok());
    make(&path.join("target/more"), "belongs to a later task");
    let changed = preview(path, &wt, &ctx);
    assert!(check_review(&changed, &review)
        .unwrap_err()
        .contains("expired"));
    for c in [
        CleanupRuntimeContext {
            queued_worktree_ids: [wt.id.clone()].into(),
            ..Default::default()
        },
        CleanupRuntimeContext {
            active_workflow_worktree_ids: [wt.id.clone()].into(),
            ..Default::default()
        },
    ] {
        let report =
            analyze_repo_worktrees_space("repo_1", path, "main", std::slice::from_ref(&wt), &c);
        assert_eq!(report.total_reclaimable_bytes, 0);
        assert!(!report.entries[0].can_prune_artifacts);
        assert!(execute_worktree_cleanup(path, "main", &wt, "prune_artifacts", &[], &c).is_err());
    }
    assert!(path.join("target/cache").exists());
    let done = execute_worktree_cleanup(path, "main", &wt, "prune_artifacts", &[], &ctx).unwrap();
    assert_eq!(done.removed_paths, ["target"]);
    for file in [
        "dist/owned",
        "dist/inner/.git",
        ".next/child/.git/config",
        "build/tracked.rs",
        "venv/staged",
    ] {
        assert!(path.join(file).is_file());
    }
}

// Use stdin to preserve raw Git path bytes even on volumes that can't store them.
#[cfg(unix)]
fn stage_non_utf8_path(path: &Path) {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let blob = probe::read(path, &["rev-parse", "HEAD:app.rs"]).unwrap();
    let mut index = Command::new("git")
        .current_dir(path)
        .args(["update-index", "-z", "--index-info"])
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let mut record = format!("100644 {}\t", String::from_utf8(blob).unwrap().trim()).into_bytes();
    record.extend_from_slice(b"other/dist/opaque-\xff\0");
    index.stdin.take().unwrap().write_all(&record).unwrap();
    assert!(index.wait().unwrap().success());
    assert!(probe::read(path, &["ls-files", "-z"])
        .unwrap()
        .contains(&0xff));
}

#[cfg(unix)]
#[test]
fn nonportable_names_never_alias_another_directory() {
    use std::os::unix::ffi::OsStrExt;
    let (root, wt) = repo();
    let path = root.path();
    make(&path.join("other/dist/source"), "real source");
    make(&path.join(r"other\dist/cache"), "wrong path");
    let ctx = CleanupRuntimeContext::default();
    assert!(!preview(path, &wt, &ctx).can_prune_artifacts);
    assert!(execute_worktree_cleanup(path, "main", &wt, "prune_artifacts", &[], &ctx).is_err());
    fs::remove_dir_all(path.join(r"other\dist")).unwrap();
    for name in ["line\nbreak", "line\rbreak"] {
        let file = path.join(name);
        make(&file, "keep");
        assert!(!preview(path, &wt, &ctx).can_prune_artifacts);
        assert!(execute_worktree_cleanup(path, "main", &wt, "prune_artifacts", &[], &ctx).is_err());
        fs::remove_file(file).unwrap();
    }
    let file = path.join(std::ffi::OsStr::from_bytes(b"opaque-\xff"));
    match fs::write(&file, "keep") {
        Ok(()) => {
            assert!(!preview(path, &wt, &ctx).can_prune_artifacts);
            assert!(
                execute_worktree_cleanup(path, "main", &wt, "prune_artifacts", &[], &ctx).is_err()
            );
            fs::remove_file(file).unwrap();
        }
        // APFS rejects invalid UTF-8 at creation. The same bytes can still
        // arrive in Git metadata from another filesystem.
        Err(e) => assert_eq!(
            e.raw_os_error(),
            Some(rustix::io::Errno::ILSEQ.raw_os_error())
        ),
    }
    assert!(preview(path, &wt, &ctx).can_prune_artifacts);
    stage_non_utf8_path(path);
    assert!(!preview(path, &wt, &ctx).can_prune_artifacts);
    assert!(execute_worktree_cleanup(path, "main", &wt, "prune_artifacts", &[], &ctx).is_err());
    assert_eq!(
        fs::read_to_string(path.join("other/dist/source")).unwrap(),
        "real source"
    );
}

#[test]
fn analysis_does_not_leave_synthetic_commits() {
    let (root, _) = repo();
    let path = root.path();
    tests::run_git(path, &["checkout", "-b", "test/squash"]);
    make(&path.join("app.rs"), "feature");
    tests::run_git(path, &["commit", "-am", "feature"]);
    let objects = || probe::read(path, &["count-objects", "-v"]).unwrap();
    let before = objects();
    assert!(!probe::merged(path, "main").unwrap());
    assert_eq!(objects(), before);
}
