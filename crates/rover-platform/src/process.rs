use tokio::process::Command;

/// Own a command and its descendants, including when a timeout or caller
/// cancellation drops the entire operation before normal cleanup executes.
pub struct ProcessTree(Option<Box<dyn process_wrap::tokio::TokioChildWrapper>>);

impl ProcessTree {
    pub fn spawn(cmd: Command) -> std::io::Result<Self> {
        let mut wrapped = process_wrap::tokio::TokioCommandWrap::from(cmd);
        wrapped.wrap(process_wrap::tokio::KillOnDrop);
        #[cfg(unix)]
        wrapped.wrap(process_wrap::tokio::ProcessGroup::leader());
        #[cfg(windows)]
        wrapped.wrap(process_wrap::tokio::JobObject);
        Ok(Self(Some(wrapped.spawn()?)))
    }

    pub fn child_mut(
        &mut self,
    ) -> std::io::Result<&mut Box<dyn process_wrap::tokio::TokioChildWrapper>> {
        self.0
            .as_mut()
            .ok_or_else(|| std::io::Error::other("process unavailable"))
    }

    /// The caller may take pipe handles. Lifecycle operations must still go
    /// through the owner so cancellation also reaches background descendants.
    pub fn leader(&mut self) -> std::io::Result<&mut tokio::process::Child> {
        Ok(self.child_mut()?.inner_mut())
    }

    /// Wait for the command itself, then stop any helpers left holding inherited
    /// pipes. Waiting for the entire process group before closing it can deadlock.
    pub async fn finish(&mut self) -> std::io::Result<std::process::ExitStatus> {
        let status = self.leader()?.wait().await?;
        self.kill_and_wait().await;
        Ok(status)
    }

    /// Bounded equivalent of Command::output for short noninteractive probes.
    /// The caller owns the deadline. A too-large output terminates the tree.
    pub async fn output(cmd: Command, maximum: usize) -> std::io::Result<std::process::Output> {
        Self::output_with_input(cmd, maximum, None).await
    }

    /// Drain both pipes while writing. A pipe full of diagnostics must never
    /// leave the caller stuck writing a large patch outside its deadline.
    pub async fn output_with_input(
        mut cmd: Command,
        maximum: usize,
        input: Option<&[u8]>,
    ) -> std::io::Result<std::process::Output> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        async fn drain<R: tokio::io::AsyncRead + Unpin>(
            pipe: Option<R>,
            limit: usize,
        ) -> std::io::Result<Vec<u8>> {
            let mut data = Vec::new();
            if let Some(stream) = pipe {
                stream
                    .take(limit.saturating_add(1) as u64)
                    .read_to_end(&mut data)
                    .await?;
                if data.len() > limit {
                    return Err(std::io::Error::new(std::io::ErrorKind::FileTooLarge,"process output exceeds limit"));
                }
            }
            Ok(data)
        }
        cmd.stdin(if input.is_some() {
            std::process::Stdio::piped()
        } else {
            std::process::Stdio::null()
        });
        let mut tree = Self::spawn(cmd)?;
        let leader = tree.leader()?;
        let stdout = leader.stdout.take();
        let stderr = leader.stderr.take();
        let stdin = leader.stdin.take();
        let ((), stdout, stderr, status) = tokio::try_join!(
            async move {
                if let Some(bytes) = input {
                    let mut pipe =
                        stdin.ok_or_else(|| std::io::Error::other("input pipe unavailable"))?;
                    pipe.write_all(bytes).await?;
                }
                Ok::<(), std::io::Error>(())
            },
            drain(stdout, maximum),
            drain(stderr, maximum.min(65536)),
            tree.finish()
        )?;
        Ok(std::process::Output {
            status,
            stdout,
            stderr,
        })
    }

    fn stop_tree(child: &mut dyn process_wrap::tokio::TokioChildWrapper) {
        // Stop the shell before signalling the group. Otherwise a concurrent
        // fork during group traversal can leave a newly created child alive.
        // After finish() has reaped the leader, only the group is left.
        #[cfg(unix)]
        if child.id().is_some() {
            let _ = child.inner_mut().start_kill();
        }
        let _ = child.start_kill();
    }

    pub async fn kill_and_wait(&mut self) {
        if let Some(mut proc) = self.0.take() {
            Self::stop_tree(&mut *proc);
            let _ = std::pin::Pin::from(proc.wait()).await;
        }
    }
}

impl Drop for ProcessTree {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            Self::stop_tree(&mut *child);
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn(async move {
                    let _ = std::pin::Pin::from(child.wait()).await;
                });
            }
        }
    }
}
