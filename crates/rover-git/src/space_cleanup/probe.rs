//! Bounded, read-only Git probes for a blocking analysis worker.
use rover_platform::process::ProcessTree;
use std::{
    path::Path,
    process::{Output, Stdio},
    time::Duration,
};
use tokio::process::Command;

fn git(
    root: &Path,
    args: &[&str],
    alternate: Option<(&Path, &std::ffi::OsStr)>,
) -> Result<Output, String> {
    let mut command = Command::new("git");
    command
        .current_dir(root)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .args([
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
            "--no-replace-objects",
        ])
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some((object_dir, alternates)) = alternate {
        command
            .env("GIT_OBJECT_DIRECTORY", crate::git_path::argument(object_dir).map_err(|e| e.to_string())?)
            .env("GIT_ALTERNATE_OBJECT_DIRECTORIES", alternates);
    }
    let run = async {
        tokio::time::timeout(
            Duration::from_secs(15),
            ProcessTree::output(command, 32 * 1024 * 1024),
        )
        .await
        .map_err(|_| "git analysis timeout".to_string())?
        .map_err(|e| e.to_string())
    };
    // Called only on a blocking worker. Unit tests have no surrounding runtime.
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => handle.block_on(run),
        Err(_) => tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| e.to_string())?
            .block_on(run),
    }
}

pub(super) fn read(root: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let output = git(root, args, None)?;
    if !output.status.success() {
        return Err("git analysis failed".into());
    }
    Ok(output.stdout)
}

fn line(bytes: Vec<u8>) -> Result<String, String> {
    let mut s = String::from_utf8(bytes).map_err(|_| "non UTF-8 git metadata")?;
    if s.ends_with('\n') {
        s.pop();
    }
    if s.is_empty() || s.contains(['\r', '\n', '\0']) {
        return Err("invalid git metadata".into());
    }
    Ok(s)
}

pub(super) fn identity(root: &Path) -> Result<String, String> {
    let path = line(read(root, &["rev-parse", "--show-toplevel"])?)?;
    let resolved = Path::new(&path).canonicalize().map_err(|e| e.to_string())?;
    if resolved != root.canonicalize().map_err(|e| e.to_string())? {
        return Err("unexpected git root".into());
    }
    line(read(root, &["rev-parse", "--verify", "HEAD"])?)
}

/// Use a temporary object directory for the synthetic comparison. Browsing
/// disk usage must not leave dangling commits in the user's object store.
pub(super) fn merged(root: &Path, default: &str) -> Result<bool, String> {
    crate::manager::validate_git_ref_arg("default branch", default, true)
        .map_err(|e| e.to_string())?;
    let base = format!("refs/heads/{default}");
    let ancestor = git(root, &["merge-base", "--is-ancestor", "HEAD", &base], None)?;
    match ancestor.status.code() {
        Some(0) => return Ok(true),
        Some(1) => (),
        _ => return Err("merge-base failed".into()),
    }
    let merge = line(read(root, &["merge-base", &base, "HEAD"])?)?;
    let head = line(read(root, &["rev-parse", "HEAD^{tree}"])?)?;
    let objects = line(read(
        root,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "objects",
        ],
    )?)?;
    let temp = tempfile::tempdir().map_err(|e| e.to_string())?;
    let alternates = std::env::join_paths([objects]).map_err(|e| e.to_string())?;
    let isolated = Some((temp.path(), alternates.as_os_str()));
    let commit = git(
        root,
        &[
            "-c",
            "user.name=PrismRover",
            "-c",
            "user.email=rover@local",
            "-c",
            "commit.gpgSign=false",
            "commit-tree",
            &head,
            "-p",
            &merge,
            "-m",
            "probe-squash",
        ],
        isolated,
    )?;
    if !commit.status.success() {
        return Err("squash comparison unavailable".into());
    }
    let synthetic = line(commit.stdout)?;
    let cherry = git(root, &["cherry", &base, &synthetic], isolated)?;
    if !cherry.status.success() {
        return Err("git cherry failed".into());
    }
    Ok(cherry.stdout.starts_with(b"- "))
}
