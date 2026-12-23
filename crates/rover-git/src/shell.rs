//! Bounded shell execution for approved tools, setup and verification.
use std::{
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
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", command]);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("/bin/sh");
        c.args(["-c", command]);
        c
    };
    cmd.current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut wrapped = process_wrap::tokio::TokioCommandWrap::from(cmd);
    wrapped.wrap(process_wrap::tokio::KillOnDrop);
    #[cfg(unix)]
    wrapped.wrap(process_wrap::tokio::ProcessGroup::leader());
    #[cfg(windows)]
    wrapped.wrap(process_wrap::tokio::JobObject);
    let mut child = OwnedShell(Some(wrapped.spawn()?));
    let proc = child
        .0
        .as_mut()
        .ok_or_else(|| std::io::Error::other("spawned child process unavailable"))?;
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
            std::pin::Pin::from(proc.wait())
        )
    })
    .await;
    let (stdout, stderr, status) = match result {
        Ok(Ok(result)) => result,
        other => {
            if let Some(mut proc) = child.0.take() {
                let _ = proc.start_kill();
                let _ = std::pin::Pin::from(proc.wait()).await;
            }
            return Err(match other {
                Ok(Err(e)) => e,
                _ => std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    format!("command timed out after {}s", timeout.as_secs()),
                ),
            });
        }
    };
    child.0.take();
    Ok((stdout, stderr, status))
}

// A cancelled turn drops this future without traversing the timeout branch.
struct OwnedShell(Option<Box<dyn process_wrap::tokio::TokioChildWrapper>>);
impl Drop for OwnedShell {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.start_kill();
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn(async move {
                    let _ = std::pin::Pin::from(child.wait()).await;
                });
            }
        }
    }
}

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
