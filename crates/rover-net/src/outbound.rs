//! Bounded per-peer queues. A frame-count limit alone still allows hundreds
//! of large replies to accumulate behind one stalled transport. The byte
//! budget is restored on dequeue, cancellation and receiver drop.
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tokio::sync::{mpsc, OwnedSemaphorePermit, Semaphore};

const BYTE_BUDGET: usize = 16 * 1024 * 1024;
struct Queued<T> {
    value: T,
    _bytes: OwnedSemaphorePermit,
}

pub(crate) struct Sender<T> {
    queue: mpsc::Sender<Queued<T>>,
    budget: Arc<Semaphore>,
    lagged: Arc<AtomicBool>,
}
pub struct Receiver<T> {
    queue: mpsc::Receiver<Queued<T>>,
    lagged: Arc<AtomicBool>,
}

pub(crate) fn channel<T>(limit: usize) -> (Sender<T>, Receiver<T>) {
    let (tx, rx) = mpsc::channel(limit);
    let lagged = Arc::new(AtomicBool::new(false));
    (
        Sender {
            queue: tx,
            budget: Arc::new(Semaphore::new(BYTE_BUDGET)),
            lagged: lagged.clone(),
        },
        Receiver { queue: rx, lagged },
    )
}

// A single large snapshot can travel through an empty queue. It must drain
// completely before any more frames can be queued behind it.
fn weight(size: usize) -> u32 {
    size.clamp(1, BYTE_BUDGET) as u32
}

impl<T> Sender<T> {
    pub(crate) fn is_closed(&self) -> bool {
        self.queue.is_closed()
    }
    pub(crate) fn try_send(&self, value: T, size: usize) -> bool {
        let Ok(bytes) = self.budget.clone().try_acquire_many_owned(weight(size)) else {
            return false;
        };
        self.queue
            .try_send(Queued {
                value,
                _bytes: bytes,
            })
            .is_ok()
    }
    pub(crate) async fn send(&self, value: T, size: usize) -> bool {
        let Ok(bytes) = self.budget.clone().acquire_many_owned(weight(size)).await else {
            return false;
        };
        self.queue
            .send(Queued {
                value,
                _bytes: bytes,
            })
            .await
            .is_ok()
    }
    pub(crate) fn mark_lagged(&self) {
        self.lagged.store(true, Ordering::Release)
    }
}

impl<T> Receiver<T> {
    pub async fn recv(&mut self) -> Option<T> {
        if self.lagged.load(Ordering::Acquire) {
            return None;
        }
        self.queue.recv().await.map(|packet| packet.value)
    }
    pub(crate) fn lagged(&self) -> bool {
        self.lagged.load(Ordering::Acquire)
    }
}
