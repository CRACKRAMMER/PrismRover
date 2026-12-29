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
    run_git(&repo_dir, &["config", "core.autocrlf", "false"]);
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

    // 3) Mutate further in turn 2, add an unrelated untracked file, then roll back to cp1.
    //    P0-06: unrelated untracked files MUST be preserved rather than wiped by `git clean -fd`.
    mgr.write_file(&wt.id, "src.txt", "v3 broken\n", "utf8", false)
        .unwrap();
    mgr.write_file(&wt.id, "extra_turn2.txt", "keep untracked\n", "utf8", false)
        .unwrap();
    mgr.rollback_checkpoint(&cp1.id).await.unwrap();

    assert_eq!(mgr.read_file(&wt.id, "src.txt").unwrap().content, "v2\n");
    assert_eq!(
        mgr.read_file(&wt.id, "notes.txt").unwrap().content,
        "turn1 note\n"
    );
    assert_eq!(
        mgr.read_file(&wt.id, "extra_turn2.txt").unwrap().content,
        "keep untracked\n",
        "unrelated untracked file must be preserved on rollback"
    );
    // Shared directory symlinks remain intact after rollback!
    assert!(Path::new(&wt.path)
        .join("node_modules/heavy/bundle.js")
        .exists());
    assert!(Path::new(&wt.path).join(".cache/build/blob.bin").exists());
    #[cfg(unix)]
    {
        let rel = "node_modules/heavy/bundle.js";
        // A configured link covers its original directory only. Moving the
        // source and inserting a second link must not extend the grant.
        assert_eq!(mgr.read_file(&wt.id, rel).unwrap().content.len(), 16_384);
        let source = repo_dir.join("node_modules");
        let replacement = tmp.path().join("outside");
        std::fs::rename(&source, &replacement).unwrap();
        std::os::unix::fs::symlink(&replacement, &source).unwrap();
        assert!(mgr.read_file(&wt.id, rel).is_err());
        assert!(mgr.write_file(&wt.id, rel, "bad", "utf8", false).is_err());
        assert_eq!(std::fs::read(replacement.join("heavy/bundle.js")).unwrap().len(), 16_384);
    }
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

    // The first lock holder wins, including aliases of child paths.
    let first_writer=mgr.try_checkout_activity(&wts[0].path,"turn").unwrap();
    let nested=repo_dir.join("nested");
    std::fs::create_dir_all(&nested).unwrap();
    let second=mgr.try_checkout_activity(nested.to_str().unwrap(),"save").unwrap();
    assert!(mgr.try_acquire_checkout_lease(wid,"restore").is_err());
    drop(first_writer);
    assert!(mgr.try_acquire_checkout_lease(wid,"restore").is_err());
    assert!(mgr.try_review_checkout(wid, "judge").is_err());
    drop(second);

    // Both reads protect the full checkout, even after one of them exits.
    let comparison = mgr.try_review_checkout(wid, "comparison").unwrap();
    let judging = mgr.try_review_checkout(wid, "judge").unwrap();
    assert_eq!(comparison.canonical_path(), judging.canonical_path());
    assert!(mgr.try_acquire_checkout_lease(wid, "restore").is_err());
    assert!(mgr.try_terminal_activity(nested.to_str().unwrap()).is_err());
    drop(comparison);
    assert!(mgr.try_checkout_activity(nested.to_str().unwrap(), "turn").is_err());
    assert!(mgr.write_file(wid, "ok.txt", "blocked", "utf8", false).is_err());
    assert!(mgr.try_acquire_checkout_lease(wid, "restore").is_err());
    drop(judging);

    let lease=mgr.try_acquire_checkout_lease(wid,"restore").unwrap();
    assert!(mgr.try_review_checkout(wid, "comparison").is_err());
    assert!(mgr.try_checkout_activity(nested.to_str().unwrap(),"new turn").is_err());
    assert!(mgr.write_file(wid,"ok.txt","do not save","utf8",false).is_err());
    assert!(mgr.stage(wid,&["ok.txt".into()],false).await.is_err());
    assert!(mgr.try_terminal_activity(nested.to_str().unwrap()).is_err());
    drop(lease);
    let shell=mgr.try_terminal_activity(nested.to_str().unwrap()).unwrap();
    let lease=mgr.try_acquire_checkout_lease(wid,"remove worktree").unwrap();
    assert!(lease.require_no_local_terminal().is_err());
    drop(shell);
    assert!(lease.require_no_local_terminal().is_ok());
    drop(lease);
    let yaml=repo_dir.join("prover.yaml");
    std::fs::write(&yaml,"worktree: [").unwrap();
    assert!(mgr.create_checkpoint("cfg",wid,1,"blocked").await.is_err());
    std::fs::remove_file(yaml).unwrap();

    // A missing selection must never expand to all changes. Git pathspec
    // metacharacters in an actual filename must match that filename only.
    std::fs::write(repo_dir.join("ok.txt"), "edited").unwrap();
    std::fs::write(repo_dir.join("[o]k.txt"), "pending").unwrap();
    assert!(mgr.stage(wid,&[],false).await.is_err());
    assert!(mgr.unstage(wid,&[],false).await.is_err());
    assert!(mgr.stage(wid,&["ok.txt".into()],true).await.is_err());
    assert!(mgr.stage(wid,&[".".into()],false).await.is_err());
    mgr.stage(wid,&["[o]k.txt".into()],false).await.unwrap();
    assert_eq!(run_git(&repo_dir,&["diff","--cached","--name-only"]).trim(),"[o]k.txt");
    let all = || crate::DiffOptions { worktree_id: wid.clone(), base_ref:"HEAD".into(),
        include_images:true, ..Default::default() };
    let first=mgr.diff(all()).await.unwrap();
    let old=first.files.iter().find(|f| f.path=="ok.txt").unwrap();
    assert_eq!(old.review_revision.len(),64);
    assert!(first.files.iter().any(|f| f.path=="[o]k.txt"));
    std::fs::write(repo_dir.join("ok.txt"),"changed again").unwrap();
    let second=mgr.diff(all()).await.unwrap();
    assert_ne!(old.review_revision,second.files.iter().find(|f| f.path=="ok.txt").unwrap().review_revision);
    assert!(mgr.diff(crate::DiffOptions {base_ref:"--stat".into(),..all()}).await.is_err());
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside,repo_dir.join("linked.png")).unwrap();
        let preview=mgr.diff(all()).await.unwrap();
        assert!(!preview.files.iter().any(|f|f.path=="linked.png"||f.path=="escape_link.txt"));
    }

    #[cfg(unix)]
    {
        // Existing and new files under an alias must have the same rules as
        // their real destinations. Never replace a live socket with text.
        std::os::unix::fs::symlink(".git",repo_dir.join("metadata")).unwrap();
        assert!(mgr.read_file(wid,"metadata/HEAD").is_err());
        assert!(mgr.list_tree(wid,"metadata").is_err());
        assert!(mgr.write_file(wid,"metadata/probe","unexpected","utf8",false).is_err());
        assert!(!repo_dir.join(".git/probe").exists());
        let _socket=std::os::unix::net::UnixListener::bind(repo_dir.join("active.sock")).unwrap();
        assert!(mgr.write_file(wid,"active.sock","unexpected","utf8",false).is_err());
        use std::os::unix::fs::FileTypeExt;
        assert!(repo_dir.join("active.sock").metadata().unwrap().file_type().is_socket());
    }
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
    let wt_dir = wt_dir.canonicalize().unwrap();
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

#[tokio::test]
async fn worktree_rejects_flag_injection_symlink_escape_and_fail_open_dirty_remove() {
    let tmp = tempfile::tempdir().unwrap();
    let outside = tmp.path().join("outside-secret");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("token.txt"), "top-secret").unwrap();

    let repo_dir = tmp.path().join("repo");
    std::fs::create_dir_all(&repo_dir).unwrap();
    let run = |args: &[&str]| {
        let out = std::process::Command::new("git")
            .current_dir(&repo_dir)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run(&["init", "-b", "main"]);
    run(&["config", "user.email", "test@prismrover.dev"]);
    run(&["config", "user.name", "Tester"]);
    std::fs::write(repo_dir.join("README.md"), "# demo\n").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, repo_dir.join("escape_link")).unwrap();
    std::fs::write(
        repo_dir.join("prover.yaml"),
        "worktree:\n  sharedDirectories:\n    - escape_link\n    - ../outside-secret\n",
    )
    .unwrap();
    run(&["add", "README.md", "prover.yaml"]);
    run(&["commit", "-m", "init"]);

    let store = Arc::new(Store::open(":memory:").unwrap());
    let mut cfg = DaemonConfig::default_for_product("prism-rover").unwrap();
    cfg.data_dir = tmp.path().join("data").to_string_lossy().into_owned();
    let mgr = GitManager::new(store.clone(), cfg, Product::embedded_prism_rover(), None);
    let repo = mgr
        .open_workspace(repo_dir.to_str().unwrap(), "repo", "git")
        .await
        .unwrap();

    // 1) Branch / baseBranch / remote flag injection must be rejected
    assert!(mgr
        .create_worktree(CreateWorktreeOptions {
            repo_id: repo.id.clone(),
            branch: "--upload-pack=evil".into(),
            base_branch: "main".into(),
            name: "bad".into(),
            target_id: "local".into(),
            run_setup: false,
            trust_setup: false,
        })
        .await
        .is_err());
    assert!(mgr
        .create_worktree(CreateWorktreeOptions {
            repo_id: repo.id.clone(),
            branch: "wt/good".into(),
            base_branch: "--orphan".into(),
            name: "bad2".into(),
            target_id: "local".into(),
            run_setup: false,
            trust_setup: false,
        })
        .await
        .is_err());

    // 2) Symlink escaping outside repo must NOT be linked into the worktree
    let wt = mgr
        .create_worktree(CreateWorktreeOptions {
            repo_id: repo.id.clone(),
            branch: "wt/safe".into(),
            base_branch: "main".into(),
            name: "safe".into(),
            target_id: "local".into(),
            run_setup: false,
            trust_setup: false,
        })
        .await
        .unwrap();
    assert!(wt.shared_links.is_empty(), "escaping shared dir must be skipped");
    assert!(!Path::new(&wt.path).join("escape_link").exists());

    // 3) Push rejects leading `-` remote flag injection
    assert!(mgr
        .push(crate::PushOptions {
            worktree_id: wt.id.clone(),
            remote: "--receive-pack=evil".into(),
            branch: "wt/safe".into(),
            set_upstream: false,
            force_with_lease: false,
            expected_commit_sha: String::new(),
        })
        .await
        .is_err());

    // 4) Removing a dirty worktree with force=false must FAIL CLOSED and keep the DB row
    std::fs::write(Path::new(&wt.path).join("README.md"), "dirty-uncommitted\n").unwrap();
    assert!(
        mgr.remove_worktree(&wt.id, false, false).await.is_err(),
        "dirty worktree must not be silently dropped when force=false"
    );
    assert!(
        mgr.get_worktree(&wt.id).is_ok(),
        "worktree DB row must remain intact after failed non-force removal"
    );
    // Force removal succeeds cleanly
    assert!(mgr.remove_worktree(&wt.id, true, false).await.unwrap());
}

#[cfg(unix)]
fn write_git_wrapper(dir: &Path, name: &str, script_body: &str) -> String {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join(name);
    let content = format!("#!/bin/sh\n{script_body}\nexec git \"$@\"\n");
    std::fs::write(&path, content).unwrap();
    let mut perms = std::fs::metadata(&path).unwrap().permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&path, perms).unwrap();
    path.to_string_lossy().into_owned()
}

#[cfg(unix)]
#[tokio::test]
async fn p0_05_checkpoint_aborts_on_shared_dir_exclusion_failure_and_residual_leak() {
    let tmp = tempdir().unwrap();
    let repo_dir = tmp.path().join("repo-p005");
    std::fs::create_dir_all(repo_dir.join(".cache/data")).unwrap();
    std::fs::create_dir_all(repo_dir.join("node_modules/pkg")).unwrap();
    run_git(&repo_dir, &["init", "-b", "main"]);
    std::fs::write(
        repo_dir.join("prover.yaml"),
        "worktree:\n  sharedDirectories:\n    - .cache\n    - node_modules\n",
    )
    .unwrap();
    std::fs::write(repo_dir.join("app.txt"), "v1\n").unwrap();
    std::fs::write(repo_dir.join(".cache/data/entry.bin"), "secret-cache").unwrap();
    std::fs::write(repo_dir.join("node_modules/pkg/index.js"), "module.exports=1;\n").unwrap();
    // Deliberately track `.cache/data/entry.bin` so `git rm --cached` is required to strip it.
    run_git(
        &repo_dir,
        &["add", "prover.yaml", "app.txt", ".cache/data/entry.bin"],
    );
    run_git(&repo_dir, &["commit", "-m", "init"]);

    let store = Arc::new(Store::open_in_memory().unwrap());
    let mut cfg = DaemonConfig::default_for_product("prism-rover").unwrap();
    cfg.data_dir = tmp.path().join("data").to_string_lossy().into_owned();
    let mut mgr = GitManager::new(store.clone(), cfg.clone(), Product::embedded_prism_rover(), None);
    let repo = mgr
        .open_workspace(&repo_dir.to_string_lossy(), "p005", "git")
        .await
        .unwrap();
    let wt = mgr
        .create_worktree(CreateWorktreeOptions {
            repo_id: repo.id.clone(),
            name: "p005-wt".into(),
            branch: "wt/p005".into(),
            base_branch: "main".into(),
            ..Default::default()
        })
        .await
        .unwrap();

    // Baseline valid turn-1 checkpoint
    let cp1 = mgr
        .create_checkpoint("th_p005", &wt.id, 1, "baseline")
        .await
        .unwrap();
    let real_index_before = run_git(Path::new(&wt.path), &["write-tree"]).trim().to_string();

    // Case A: `git rm --cached` exits non-zero -> MUST abort cleanly and leave existing ref untouched.
    mgr.write_file(&wt.id, "app.txt", "v2-fail-rm\n", "utf8", false)
        .unwrap();
    mgr.git_bin = write_git_wrapper(
        tmp.path(),
        "git-fail-rm.sh",
        "if [ \"$1\" = \"rm\" ]; then echo 'simulated rm failure' >&2; exit 1; fi",
    );
    let fail_rm = mgr
        .create_checkpoint("th_p005", &wt.id, 1, "should fail on rm error")
        .await;
    assert!(
        fail_rm.is_err(),
        "P0-05: create_checkpoint MUST fail when excluding sharedDirectories fails"
    );
    let ref_after_a = run_git(Path::new(&wt.path), &["rev-parse", &cp1.git_ref])
        .trim()
        .to_string();
    assert_eq!(ref_after_a, cp1.commit_sha, "existing checkpoint ref must not move");
    assert_eq!(
        run_git(Path::new(&wt.path), &["write-tree"]).trim(),
        real_index_before,
        "real index must remain untouched"
    );
    assert_eq!(mgr.read_file(&wt.id, "app.txt").unwrap().content, "v2-fail-rm\n");

    // Case B: `git rm --cached` exits 0 without removing shared dir -> post-exclusion ls-files MUST catch leak!
    mgr.git_bin = write_git_wrapper(
        tmp.path(),
        "git-noop-rm.sh",
        "if [ \"$1\" = \"rm\" ]; then exit 0; fi",
    );
    let leak_res = mgr
        .create_checkpoint("th_p005", &wt.id, 2, "must catch residual leak")
        .await;
    assert!(
        leak_res.is_err(),
        "P0-05: create_checkpoint MUST fail when sharedDirectories entries remain in temp index"
    );
    let ref2_check = Command::new("git")
        .current_dir(&wt.path)
        .args(["rev-parse", "--verify", "--quiet", "refs/prover/checkpoints/th_p005/2"])
        .output()
        .unwrap();
    assert!(
        !ref2_check.status.success(),
        "turn 2 checkpoint ref must NOT be created when shared dir leaked"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn p0_06_rollback_preview_backup_failure_preserves_real_index_untracked_and_shared_dirs() {
    let tmp = tempdir().unwrap();
    let repo_dir = tmp.path().join("repo-p006");
    std::fs::create_dir_all(repo_dir.join("node_modules/pkg")).unwrap();
    run_git(&repo_dir, &["init", "-b", "main"]);
    run_git(&repo_dir, &["config", "core.autocrlf", "false"]);
    std::fs::write(
        repo_dir.join("prover.yaml"),
        "worktree:\n  sharedDirectories:\n    - node_modules\n",
    )
    .unwrap();
    std::fs::write(repo_dir.join(".gitignore"), "node_modules/\n").unwrap();
    std::fs::write(repo_dir.join("app.txt"), "v1\n").unwrap();
    std::fs::write(repo_dir.join("node_modules/pkg/lib.js"), "shared\n").unwrap();
    run_git(&repo_dir, &["add", "prover.yaml", ".gitignore", "app.txt"]);
    run_git(&repo_dir, &["commit", "-m", "init"]);

    let store = Arc::new(Store::open_in_memory().unwrap());
    let mut cfg = DaemonConfig::default_for_product("prism-rover").unwrap();
    cfg.data_dir = tmp.path().join("data").to_string_lossy().into_owned();
    let mut mgr = GitManager::new(store.clone(), cfg, Product::embedded_prism_rover(), None);
    let repo = mgr
        .open_workspace(&repo_dir.to_string_lossy(), "p006", "git")
        .await
        .unwrap();
    let wt = mgr
        .create_worktree(CreateWorktreeOptions {
            repo_id: repo.id.clone(),
            name: "p006-wt".into(),
            branch: "wt/p006".into(),
            base_branch: "main".into(),
            ..Default::default()
        })
        .await
        .unwrap();

    // Turn 1 checkpoint
    mgr.write_file(&wt.id, "app.txt", "v2-cp1\n", "utf8", false)
        .unwrap();
    mgr.write_file(&wt.id, "notes.txt", "turn1-note\n", "utf8", false)
        .unwrap();
    let cp1 = mgr
        .create_checkpoint("th_p006", &wt.id, 1, "turn 1")
        .await
        .unwrap();

    // Diverge staged index, working tree, newly staged file, and unrelated untracked file
    mgr.write_file(&wt.id, "app.txt", "v3-staged\n", "utf8", false)
        .unwrap();
    run_git(Path::new(&wt.path), &["add", "app.txt"]);
    mgr.write_file(&wt.id, "app.txt", "v4-unstaged\n", "utf8", false)
        .unwrap();
    mgr.write_file(&wt.id, "staged_new.txt", "brand-new-staged\n", "utf8", false)
        .unwrap();
    run_git(Path::new(&wt.path), &["add", "staged_new.txt"]);
    mgr.write_file(&wt.id, "unrelated_untracked.txt", "user-private-notes\n", "utf8", false)
        .unwrap();

    let index_tree_before = run_git(Path::new(&wt.path), &["write-tree"]).trim().to_string();

    // 1) Preview MUST return non-empty revision, changed, and exact staged count (2 staged files)
    let preview = mgr.preview_rollback(&cp1.id).await.unwrap();
    let preview_val = serde_json::to_value(&preview).unwrap();
    assert!(
        preview_val
            .get("revision")
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.is_empty()),
        "P0-06: preview_rollback must return non-empty revision: {preview_val}"
    );
    assert_eq!(
        preview_val.get("staged").and_then(|v| v.as_u64()),
        Some(2),
        "P0-06: preview_rollback must report exact staged count: {preview_val}"
    );
    assert!(
        preview_val
            .get("changed")
            .and_then(|v| v.as_u64())
            .is_some_and(|n| n >= 1),
        "P0-06: preview_rollback must report changed count: {preview_val}"
    );

    // 2) Stale expectedRevision MUST be rejected with Conflict and ZERO writes
    let stale_rev = preview.revision.clone();
    mgr.write_file(&wt.id, "app.txt", "v5-drifted\n", "utf8", false)
        .unwrap();
    let drift_err = mgr
        .rollback_checkpoint_checked(&cp1.id, Some(&stale_rev), None, None)
        .await
        .unwrap_err();
    assert!(
        matches!(drift_err, crate::GitError::Conflict(_)),
        "P0-06: drifted revision must fail with Conflict, got: {drift_err:?}"
    );
    assert_eq!(
        mgr.read_file(&wt.id, "app.txt").unwrap().content,
        "v5-drifted\n",
        "working tree must remain untouched on revision drift"
    );
    assert_eq!(
        run_git(Path::new(&wt.path), &["write-tree"]).trim(),
        index_tree_before,
        "real index must remain untouched on revision drift"
    );

    // 3) Backup failure MUST abort with ZERO mutation to working tree or real index
    let fresh_preview = mgr.preview_rollback(&cp1.id).await.unwrap();
    assert_ne!(
        fresh_preview.revision, stale_rev,
        "revision fingerprint must change after disk edit"
    );
    mgr.git_bin = write_git_wrapper(
        tmp.path(),
        "git-fail-backup.sh",
        "if [ \"$1\" = \"update-ref\" ]; then echo 'backup ref blocked' >&2; exit 1; fi",
    );
    let backup_fail = mgr
        .rollback_checkpoint_checked(&cp1.id, Some(&fresh_preview.revision), None, None)
        .await;
    assert!(
        backup_fail.is_err(),
        "P0-06: rollback MUST fail when safety backup ref creation fails"
    );
    assert_eq!(
        mgr.read_file(&wt.id, "app.txt").unwrap().content,
        "v5-drifted\n",
        "working tree must remain untouched when backup fails"
    );
    assert_eq!(
        run_git(Path::new(&wt.path), &["write-tree"]).trim(),
        index_tree_before,
        "real index must remain untouched when backup fails"
    );
    assert!(
        Path::new(&wt.path).join("unrelated_untracked.txt").exists(),
        "unrelated untracked file must remain untouched when backup fails"
    );

    // 4) Successful rollback MUST create verifiable backupRef and preserve real index,
    //    unrelated untracked file, newly staged file, and shared dirs
    mgr.git_bin = "git".to_string();
    let rb = mgr
        .rollback_checkpoint_checked(&cp1.id, Some(&fresh_preview.revision), None, None)
        .await
        .unwrap();
    assert!(
        rb.backup_ref.starts_with("refs/prover/backups/"),
        "expected backup ref, got {}",
        rb.backup_ref
    );
    let backup_exists = Command::new("git")
        .current_dir(&wt.path)
        .args(["rev-parse", "--verify", "--quiet", &rb.backup_ref])
        .output()
        .unwrap();
    assert!(backup_exists.status.success(), "backup ref must exist in git");
    assert_eq!(mgr.read_file(&wt.id, "app.txt").unwrap().content, "v2-cp1\n");
    assert_eq!(mgr.read_file(&wt.id, "notes.txt").unwrap().content, "turn1-note\n");
    assert_eq!(
        run_git(Path::new(&wt.path), &["write-tree"]).trim(),
        index_tree_before,
        "P0-06: real Git index tree MUST be preserved byte-for-byte on rollback"
    );
    assert_eq!(
        run_git(Path::new(&wt.path), &["show", ":app.txt"]),
        "v3-staged\n",
        "P0-06: staged blob for app.txt MUST be preserved"
    );
    assert_eq!(
        run_git(Path::new(&wt.path), &["show", ":staged_new.txt"]),
        "brand-new-staged\n",
        "P0-06: newly staged file in index MUST be preserved"
    );
    assert_eq!(
        mgr.read_file(&wt.id, "unrelated_untracked.txt").unwrap().content,
        "user-private-notes\n",
        "P0-06: unrelated untracked file MUST be preserved"
    );
    assert!(
        Path::new(&wt.path).join("node_modules/pkg/lib.js").exists(),
        "P0-06: sharedDirectories symlink MUST be preserved"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn p0_03_remove_worktree_restores_shared_links_and_watcher_when_forced_remove_fails() {
    let tmp = tempdir().unwrap();
    let repo_dir = tmp.path().join("repo-p003-rm");
    std::fs::create_dir_all(repo_dir.join("node_modules/pkg")).unwrap();
    run_git(&repo_dir, &["init", "-b", "main"]);
    std::fs::write(
        repo_dir.join("prover.yaml"),
        "worktree:\n  sharedDirectories:\n    - node_modules\n",
    )
    .unwrap();
    std::fs::write(repo_dir.join(".gitignore"), "node_modules/\n").unwrap();
    std::fs::write(repo_dir.join("app.txt"), "base\n").unwrap();
    std::fs::write(repo_dir.join("node_modules/pkg/index.js"), "ok\n").unwrap();
    run_git(&repo_dir, &["add", "prover.yaml", ".gitignore", "app.txt"]);
    run_git(&repo_dir, &["commit", "-m", "init"]);

    let store = Arc::new(Store::open_in_memory().unwrap());
    let mut cfg = DaemonConfig::default_for_product("prism-rover").unwrap();
    cfg.data_dir = tmp.path().join("data").to_string_lossy().into_owned();
    let mut mgr = GitManager::new(store.clone(), cfg, Product::embedded_prism_rover(), None);
    let repo = mgr
        .open_workspace(&repo_dir.to_string_lossy(), "p003-rm", "git")
        .await
        .unwrap();
    let wt = mgr
        .create_worktree(CreateWorktreeOptions {
            repo_id: repo.id.clone(),
            name: "feat-rm".into(),
            branch: "wt/feat-rm".into(),
            base_branch: "main".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    mgr.watch_worktree(&wt.id).unwrap();
    assert!(mgr.has_watcher(&wt.id));
    assert!(Path::new(&wt.path).join("node_modules").symlink_metadata().is_ok());

    // Simulate `git worktree remove --force` failing
    mgr.git_bin = write_git_wrapper(
        tmp.path(),
        "git-fail-wt-rm.sh",
        "if [ \"$1\" = \"worktree\" ] && [ \"$2\" = \"remove\" ]; then echo 'device busy' >&2; exit 1; fi",
    );
    let res = mgr.remove_worktree(&wt.id, true, true).await;
    assert!(
        res.is_err(),
        "P0-03: remove_worktree MUST return error when git worktree remove --force fails"
    );
    assert!(
        mgr.get_worktree(&wt.id).is_ok(),
        "P0-03: worktree DB row must remain intact after failed removal"
    );
    assert!(
        Path::new(&wt.path).join("node_modules").symlink_metadata().is_ok(),
        "P0-03: shared directory symlink must be restored after failed removal"
    );
    assert!(
        mgr.has_watcher(&wt.id),
        "P0-03: watcher must be restored after failed removal"
    );
    let branch_exists = Command::new("git")
        .current_dir(&repo_dir)
        .args(["rev-parse", "--verify", "--quiet", "refs/heads/wt/feat-rm"])
        .output()
        .unwrap();
    assert!(
        branch_exists.status.success(),
        "P0-03: branch must NOT be deleted when git worktree remove fails"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn nested_shared_links_never_traverse_ancestors_or_delete_replacements() {
    use std::fs;
    use std::os::unix::fs::symlink;
    let home = tempdir().unwrap();
    let repo_dir = home.path().join("repo");
    let external = home.path().join("external");
    fs::create_dir(&repo_dir).unwrap();
    fs::create_dir(&external).unwrap();
    run_git(&repo_dir, &["init","-b","main"]);
    let yaml = repo_dir.join("prover.yaml");
    let config = "worktree:\n  sharedDirectories: [cache, pkg/shared, redirected/sub/cache]\n";
    fs::write(&yaml, config).unwrap();
    symlink(&external,repo_dir.join("redirected")).unwrap();
    run_git(&repo_dir, &["add","prover.yaml","redirected"]);
    run_git(&repo_dir, &["commit","-m","tracked redirect"]);
    fs::remove_file(repo_dir.join("redirected")).unwrap();
    for rel in ["cache","pkg/shared","redirected/sub/cache"] {
        fs::create_dir_all(repo_dir.join(rel)).unwrap();
    }
    let store=Arc::new(Store::open_in_memory().unwrap());
    let mut cfg=DaemonConfig::default_for_product("prism-rover").unwrap();
    cfg.data_dir=home.path().join("data").to_string_lossy().into_owned();
    let mgr=GitManager::new(store,cfg, Product::embedded_prism_rover(),None);
    let repo=mgr.open_workspace(&repo_dir.to_string_lossy(),"nested","git").await.unwrap();
    let opts=|| CreateWorktreeOptions {
        repo_id:repo.id.clone(), name:"nested".into(), branch:"test/nested".into(),
        base_branch:"main".into(), ..Default::default()
    };
    symlink(&external,repo_dir.join("alt")).unwrap();
    for bad in ["../external", "alt/path", ".git/backup"] {
        fs::write(&yaml,format!("worktree:\n  baseDir: {bad}\n")).unwrap();
        assert!(mgr.create_worktree(opts()).await.is_err());
    }
    fs::write(&yaml, config).unwrap();
    let wt=mgr.create_worktree(opts()).await.unwrap();
    assert_eq!(wt.shared_links.len(),2);
    assert_eq!(fs::read_dir(&external).unwrap().count(),0);
    let root=Path::new(&wt.path);
    let nested=root.join("pkg/shared");
    fs::remove_file(&nested).unwrap();
    fs::write(&nested,"replacement").unwrap();
    for force in [false,true] {
        assert!(mgr.remove_worktree(&wt.id,force,false).await.is_err());
        assert_eq!(fs::read_to_string(&nested).unwrap(),"replacement");
        assert_eq!(fs::read_link(root.join("cache")).unwrap(),repo_dir.join("cache").canonicalize().unwrap());
    }
    fs::remove_file(&nested).unwrap();
    symlink(&external,&nested).unwrap();
    assert!(mgr.remove_worktree(&wt.id,true,false).await.is_err());
    assert_eq!(fs::read_link(&nested).unwrap(),external);
    fs::remove_file(&nested).unwrap();
    fs::remove_dir(root.join("pkg")).unwrap();
    symlink(&external,root.join("pkg")).unwrap();
    symlink(repo_dir.join("pkg/shared"),external.join("shared")).unwrap();
    assert!(mgr.remove_worktree(&wt.id,true,false).await.is_err());
    assert!(external.join("shared").is_symlink());
}


#[cfg(unix)]
#[tokio::test]
async fn git_large_patch_input_and_output_share_one_deadline() {
    use std::time::Duration;
    let tmp = tempdir().unwrap();
    let store = Arc::new(Store::open_in_memory().unwrap());
    let mut cfg = DaemonConfig::default_for_product("prism-rover").unwrap();
    cfg.data_dir = tmp.path().join("data").to_string_lossy().into_owned();
    let mut mgr = GitManager::new(store, cfg, Product::embedded_prism_rover(), None);
    let input = vec![b'X'; 2 * 1024 * 1024];
    mgr.git_bin = write_git_wrapper(tmp.path(), "pipe.sh", "head -c 262144 /dev/zero; cat >/dev/null; exit 0");
    let output = mgr.run_git(tmp.path(), &[], Some(&input), &[], Duration::from_secs(3)).await.unwrap();
    assert_eq!(output.len(), 262144);

    mgr.git_bin = write_git_wrapper(tmp.path(), "blocked.sh", "sleep 5; exit 1");
    let failure = tokio::time::timeout(Duration::from_secs(2),
        mgr.run_git(tmp.path(), &[], Some(&input), &[], Duration::from_millis(150))
    ).await.unwrap().unwrap_err();
    assert!(failure.to_string().contains("timed out"));
}


#[tokio::test]
async fn review_status_preserves_unborn_and_conflicted_index_and_identifies_detached_head() {
    let tmp=tempdir().unwrap();
    let dir=tmp.path().join("workspace");
    std::fs::create_dir(&dir).unwrap();
    run_git(&dir,&["init","-b","main"]);
    let mut cfg=DaemonConfig::default_for_product("prism-rover").unwrap();
    cfg.data_dir=tmp.path().join("data").to_string_lossy().into_owned();
    let mgr=GitManager::new(Arc::new(Store::open_in_memory().unwrap()),cfg,Product::embedded_prism_rover(),None);
    let repo=mgr.open_workspace(&dir.to_string_lossy(),"merge","git").await.unwrap();
    let wt=mgr.list_worktrees(&repo.id).unwrap().pop().unwrap();
    let path="name with space";
    let file=dir.join(path);
    std::fs::write(&file,"base\n").unwrap();
    for all in [false,true] {
        mgr.stage(&wt.id,&[],true).await.unwrap();
        let status=mgr.status_for_overview(&wt.id).await.unwrap();
        assert_eq!((status.files[0].additions,status.files[0].deletions),(1,0));
        let paths=if all{vec![]}else{vec![path.to_owned()]};
        mgr.unstage(&wt.id,&paths,all).await.unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(),"base\n");
        assert!(run_git(&dir,&["ls-files"]).is_empty());
    }
    run_git(&dir,&["add",path]);
    run_git(&dir,&["commit","-m","base"]);
    run_git(&dir,&["checkout","--detach"]);
    let detached=mgr.status(&wt.id).await.unwrap();
    assert!(detached.detached && detached.branch.is_empty());
    assert!(!detached.head_sha.is_empty());
    run_git(&dir,&["checkout","-b","other"]);
    std::fs::write(&file,"other\n").unwrap();
    run_git(&dir,&["commit","-am","other"]);
    run_git(&dir,&["checkout","main"]);
    std::fs::write(&file,"main\n").unwrap();
    run_git(&dir,&["commit","-am","main"]);
    let out=Command::new("git").current_dir(&dir)
        .args(["-c","user.name=Tests","-c","user.email=tests@local.invalid","merge","other"])
        .output().unwrap();
    assert_eq!(out.status.code(),Some(1));
    let status=mgr.status_with_index_tree(&wt.id,true).await.unwrap();
    assert!(!status.clean);
    assert!(status.index_tree.is_empty());
    assert_eq!(status.files.len(),1);
    assert_eq!(status.files[0].conflict,"UU");
    assert_eq!(status.files[0].path,path);
    let pending=run_git(&dir,&["ls-files","-u"]);
    assert!(!pending.is_empty());
    assert!(mgr.stage(&wt.id,&[],true).await.is_err());
    assert!(mgr.unstage(&wt.id,&[],true).await.is_err());
    assert_eq!(run_git(&dir,&["ls-files","-u"]),pending);
    let unresolved=mgr.stage(&wt.id,&[path.into()],false).await.unwrap_err();
    assert!(unresolved.to_string().contains("conflict markers"));
    assert_eq!(run_git(&dir,&["ls-files","-u"]),pending);
    std::fs::write(dir.join(".gitattributes"),"* conflict-marker-size=9\n").unwrap();
    std::fs::write(&file,"<<<<<<<<< a\n=========\r\n").unwrap();
    assert!(mgr.stage(&wt.id,&[path.into()],false).await.is_err());
    assert_eq!(run_git(&dir,&["ls-files","-u"]),pending);
    std::fs::write(&file,"resolved\n").unwrap();
    mgr.stage(&wt.id,&[path.into()],false).await.unwrap();
    assert!(!mgr.status(&wt.id).await.unwrap().index_tree.is_empty());
    mgr.unstage(&wt.id,&[],true).await.unwrap();
    assert!(dir.join(".git/MERGE_HEAD").is_file());
}

#[tokio::test]
async fn git_operation_does_not_repeat_corrupt_or_uncertain_journal_entries() {
    let tmp=tempdir().unwrap();
    let mut cfg=DaemonConfig::default_for_product("prism-rover").unwrap();
    cfg.data_dir=tmp.path().join("data").to_string_lossy().into_owned();
    let store=Arc::new(Store::open_in_memory().unwrap());
    let mgr=GitManager::new(store.clone(),cfg,Product::embedded_prism_rover(),None);
    let request=serde_json::json!(["git.commit",{}]);
    store.set_meta("git.operation.corrupt","{").unwrap();
    let fail=||async { panic!("must not run this operation") };
    assert!(mgr.run_operation("corrupt",&request,fail).await.is_err());
    assert!(mgr.run_operation("",&request,fail).await.is_err());
    let result=mgr.run_operation("fail1",&request,||async{Err(crate::GitError::GitCommand("test-only-hook-output".into()))}).await;
    assert!(result.is_err());
    assert!(!store.get_meta("git.operation.fail1").unwrap().contains("test-only-hook-output"));
    assert!(mgr.run_operation("fail1",&request,fail).await.is_err());
    let result=tokio::time::timeout(std::time::Duration::from_millis(20),
        mgr.run_operation("lost",&request,||async {std::future::pending().await})).await;
    assert!(result.is_err());
    assert!(mgr.run_operation("lost",&request,fail).await.is_err());
}


#[test]
fn diff_ranges_handle_extreme_and_malformed_integer_inputs() {
    for range in ["-2147483647,0 +1,2","-2147483647 +1","-2147483646,1 +1,3","-1,-2 +1,1","-1 +2147483647,0"] {
        let raw=format!("diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ {range} @@\n-x\n-y\n-z\n+a\n+b\n");
        let parsed=parse_unified_diff(&raw);
        assert_eq!(parsed.len(),1);
        assert!(parsed[0].hunks.iter().flat_map(|h|&h.lines).all(|line|line.old_line>=0&&line.new_line>=0));
    }
}

#[tokio::test]
async fn review_file_index_is_bounded_and_can_retrieve_large_workspaces_by_path() {
    let temp=tempdir().unwrap();
    let dir=temp.path().join("repo");
    std::fs::create_dir(&dir).unwrap();
    run_git(&dir,&["init","-b","main"]);
    std::fs::write(dir.join("source"),"code\n").unwrap();
    run_git(&dir,&["add","source"]);
    run_git(&dir,&["commit","-m","base"]);
    let mut cfg=DaemonConfig::default_for_product("prism-rover").unwrap();
    cfg.data_dir=temp.path().join("data").to_string_lossy().into_owned();
    let mgr=GitManager::new(Arc::new(Store::open_in_memory().unwrap()),cfg,Product::embedded_prism_rover(),None);
    let repo=mgr.open_workspace(&dir.to_string_lossy(),"review","git").await.unwrap();
    let wt=mgr.list_worktrees(&repo.id).unwrap().pop().unwrap();
    run_git(&dir,&["mv","source","renamed file"]);
    let options=|path:&str|crate::DiffOptions{
        worktree_id:wt.id.clone(),base_ref:"HEAD".into(),path:path.into(),..Default::default()
    };
    for idx in 0..80{
        std::fs::write(dir.join(format!("{idx}.txt")),"do not send file contents\n").unwrap();
    }
    let full=mgr.diff(options("")).await;
    assert!(matches!(full,Err(crate::GitError::ReviewLimit)));
    let index=mgr.review_preview(options(""),false).await.unwrap();
    assert_eq!(index.files.len(),81);
    assert!(index.files.iter().all(|file|file.preview=="deferred" && file.raw_patch.is_empty() && file.hunks.is_empty()));
    assert!(index.files.iter().any(|f|f.old_path=="source" && f.status=="renamed"));
    let selected=mgr.review_preview(options("79.txt"),false).await.unwrap();
    assert_eq!(selected.files.len(),1);
    assert_eq!(selected.files[0].additions,1);
    assert!(!selected.files[0].review_revision.is_empty());
    let renamed=mgr.review_preview(options("renamed file"),false).await.unwrap();
    assert_eq!(renamed.files[0].old_path,"source");
    std::fs::write(dir.join("79.txt"),"\n".repeat(100_000)).unwrap();
    let huge=mgr.review_preview(options("79.txt"),false).await.unwrap();
    assert_eq!(huge.files[0].preview,"large");
    assert!(huge.files[0].review_revision.is_empty());
    std::fs::write(dir.join("renamed file"),"line\n".repeat(240_000)).unwrap();
    let huge=mgr.review_preview(options("renamed file"),false).await.unwrap();
    assert_eq!(huge.files[0].preview,"large");
    assert_eq!(huge.files[0].additions,240_000);
}


#[tokio::test]
async fn delivery_identity_tracks_branch_and_physical_checkout_without_pinning_commits() {
    let tmp = tempdir().unwrap();
    let root = tmp.path().join("original");
    std::fs::create_dir(&root).unwrap();
    run_git(&root, &["init", "-b", "main"]);
    run_git(&root, &["commit", "--allow-empty", "-m", "Base"]);
    let mut cfg = DaemonConfig::default_for_product("prism-rover").unwrap();
    cfg.data_dir = tmp.path().join("data").to_string_lossy().into_owned();
    let store = Arc::new(Store::open_in_memory().unwrap());
    let mgr = GitManager::new(store, cfg, Product::embedded_prism_rover(), None);
    let repo = mgr.open_workspace(&root.to_string_lossy(), "Sample", "git").await.unwrap();
    let wt = mgr.list_worktrees(&repo.id).unwrap().remove(0);
    let pin = mgr.delivery_checkout(&wt).unwrap();
    assert_eq!(pin.1, "main");
    run_git(&root, &["commit", "--allow-empty", "-m", "More"]);
    assert_eq!(pin, mgr.delivery_checkout(&wt).unwrap());
    run_git(&root, &["switch", "-c", "second"]);
    assert_eq!(mgr.delivery_checkout(&wt).unwrap().1, "second");
    let linked = mgr.create_worktree(CreateWorktreeOptions {
        repo_id: repo.id,
        branch: "checks".into(),
        base_branch: "second".into(),
        ..Default::default()
    }).await.unwrap();
    let child_pin = mgr.delivery_checkout(&linked).unwrap();
    assert_ne!(child_pin.0, pin.0);
    assert_eq!(child_pin.1, "checks");
    let child = Path::new(&linked.path);
    std::fs::write(child.join("readme.txt"), "staged").unwrap();
    run_git(child, &["add", "readme.txt"]);
    let index = run_git(child, &["rev-parse", "--git-path", "index"]);
    let bytes = std::fs::read(child.join(index.trim())).unwrap();
    let status = mgr.status(&linked.id).await.unwrap();
    assert!(!status.index_tree.is_empty());
    assert_eq!(std::fs::read(child.join(index.trim())).unwrap(), bytes);
    let admin = run_git(child, &["rev-parse", "--absolute-git-dir"]);
    std::fs::write(Path::new(admin.trim()).join("gitdir"), "different\n").unwrap();
    assert!(mgr.delivery_checkout(&linked).is_err());
    std::fs::rename(&root, tmp.path().join("moved")).unwrap();
    assert!(mgr.delivery_checkout(&wt).is_err());
    std::fs::create_dir(&root).unwrap();
    run_git(&root, &["init", "-b", "main"]);
    assert_ne!(mgr.delivery_checkout(&wt).unwrap().0, pin.0);
}
