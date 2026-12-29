//! Short-lived, non-interactive local Git operations for the blocking transfer
//! worker. Don't send Git's stderr, filenames or environment back to the peer.
use rover_platform::process::ProcessTree;
use std::{path::Path, process::Stdio, time::Duration};
use tokio::process::Command;

pub(super) fn git(
    root: &Path,
    args: &[&str],
    index: Option<&Path>,
    input: Option<&[u8]>,
) -> Result<Vec<u8>, String> {
    let mut cmd = Command::new("git");
    for (key, _) in std::env::vars_os() {
        if key
            .to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("GIT_")
        {
            cmd.env_remove(key);
        }
    }
    cmd.current_dir(root)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .env("GIT_ATTR_NOSYSTEM", "1")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_LFS_SKIP_SMUDGE", "1")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ALLOW_PROTOCOL", "")
        .env("GIT_TERMINAL_PROMPT", "0")
        .args([
            "--no-replace-objects",
            "--literal-pathspecs",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "submodule.recurse=false",
            "-c",
            "core.protectNTFS=true",
            "-c",
            "core.protectHFS=true",
            "-c",
            "core.sparseCheckout=false",
            "-c",
            "core.splitIndex=false",
        ])
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(path) = index {
        cmd.env(
            "GIT_INDEX_FILE",
            crate::git_path::argument(path).map_err(|_| "Unsupported transfer index path.")?,
        );
    }
    let run = async {
        let result = tokio::time::timeout(
            Duration::from_secs(30),
            ProcessTree::output_with_input(cmd, 8 * 1024 * 1024, input),
        )
        .await
        .map_err(|_| "Local Git transfer timed out.")?
        .map_err(|_| "Cannot run Git or the transfer exceeds 8 MiB.")?;
        if !result.status.success() {
            return Err(format!(
                "Git {} failed. Check the worktree, base commit and transfer file.",
                args.first().copied().unwrap_or("transfer")
            ));
        }
        Ok(result.stdout)
    };
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => handle.block_on(run),
        Err(_) => tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|_| "Cannot start Git worker")?
            .block_on(run),
    }
}

pub(super) fn read(root: &Path, args: &[&str]) -> Result<String, String> {
    string(git(root, args, None, None)?)
}

pub(super) fn string(bytes: Vec<u8>) -> Result<String, String> {
    String::from_utf8(bytes).map_err(|_| "The transfer contains a non-UTF-8 path or patch.".into())
}

pub(super) fn valid_oid(text: &str) -> bool {
    matches!(text.len(), 40 | 64) && text.bytes().all(|c| c.is_ascii_hexdigit())
}

pub(super) fn check_root(root: &Path) -> Result<String, String> {
    let reported = read(root, &["rev-parse", "--show-toplevel"])?;
    let canonical = |p: &Path| p.canonicalize().map_err(|_| "Cannot verify checkout path.");
    if canonical(root)? != canonical(Path::new(reported.trim_end_matches(['\r', '\n'])))? {
        return Err("Select the root of a local Git checkout.".into());
    }
    // A repository-local filter can run even with hooks and global config off.
    let keys = read(
        root,
        &[
            "config",
            "--local",
            "--name-only",
            "--includes",
            "-z",
            "--list",
        ],
    )?;
    if keys
        .split('\0')
        .any(|k| k.to_ascii_lowercase().starts_with("filter."))
    {
        return Err("Transfer conversations only for a repository with custom Git filters.".into());
    }
    let head = read(root, &["rev-parse", "--verify", "HEAD^{commit}"])?;
    let head = head.trim_end();
    if !valid_oid(head) {
        return Err("Select a repository with a committed base.".into());
    }
    Ok(head.to_owned())
}
