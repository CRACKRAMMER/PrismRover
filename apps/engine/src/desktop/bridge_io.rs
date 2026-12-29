//! A desktop helper may be blocked in another application's accessibility
//! provider. Limit the write and read as one operation, then retire the whole
//! helper. A late reply must never satisfy the next action.
use anyhow::{bail, ensure, Context, Result};
use std::{
    io::{BufRead, BufReader, Read, Write},
    process::{Child, Command, Stdio},
    sync::mpsc::{self, Receiver, SyncSender},
    time::Duration,
};

const MAX_BYTES: u64 = 16 * 1024 * 1024;

pub(super) struct Helper {
    child: Child,
    requests: SyncSender<Vec<u8>>,
    replies: Receiver<std::io::Result<Vec<u8>>>,
    stopped: bool,
}

impl Helper {
    pub(super) fn start(command: &mut Command, single: bool) -> Result<Self> {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .context("could not start desktop helper")?;
        let (requests, incoming) = mpsc::sync_channel::<Vec<u8>>(1);
        let (outgoing, replies) = mpsc::sync_channel(1);
        let Some((input, stdout)) = child.stdin.take().zip(child.stdout.take()) else {
            stop(&mut child);
            bail!("missing desktop helper pipes");
        };
        let worker = std::thread::Builder::new()
            .name("desktop-helper".into())
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                let mut input = Some(input);
                while let Ok(request) = incoming.recv() {
                    let result = (|| {
                        let writer = input.as_mut().ok_or(std::io::ErrorKind::BrokenPipe)?;
                        writer.write_all(&request)?;
                        writer.flush()?;
                        if single {
                            input.take();
                        }
                        let mut out = Vec::new();
                        let mut limited = reader.by_ref().take(MAX_BYTES + 1);
                        if single {
                            limited.read_to_end(&mut out)?;
                        } else {
                            limited.read_until(b'\n', &mut out)?;
                            if out.last() != Some(&b'\n') {
                                return Err(std::io::ErrorKind::InvalidData.into());
                            }
                        }
                        if out.len() as u64 > MAX_BYTES {
                            return Err(std::io::ErrorKind::InvalidData.into());
                        }
                        Ok(out)
                    })();
                    let done = result.is_err() || single;
                    if outgoing.send(result).is_err() || done {
                        return;
                    }
                }
            });
        if let Err(error) = worker {
            stop(&mut child);
            return Err(error.into());
        }
        Ok(Self {
            child,
            requests,
            replies,
            stopped: false,
        })
    }

    pub(super) fn call(&mut self, data: Vec<u8>, budget: Duration) -> Result<Vec<u8>> {
        ensure!(
            !self.stopped && data.len() <= 128 * 1024,
            "desktop helper unavailable or request too large"
        );
        if self.requests.try_send(data).is_ok() {
            if let Ok(Ok(reply)) = self.replies.recv_timeout(budget) {
                return Ok(reply);
            }
        }
        stop(&mut self.child);
        self.stopped = true;
        bail!("desktop helper stopped or timed out. Check the target before retrying")
    }
}
fn stop(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}
impl Drop for Helper {
    fn drop(&mut self) {
        if !self.stopped {
            stop(&mut self.child);
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    #[test]
    fn replies_are_framed_and_timeout_retires_helper() {
        let mut helper = Helper::start(&mut Command::new("/bin/cat"), false).unwrap();
        for input in ["one\n", "中文\n"] {
            assert_eq!(
                helper
                    .call(input.as_bytes().to_vec(), Duration::from_secs(2))
                    .unwrap(),
                input.as_bytes()
            );
        }
        assert!(helper
            .call(b"incomplete".to_vec(), Duration::from_millis(100))
            .is_err());
        assert!(helper.child.try_wait().unwrap().is_some());
        assert!(helper
            .call(b"next\n".to_vec(), Duration::from_secs(1))
            .is_err());
        let mut once = Helper::start(&mut Command::new("/bin/cat"), true).unwrap();
        assert_eq!(
            once.call(b"private".to_vec(), Duration::from_secs(2))
                .unwrap(),
            b"private"
        );
    }
}
