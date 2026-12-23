//! High-entropy edge-case & regression tests for `rover-git`:
//! malformed/binary/rename/CRLF diffs, hidden checkpoints excluding sharedDirectories
//! without polluting `git log`, worktree path-traversal/symlink confinement,
//! fail-closed space cleanup holds, and checkout concurrency guards.

use crate::checkout_guard::{find_busy_threads_in_checkout, CheckoutBusyThread};
use crate::diff_parser::{build_hunk_patch, parse_unified_diff};
use crate::space_cleanup::{execute_worktree_cleanup, CleanupRuntimeContext};
use crate::{CreateWorktreeOptions, DaemonConfig, GitManager};
use rover_platform::Product;
use rover_protocol::Worktree;
use rover_store::Store;
use std::collections::HashSet;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use tempfile::tempdir;

fn run_git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .env("GIT_AUTHOR_NAME", "Tester")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Tester")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).into_owned()
}

#[test]
fn diff_parser_handles_malformed_orphan_headers_binary_rename_crlf_and_eof_markers_without_panic() {
    // Malformed / truncated diff lines BEFORE any `diff --git` header must never panic.
    let malformed = "\
new file mode 100644\n\
deleted file mode 100644\n\
rename from orphan_a.txt\n\
rename to orphan_b.txt\n\
copy from orphan_c.txt\n\
copy to orphan_d.txt\n\
--- a/orphan.txt\n\
+++ b/orphan.txt\n\
@@ -1,2 +1,2 @@\n\
-old\n\
+new\n";
    let parsed_malformed = parse_unified_diff(malformed);
    assert!(parsed_malformed.is_empty());

    // Combined valid sample: CRLF, no-newline-at-EOF, rename, binary, and multi-hunk.
    let valid = "\
diff --git a/old_name.rs b/new_name.rs\r\n\
similarity index 90%\r\n\
rename from old_name.rs\r\n\
rename to new_name.rs\r\n\
--- a/old_name.rs\r\n\
+++ b/new_name.rs\r\n\
@@ -1,3 +1,3 @@\r\n\
 line1\r\n\
-line2\r\n\
+line2_updated\r\n\
 line3\r\n\
\\ No newline at end of file\r\n\
diff --git a/assets/logo.png b/assets/logo.png\r\n\
Binary files a/assets/logo.png and b/assets/logo.png differ\r\n";

    let files = parse_unified_diff(valid);
    assert_eq!(files.len(), 2);
    assert_eq!(files[0].status, "renamed");
    assert_eq!(files[0].old_path, "old_name.rs");
    assert_eq!(files[0].path, "new_name.rs");
    assert_eq!(files[0].additions, 1);
    assert_eq!(files[0].deletions, 1);
    assert_eq!(files[0].hunks.len(), 1);
    let patch = build_hunk_patch(&files[0], 0).unwrap();
    assert!(patch.contains("+line2_updated"));
    assert!(build_hunk_patch(&files[0], 99).is_none());

    assert_eq!(files[1].status, "binary");
    assert!(files[1].hunks.is_empty());
    assert_eq!(files[1].path, "assets/logo.png");
}

#[tokio::test]
async fn hidden_checkpoints_never_pollute_git_log_exclude_shared_dirs_and_preserve_symlinks_on_rollback()
{
    let tmp = tempdir().unwrap();
    let repo_dir = tmp.path().join("repo");
    std::fs::create_dir_all(repo_dir.join("node_modules/heavy")).unwrap();
    std::fs::create_dir_all(repo_dir.join(".cache/build")).unwrap();
    run_git(&repo_dir, &["init", "-b", "main"]);
    std::fs::write(
        repo_dir.join("prover.yaml"),
        "worktree:\n  sharedDirectories:\n    - node_modules\n    - .cache\n",
    )
    .unwrap();
    std::fs::write(repo_dir.join(".gitignore"), "node_modules/\n.cache/\n").unwrap();
    std::fs::write(repo_dir.join("src.txt"), "v1\n").unwrap();
    std::fs::write(
        repo_dir.join("node_modules/heavy/bundle.js"),
        vec![b'z'; 16_384],
    )
    .unwrap();
    std::fs::write(repo_dir.join(".cache/build/blob.bin"), vec![b'c'; 8_192]).unwrap();
    run_git(&repo_dir, &["add", "prover.yaml", ".gitignore", "src.txt"]);
    run_git(&repo_dir, &["commit", "-m", "initial commit"]);

    let store = Arc::new(Store::open_in_memory().unwrap());
    let mut cfg = DaemonConfig::default_for_product("prism-rover").unwrap();
    cfg.data_dir = tmp.path().join("data").to_string_lossy().into_owned();
    let mgr = GitManager::new(store.clone(), cfg, Product::embedded_prism_rover(), None);

    let repo = mgr
        .open_workspace(&repo_dir.to_string_lossy(), "demo", "git")
        .await
        .unwrap();
    let wt = mgr
        .create_worktree(CreateWorktreeOptions {
            repo_id: repo.id.clone(),
            name: "cp-test".into(),
            branch: "wt/cp-test".into(),
            base_branch: "main".into(),
            ..Default::default()
        })
        .await
        .unwrap();

    // Mutate tracked file & add an untracked file in turn 1
    mgr.write_file(&wt.id, "src.txt", "v2\n", "utf8", false)
        .unwrap();
    mgr.write_file(&wt.id, "notes.txt", "turn1 note\n", "utf8", false)
        .unwrap();
    let cp1 = mgr
        .create_checkpoint("th_cp_iso", &wt.id, 1, "turn 1 snapshot")
        .await
        .unwrap();

    // 1) Normal `git log` must STILL contain only the 1 initial commit (zero pollution).
    let log_lines = run_git(Path::new(&wt.path), &["log", "--oneline"]);
    assert_eq!(log_lines.lines().count(), 1, "git log polluted: {log_lines}");

    // 2) Hidden ref tree must exclude both sharedDirectories.
    let tree_files = run_git(
        Path::new(&wt.path),
        &["ls-tree", "-r", "--name-only", &cp1.commit_sha],
    );
    assert!(!tree_files.contains("node_modules"));
    assert!(!tree_files.contains(".cache"));
    assert!(tree_files.contains("src.txt"));
    assert!(tree_files.contains("notes.txt"));

    // 3) Mutate further in turn 2 and add an extra file, then roll back to cp1.
    mgr.write_file(&wt.id, "src.txt", "v3 broken\n", "utf8", false)
        .unwrap();
    mgr.write_file(&wt.id, "extra_turn2.txt", "remove me\n", "utf8", false)
        .unwrap();
    mgr.rollback_checkpoint(&cp1.id).await.unwrap();

    assert_eq!(mgr.read_file(&wt.id, "src.txt").unwrap().content, "v2\n");
    assert_eq!(
        mgr.read_file(&wt.id, "notes.txt").unwrap().content,
        "turn1 note\n"
    );
    assert!(!Path::new(&wt.path).join("extra_turn2.txt").exists());
    // Shared directory symlinks remain intact after rollback!
    assert!(Path::new(&wt.path)
        .join("node_modules/heavy/bundle.js")
        .exists());
    assert!(Path::new(&wt.path).join(".cache/build/blob.bin").exists());
}

#[tokio::test]
async fn worktree_fs_rejects_parent_traversal_and_symlink_escape_on_read_and_write() {
    let tmp = tempdir().unwrap();
    let outside = tmp.path().join("outside_secret.txt");
    std::fs::write(&outside, "TOP_SECRET").unwrap();

    let repo_dir = tmp.path().join("repo");
    std::fs::create_dir_all(&repo_dir).unwrap();
    run_git(&repo_dir, &["init", "-b", "main"]);
    std::fs::write(repo_dir.join("ok.txt"), "safe").unwrap();
    run_git(&repo_dir, &["add", "."]);
    run_git(&repo_dir, &["commit", "-m", "init"]);

    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, repo_dir.join("escape_link.txt")).unwrap();

    let store = Arc::new(Store::open_in_memory().unwrap());
    let mut cfg = DaemonConfig::default_for_product("prism-rover").unwrap();
    cfg.data_dir = tmp.path().join("data").to_string_lossy().into_owned();
    let mgr = GitManager::new(store.clone(), cfg, Product::embedded_prism_rover(), None);
    let repo = mgr
        .open_workspace(&repo_dir.to_string_lossy(), "sec", "git")
        .await
        .unwrap();
    let wts = mgr.list_worktrees(&repo.id).unwrap();
    let wid = &wts[0].id;

    // Parent traversal rejected on read and write
    assert!(mgr.read_file(wid, "../outside_secret.txt").is_err());
    assert!(mgr
        .write_file(wid, "../pwned.txt", "bad", "utf8", false)
        .is_err());

    // Symlink pointing outside worktree rejected on read and write
    #[cfg(unix)]
    {
        assert!(mgr.read_file(wid, "escape_link.txt").is_err());
        assert!(mgr
            .write_file(wid, "escape_link.txt", "overwrite", "utf8", false)
            .is_err());
        assert_eq!(std::fs::read_to_string(&outside).unwrap(), "TOP_SECRET");
    }
}

#[test]
fn space_cleanup_fail_closed_blocks_dirty_untracked_active_holds_and_allows_explicit_ack() {
    let tmp = tempdir().unwrap();
    let repo = tmp.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    run_git(&repo, &["init", "-b", "main"]);
    std::fs::write(repo.join("base.txt"), "base\n").unwrap();
    run_git(&repo, &["add", "."]);
    run_git(&repo, &["commit", "-m", "init"]);

    let wt_dir = tmp.path().join("wt-dirty");
    run_git(
        &repo,
        &["worktree", "add", "-b", "feat/dirty", wt_dir.to_str().unwrap()],
    );
    // Add dirty tracked change + untracked file
    std::fs::write(wt_dir.join("base.txt"), "dirty edit\n").unwrap();
    std::fs::write(wt_dir.join("untracked.tmp"), "new\n").unwrap();

    let wt = Worktree {
        id: "wt_dirty".into(),
        repo_id: "repo_1".into(),
        target_id: "local".into(),
        name: "feat/dirty".into(),
        branch: "feat/dirty".into(),
        path: wt_dir.to_string_lossy().into_owned(),
        is_main: false,
        ..Default::default()
    };

    // 1) Active agent hold is HARD -> cannot be bypassed even if caller tries to acknowledge it!
    let mut active_ctx = CleanupRuntimeContext::default();
    active_ctx
        .active_thread_worktree_ids
        .insert("wt_dirty".into());
    let hard_err = execute_worktree_cleanup(
        &repo,
        "main",
        &wt,
        "remove_worktree",
        &[
            "active_agent".into(),
            "dirty_files".into(),
            "untracked_files".into(),
            "unmerged_branch".into(),
        ],
        &active_ctx,
    )
    .unwrap_err();
    assert!(hard_err.contains("hard safety hold"));
    assert!(wt_dir.exists());

    // 2) Without active agent, soft dirty hold still blocks when unacknowledged (Fail-Closed)
    let idle_ctx = CleanupRuntimeContext::default();
    let soft_err =
        execute_worktree_cleanup(&repo, "main", &wt, "remove_worktree", &[], &idle_ctx)
            .unwrap_err();
    assert!(soft_err.contains("requires explicit acknowledgement"));
    assert!(wt_dir.exists());

    // 3) Explicitly acknowledging all soft holds succeeds and removes worktree cleanly
    let res = execute_worktree_cleanup(
        &repo,
        "main",
        &wt,
        "remove_worktree",
        &[
            "dirty_working_tree".into(),
            "unmerged_branch".into(),
            "unpushed_commits".into(),
        ],
        &idle_ctx,
    )
    .unwrap();
    assert!(res.removed_worktree);
    assert!(!wt_dir.exists());
}

#[test]
fn checkout_guard_catches_nested_subdirs_and_symlinks_across_sibling_worktrees() {
    let tmp = tempdir().unwrap();
    let wt_a = tmp.path().join("wt-a");
    let wt_a_sub = wt_a.join("packages/sub");
    let wt_b = tmp.path().join("wt-b");
    std::fs::create_dir_all(&wt_a_sub).unwrap();
    std::fs::create_dir_all(&wt_b).unwrap();

    #[cfg(unix)]
    let wt_a_alias = {
        let alias = tmp.path().join("wt-a-symlink");
        std::os::unix::fs::symlink(&wt_a, &alias).unwrap();
        alias
    };

    let active = vec![CheckoutBusyThread {
        id: "th_running".into(),
        title: "Refactor".into(),
        worktree_path: wt_a_sub.to_string_lossy().into_owned(),
    }];

    // Parent directory of active thread conflicts
    assert_eq!(
        find_busy_threads_in_checkout(&wt_a.to_string_lossy(), &active).len(),
        1
    );
    // Symlink alias to parent conflicts
    #[cfg(unix)]
    assert_eq!(
        find_busy_threads_in_checkout(&wt_a_alias.to_string_lossy(), &active).len(),
        1
    );
    // Isolated sibling worktree does NOT conflict
    assert!(find_busy_threads_in_checkout(&wt_b.to_string_lossy(), &active).is_empty());

    // Ensure HashSet unused warning isn't hit if cfg(not(unix))
    let _empty: HashSet<String> = HashSet::new();
}
