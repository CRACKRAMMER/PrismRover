//! Bound complete RTC replies by bytes as well as by count. Never block a
//! WebRTC callback on its own consumer. A gap invalidates the connection;
//! durable events are recovered using the existing replay cursor.
use std::sync::Arc;
use tokio::sync::{mpsc, watch, OwnedSemaphorePermit, Semaphore};

const MAX_BYTES: usize = 16 << 20;
const MAX_FRAMES: usize = 128;
struct Frame {
    text: String,
    _budget: OwnedSemaphorePermit,
}

pub(crate) struct Inbox {
    frames: mpsc::Receiver<Frame>,
    closed: watch::Receiver<bool>,
}

pub(super) struct Assembler {
    partial: Vec<u8>,
    ready: mpsc::Sender<Frame>,
    budget: Arc<Semaphore>,
    closed: watch::Sender<bool>,
}

pub(super) fn new() -> (Assembler, Inbox, watch::Sender<bool>) {
    let (ready, frames) = mpsc::channel(MAX_FRAMES);
    let (stop, closed) = watch::channel(false);
    let assembler = Assembler {
        partial: Vec::new(),
        ready,
        budget: Arc::new(Semaphore::new(MAX_BYTES)),
        closed: stop.clone(),
    };
    (assembler, Inbox { frames, closed }, stop)
}

impl Assembler {
    pub(super) fn push(&mut self, data: &[u8], finished: bool) {
        if *self.closed.borrow() {
            return;
        }
        if data.len() > MAX_BYTES - self.partial.len() {
            self.partial = Vec::new();
            self.closed.send_replace(true);
            return;
        }
        self.partial.extend_from_slice(data);
        if !finished {
            return;
        }
        let body = std::mem::take(&mut self.partial);
        let len = body.len();
        if let (Ok(text), Ok(permit)) = (
            String::from_utf8(body),
            self.budget.clone().try_acquire_many_owned(len as u32),
        ) {
            if self
                .ready
                .try_send(Frame {
                    text,
                    _budget: permit,
                })
                .is_ok()
            {
                return;
            }
        }
        self.closed.send_replace(true);
    }
}

impl Inbox {
    pub(crate) async fn recv(&mut self) -> Option<String> {
        tokio::select! {
            biased;
            _ = self.closed.wait_for(|closed| *closed) => None,
            frame = self.frames.recv() => frame.map(|f| f.text),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn unicode_fragments_close_on_bad_encoding_and_return_permits() {
        let (mut assembly, mut rx, _stop) = new();
        let split = "你好".as_bytes();
        assembly.push(&split[..2], false);
        assembly.push(&split[2..], true);
        assert_eq!(assembly.budget.available_permits(), MAX_BYTES - split.len());
        assert_eq!(rx.recv().await.as_deref(), Some("你好"));
        assert_eq!(assembly.budget.available_permits(), MAX_BYTES);
        assembly.push(&[0xff], true);
        assembly.push(b"never", true);
        assert!(rx.recv().await.is_none());
    }

    #[tokio::test]
    async fn overflow_or_disconnect_preempts_full_channel() {
        for overflow in [true, false] {
            let (mut assembly, mut rx, stop) = new();
            for _ in 0..MAX_FRAMES {
                assembly.push(b"event", true);
            }
            if overflow {
                assembly.push(b"last", true);
            } else {
                stop.send_replace(true);
            }
            assert!(rx.recv().await.is_none());
        }
        let (mut assembly, mut rx, _stop) = new();
        assembly.budget = Arc::new(Semaphore::new(7));
        assembly.push(b"first", true);
        assembly.push(b"four", true);
        assert!(rx.recv().await.is_none());
    }
}
