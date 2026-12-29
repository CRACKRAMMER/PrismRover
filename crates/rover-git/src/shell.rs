//! Bounded shell execution for approved tools, setup and verification.
use std::{
    io,
    path::Path,
    process::{ExitStatus, Stdio},
    time::Duration,
};
use tokio::process::Command;

#[derive(Clone, Copy)]
pub enum Capture {
    Head,
    Tail,
}

pub async fn run(
    cwd: &Path,
    command: &str,
    timeout: Duration,
    capture: Capture,
) -> std::io::Result<(Vec<u8>, Vec<u8>, ExitStatus)> {
    run_inner(cwd, command, timeout, capture, false).await
}

/// Scheduled work receives no shell startup files, developer credentials,
/// display session, proxy settings or inherited daemon configuration.
pub async fn run_unattended(
    cwd: &Path,
    command: &str,
    timeout: Duration,
) -> std::io::Result<(Vec<u8>, Vec<u8>, ExitStatus)> {
    run_inner(cwd, command, timeout, Capture::Tail, true).await
}

async fn run_inner(
    cwd: &Path,
    command: &str,
    timeout: Duration,
    capture: Capture,
    isolated: bool,
) -> std::io::Result<(Vec<u8>, Vec<u8>, ExitStatus)> {
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/D", "/C", command]);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("/bin/sh");
        c.args(["-c", command]);
        c
    };
    if isolated {
        cmd.env_clear();
        for name in [
            "PATH",
            "LANG",
            "LC_ALL",
            "SYSTEMROOT",
            "WINDIR",
            "PATHEXT",
            "TEMP",
            "TMP",
            "TMPDIR",
        ] {
            if let Some(value) = std::env::var_os(name) {
                cmd.env(name, value);
            }
        }
        cmd.env("GIT_TERMINAL_PROMPT", "0").env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        );
    }
    cmd.current_dir(cwd);
    capture_command(cmd, timeout, capture).await
}

#[cfg(target_os = "linux")]
pub(crate) fn sandbox_base(cwd: &Path) -> Command {
    let mut cmd = Command::new("/usr/bin/bwrap");
    cmd.env_clear().current_dir(cwd).stdin(Stdio::null()).args([
        "--unshare-all",
        // --unshare-all implies --unshare-user-try. --disable-userns
        // requires creating the outer user namespace unconditionally.
        "--unshare-user",
        "--disable-userns",
        "--die-with-parent",
        "--new-session",
        "--cap-drop",
        "ALL",
        "--ro-bind",
        "/usr/bin",
        "/usr/bin",
        "--ro-bind",
        "/usr/lib",
        "/usr/lib",
        "--ro-bind-try",
        "/usr/lib64",
        "/usr/lib64",
        "--ro-bind-try",
        "/usr/share",
        "/usr/share",
        "--ro-bind-try",
        "/lib",
        "/lib",
        "--ro-bind-try",
        "/lib64",
        "/lib64",
        "--symlink",
        "usr/bin",
        "/bin",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--size",
        "67108864",
        "--tmpfs",
        "/tmp",
    ]);
    cmd
}

pub type ShellOutput = (Vec<u8>, Vec<u8>, ExitStatus);

/// A classifier alone does not confine file paths or empty the environment.
/// Return None if the sandbox never started the command. No automatic native
/// fallback, and never retry after a timeout, cancellation or command failure.
#[cfg(target_os = "linux")]
pub async fn run_read_only(
    cwd: &Path,
    command: &str,
    timeout: Duration,
) -> io::Result<Option<ShellOutput>> {
    if !Path::new("/usr/bin/bwrap").is_file() {
        return Ok(None);
    }
    crate::shared::plain_directory(cwd)?;
    if cwd.canonicalize()? != cwd {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let git = command.split_whitespace().next() == Some("git");
    let meta = cwd.join(".git").symlink_metadata();
    if git && !meta.as_ref().is_ok_and(|m| m.is_dir()) {
        return Ok(None);
    }
    let mut cmd = sandbox_base(cwd);
    cmd.arg("--ro-bind").arg(cwd).arg("/work");
    if !git {
        match meta {
            Ok(m) if m.is_dir() => {
                cmd.args([
                    "--size",
                    "4096",
                    "--tmpfs",
                    "/work/.git",
                    "--remount-ro",
                    "/work/.git",
                ]);
            }
            Ok(m) if m.is_file() => {
                cmd.args(["--ro-bind", "/dev/null", "/work/.git"]);
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            _ => return Ok(None),
        }
    }
    const START: &[u8] = b"PRISM_READ_ONLY_READY\n";
    cmd.args([
        "--chdir",
        "/work",
        "--setenv",
        "PATH",
        "/usr/bin:/bin",
        "--setenv",
        "HOME",
        "/tmp",
        "--setenv",
        "GIT_OPTIONAL_LOCKS",
        "0",
        "--setenv",
        "GIT_TERMINAL_PROMPT",
        "0",
        "--setenv",
        "GIT_CONFIG_NOSYSTEM",
        "1",
        "--setenv",
        "GIT_CONFIG_GLOBAL",
        "/dev/null",
        "--",
        "/bin/sh",
        "-c",
        r#"printf 'PRISM_READ_ONLY_READY\n' >&2 || exit 125; exec /bin/sh -c "$1""#,
        "inspect",
        command,
    ]);
    let (stdout, stderr, status) = capture_command(cmd, timeout, Capture::Head).await?;
    if let Some(start) = stderr.windows(START.len()).position(|v| v == START) {
        return Ok(Some((
            stdout,
            stderr[start + START.len()..].to_vec(),
            status,
        )));
    }
    Ok(None)
}
#[cfg(not(target_os = "linux"))]
pub async fn run_read_only(_: &Path, _: &str, _: Duration) -> io::Result<Option<ShellOutput>> {
    Ok(None)
}

async fn capture_command(
    mut cmd: Command,
    timeout: Duration,
    capture: Capture,
) -> io::Result<ShellOutput> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = ProcessTree::spawn(cmd)?;
    let proc = child.child_mut()?;
    let stdout = proc
        .stdout()
        .take()
        .ok_or_else(|| std::io::Error::other("child stdout pipe unavailable"))?;
    let stderr = proc
        .stderr()
        .take()
        .ok_or_else(|| std::io::Error::other("child stderr pipe unavailable"))?;
    let result = tokio::time::timeout(timeout, async {
        tokio::try_join!(
            drain_pipe(stdout, capture),
            drain_pipe(stderr, capture),
            child.finish()
        )
    })
    .await;
    let (stdout, stderr, status) = match result {
        Ok(Ok(result)) => result,
        other => {
            child.kill_and_wait().await;
            return Err(match other {
                Ok(Err(e)) => e,
                _ => std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    format!("command timed out after {}s", timeout.as_secs()),
                ),
            });
        }
    };
    Ok((stdout, stderr, status))
}

pub use rover_platform::process::ProcessTree;

async fn drain_pipe(
    mut pipe: impl tokio::io::AsyncRead + Unpin,
    capture: Capture,
) -> std::io::Result<Vec<u8>> {
    use tokio::io::AsyncReadExt;
    let mut result = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        let n = pipe.read(&mut buf).await?;
        if n == 0 {
            return Ok(result);
        }
        const LIMIT: usize = 24 * 1024 + 1;
        match capture {
            Capture::Head => result.extend_from_slice(&buf[..n.min(LIMIT - result.len())]),
            Capture::Tail => {
                result.extend_from_slice(&buf[..n]);
                if result.len() > LIMIT {
                    result.drain(..result.len() - LIMIT);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    #[tokio::test]
    async fn bounded_shell_does_not_leave_redirected_background_children_running() {
        use super::*;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        // The helper closes both pipes. Read completion alone is not proof
        // the group has exited. Release it only after the shell has returned.
        let script = r#"
            (touch ready; for i in 1 2 3 4 5; do
                if test -e release; then touch leak; exit; fi
                sleep 0.1
            done) </dev/null >/dev/null 2>&1 &
            while ! test -e ready; do sleep 0.02; done
            printf finished
        "#;
        let (out, _, status) = run(&root, script, Duration::from_secs(5), Capture::Head)
            .await
            .unwrap();
        assert!(status.success());
        assert_eq!(out, b"finished");
        assert!(root.join("ready").is_file());
        std::fs::write(root.join("release"), "").unwrap();
        tokio::time::sleep(Duration::from_millis(650)).await;
        assert!(!root.join("leak").exists());
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn read_only_commands_get_a_private_filesystem_without_daemon_credentials() {
        use super::*;
        let d = tempfile::tempdir().unwrap();
        let root = d.path().canonicalize().unwrap().join("checkout");
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join("message"), "content").unwrap();
        std::fs::write(d.path().join("sibling"), "other").unwrap();
        std::fs::write(root.join(".git/config"), "internal").unwrap();
        std::os::unix::fs::symlink(d.path().join("sibling"), root.join("external")).unwrap();
        let check="cat message && test ! -r external && test ! -r .git/config && test $HOME = /tmp && test ! -w message";
        let result = run_read_only(&root, check, Duration::from_secs(5))
            .await
            .unwrap();
        if let Some((stdout, _stderr, status)) = result {
            assert!(status.success());
            assert_eq!(stdout, b"content");
        } else {
            assert!(
                std::env::var_os("PRISM_REQUIRE_READONLY_SANDBOX").is_none(),
                "read-only sandbox failed to start"
            );
        }
        assert_eq!(std::fs::read(root.join("message")).unwrap(), b"content");
    }
}
