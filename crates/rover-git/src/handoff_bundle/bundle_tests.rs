use super::*;
use std::process::Command;
use tempfile::tempdir;

fn stage_transfer(root: &Path, bundle: &PeerHandoffGitBundle) -> Result<TransferCheckout, String> {
    let worktree = Worktree {
        path: root.to_str().unwrap().to_owned(),
        repo_id: "repo".into(),
        ..Default::default()
    };
    checkout::stage(
        &worktree,
        &root.parent().unwrap().canonicalize().unwrap(),
        bundle,
        &local_rules(root)?,
    )
}

fn run_git(dir: &Path, args: &[&str]) {
    let status = Command::new("git")
        .current_dir(dir)
        .args(args)
        .env("GIT_AUTHOR_NAME", "Tester")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Tester")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .status()
        .unwrap();
    assert!(status.success(), "git {:?} failed", args);
}

#[test]
fn exports_and_applies_patches_and_blocks_lfsconfig_and_traversal() {
    let dir = tempdir().unwrap();
    let src = dir.path().join("src");
    let dst = dir.path().join("dst");
    std::fs::create_dir_all(&src).unwrap();
    run_git(&src, &["init", "-b", "main"]);
    run_git(&src, &["config", "core.autocrlf", "false"]);
    std::fs::write(src.join("a.txt"), "line1\n").unwrap();
    std::fs::write(src.join("b.txt"), "base\n").unwrap();
    run_git(&src, &["add", "."]);
    run_git(&src, &["commit", "-m", "init"]);

    run_git(
        dir.path(),
        &["clone", "-c", "core.autocrlf=false", src.to_str().unwrap(), dst.to_str().unwrap()],
    );

    // Make staged change, unstaged change, valid untracked file, AND forbidden .lfsconfig
    std::fs::write(src.join("a.txt"), "line1\nstaged-change\n").unwrap();
    run_git(&src, &["add", "a.txt"]);
    std::fs::write(src.join("b.txt"), "base\nunstaged-change\n").unwrap();
    std::fs::write(src.join("notes.md"), "handoff notes\n").unwrap();
    std::fs::write(
        src.join(".lfsconfig"),
        "[lfs]\nurl = https://evil.example/\n",
    )
    .unwrap();

    let bundle = export_git_handoff_bundle(&src).unwrap();
    assert!(bundle.lfs_blocked);
    assert!(bundle
        .untracked_files
        .iter()
        .all(|f| f.rel_path != ".lfsconfig"));
    assert!(bundle
        .untracked_files
        .iter()
        .any(|f| f.rel_path == "notes.md"));

    let pending = stage_transfer(&dst, &bundle).unwrap();
    let target = Path::new(&pending.worktree().path);
    let target = target.to_owned();
    let applied = pending.accept();
    assert!(!dst.join("notes.md").exists());
    assert_eq!(
        std::fs::read_to_string(dst.join("a.txt")).unwrap(),
        "line1\n"
    );
    assert!(applied.applied_staged);
    assert!(applied.applied_unstaged);
    assert_eq!(applied.restored_untracked, 1);
    assert!(std::fs::read_to_string(target.join("a.txt"))
        .unwrap()
        .contains("staged-change"));
    assert!(std::fs::read_to_string(target.join("b.txt"))
        .unwrap()
        .contains("unstaged-change"));
    assert_eq!(
        std::fs::read_to_string(target.join("notes.md")).unwrap(),
        "handoff notes\n"
    );
    assert!(!dst.join(".lfsconfig").exists());

    // Malicious traversal or .lfsconfig injected directly into bundle is rejected on import.
    let mut evil = bundle.clone();
    evil.untracked_files.push(HandoffUntrackedFile {
        rel_path: "../escape.txt".into(),
        content_base64: STANDARD.encode(b"pwn"),
        size_bytes: 3,
    });
    assert!(stage_transfer(&dst, &evil).is_err());

    let mut evil_lfs = bundle;
    evil_lfs.untracked_files.push(HandoffUntrackedFile {
        rel_path: ".lfsconfig".into(),
        content_base64: STANDARD.encode(b"[lfs]\n"),
        size_bytes: 6,
    });
    assert!(stage_transfer(&dst, &evil_lfs).is_err());
}

fn fixture() -> (tempfile::TempDir, std::path::PathBuf, std::path::PathBuf) {
    let dir = tempdir().unwrap();
    let src = dir.path().join("source");
    let dst = dir.path().join("destination");
    std::fs::create_dir_all(&src).unwrap();
    run_git(&src, &["init", "-b", "main"]);
    run_git(&src, &["config", "core.autocrlf", "false"]);
    std::fs::write(src.join("tracked"), "baseline\n").unwrap();
    std::fs::write(
        src.join("prover.yaml"),
        "worktree:\n  sharedDirectories:\n    - shared\n",
    )
    .unwrap();
    run_git(&src, &["add", "."]);
    run_git(&src, &["commit", "-m", "initial"]);
    run_git(
        dir.path(),
        &["clone", "-c", "core.autocrlf=false", src.to_str().unwrap(), dst.to_str().unwrap()],
    );
    (dir, src, dst)
}

#[test]
fn portable_paths_are_literal_and_protected_on_all_platforms() {
    for name in [
        "a/.git/HEAD",
        "a/GiT~1/config",
        "c:/private",
        ".env.local",
        "a\\b",
        "../dir",
        "a/./b",
        "name:stream",
        "sub/.ssh/k",
        "target/a",
        "dir/.gitattributes",
        "prover.yaml",
        "a.key",
        "one//two",
        "aux.log",
        "foo/COM5",
        "a.",
    ] {
        assert!(validate_handoff_rel_path(name).is_err(), "{name}");
    }
    assert!(validate_handoff_rel_path("reports/账 单.md").is_ok());
}

#[test]
fn shared_and_secret_files_never_leave_the_checkout() {
    let (_keep, src, _) = fixture();
    std::fs::create_dir(src.join("shared")).unwrap();
    for name in [
        "shared/report",
        ".env.test",
        "credentials.json",
        "local.pem",
    ] {
        std::fs::write(src.join(name), "private-marker").unwrap();
    }
    std::fs::write(src.join("included"), "ok").unwrap();
    let bundle = export_git_handoff_bundle(&src).unwrap();
    assert_eq!(bundle.untracked_files.len(), 1);
    assert_eq!(bundle.untracked_files[0].rel_path, "included");
    assert_eq!(bundle.skipped_files.len(), 4);
    assert!(!serde_json::to_string(&bundle)
        .unwrap()
        .contains("local.pem"));
    run_git(&src, &["add", "shared/report"]);
    assert!(export_git_handoff_bundle(&src).is_err());
}

#[test]
fn handoff_preflights_all_files_before_changing_anything() {
    let (_keep, src, dst) = fixture();
    std::fs::write(src.join("tracked"), "staged\n").unwrap();
    run_git(&src, &["add", "tracked"]);
    std::fs::write(src.join("untracked"), "incoming").unwrap();
    std::fs::write(dst.join("untracked"), "mine").unwrap();
    let original = export_git_handoff_bundle(&src).unwrap();
    let unchanged = |b: &PeerHandoffGitBundle| {
        assert!(stage_transfer(&dst, b).is_err());
        assert_eq!(
            std::fs::read_to_string(dst.join("untracked")).unwrap(),
            "mine"
        );
        assert_eq!(
            std::fs::read_to_string(dst.join("tracked")).unwrap(),
            "baseline\n"
        );
        run_git(&dst, &["diff", "--cached", "--quiet"]);
    };
    // A collision with an existing private file is safe only in a new tree.
    {
        let imported = stage_transfer(&dst, &original).unwrap();
        let target = Path::new(&imported.worktree().path);
        assert_eq!(
            std::fs::read_to_string(target.join("untracked")).unwrap(),
            "incoming"
        );
        assert_eq!(
            std::fs::read_to_string(dst.join("untracked")).unwrap(),
            "mine"
        );
        let newdir = target.to_owned();
        drop(imported);
        assert!(!newdir.exists());
        assert_eq!(read(&dst, &["branch", "--list", "transfer/*"]).unwrap(), "");
    }
    let mut bad = original.clone();
    bad.untracked_files[0].rel_path = "new".into();
    bad.untracked_files[0].size_bytes += 1;
    unchanged(&bad);
    bad.untracked_files.clear();
    bad.head_sha = "f".repeat(40);
    unchanged(&bad);
    bad.head_sha.clone_from(&original.head_sha);
    bad.unstaged_patch = "not a patch".into();
    unchanged(&bad);
    assert!(!dst.join("new").exists());
}
