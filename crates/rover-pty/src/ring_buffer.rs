//! Fixed-capacity circular byte buffer tracking a monotonic total-written
//! sequence offset so reconnecting clients can replay missed terminal output
//! without unbounded memory growth.

use rover_protocol::DEFAULT_PTY_BUFFER_BYTES;
use std::sync::Mutex;

pub const DEFAULT_RING_BUFFER_BYTES: usize = DEFAULT_PTY_BUFFER_BYTES;

struct RingInner {
    buf: Vec<u8>,
    cap: usize,
    write_pos: usize,
    size: usize,
    total_written: u64,
}

pub struct RingBuffer {
    inner: Mutex<RingInner>,
}

impl RingBuffer {
    pub fn new(capacity: usize) -> Self {
        let cap = if capacity == 0 {
            DEFAULT_RING_BUFFER_BYTES
        } else {
            capacity
        };
        Self {
            inner: Mutex::new(RingInner {
                buf: vec![0u8; cap.min(4096)],
                cap,
                write_pos: 0,
                size: 0,
                total_written: 0,
            }),
        }
    }

    /// Appends `data` into the circular buffer, overwriting oldest bytes when full.
    /// Returns the new monotonic total-written byte offset.
    pub fn write(&self, data: &[u8]) -> u64 {
        let mut r = self.inner.lock().expect("ring buffer mutex poisoned");
        if data.is_empty() {
            return r.total_written;
        }
        let needed = r.cap.min(r.size.saturating_add(data.len()));
        if needed > r.buf.len() {
            let next_len = r.cap.min(needed.max(r.buf.len() * 2));
            r.buf.resize(next_len, 0);
        }
        r.total_written = r.total_written.saturating_add(data.len() as u64);

        let cap = r.cap;
        if data.len() >= cap {
            let start = data.len() - cap;
            r.buf[..cap].copy_from_slice(&data[start..]);
            r.write_pos = 0;
            r.size = cap;
            return r.total_written;
        }

        let wp = r.write_pos;
        let first = cap - wp;
        if data.len() <= first {
            let end = wp + data.len();
            r.buf[wp..end].copy_from_slice(data);
            r.write_pos = end % cap;
        } else {
            r.buf[wp..cap].copy_from_slice(&data[..first]);
            let rem = data.len() - first;
            r.buf[..rem].copy_from_slice(&data[first..]);
            r.write_pos = rem;
        }

        r.size = (r.size + data.len()).min(r.cap);
        r.total_written
    }

    /// Returns `(retained_bytes, current_seq, dropped_before_window)`.
    pub fn snapshot(&self) -> (Vec<u8>, u64, u64) {
        let r = self.inner.lock().expect("ring buffer mutex poisoned");
        let seq = r.total_written;
        if r.size == 0 {
            return (Vec::new(), seq, 0);
        }
        let dropped = r.total_written.saturating_sub(r.size as u64);
        let mut out = vec![0u8; r.size];
        if r.size < r.cap {
            out.copy_from_slice(&r.buf[..r.size]);
            return (out, seq, dropped);
        }
        let first = r.cap - r.write_pos;
        out[..first].copy_from_slice(&r.buf[r.write_pos..r.cap]);
        out[first..].copy_from_slice(&r.buf[..r.write_pos]);
        (out, seq, dropped)
    }

    /// Reads bytes written after `since_seq`, returning `(bytes, end_seq, dropped_bytes)`.
    pub fn read_since(&self, since_seq: u64) -> (Vec<u8>, u64, u64) {
        let cap = self.cap();
        self.read_since_limited(since_seq, cap)
    }

    /// Reads at most `limit` bytes written after `since_seq`.
    pub fn read_since_limited(&self, mut since_seq: u64, limit: usize) -> (Vec<u8>, u64, u64) {
        let r = self.inner.lock().expect("ring buffer mutex poisoned");
        let seq = r.total_written;
        if r.size == 0 || since_seq >= seq || limit == 0 {
            return (Vec::new(), seq, 0);
        }
        let window_start = r.total_written.saturating_sub(r.size as u64);
        let mut dropped = 0u64;
        if since_seq < window_start {
            dropped = window_start - since_seq;
            since_seq = window_start;
        }
        let available = (seq - since_seq) as usize;
        let delta_len = available.min(limit);
        let mut out = vec![0u8; delta_len];
        let start_idx = (r.write_pos + r.cap - (available % r.cap)) % r.cap;
        if start_idx + delta_len <= r.cap {
            out.copy_from_slice(&r.buf[start_idx..start_idx + delta_len]);
        } else {
            let first = r.cap - start_idx;
            out[..first].copy_from_slice(&r.buf[start_idx..r.cap]);
            out[first..].copy_from_slice(&r.buf[..delta_len - first]);
        }
        (out, since_seq + delta_len as u64, dropped)
    }

    pub fn len(&self) -> usize {
        self.inner.lock().expect("ring buffer mutex poisoned").size
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn cap(&self) -> usize {
        self.inner.lock().expect("ring buffer mutex poisoned").cap
    }

    pub fn total_written(&self) -> u64 {
        self.inner
            .lock()
            .expect("ring buffer mutex poisoned")
            .total_written
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrap_snapshot_and_read_since_track_dropped_bytes_accurately() {
        let rb = RingBuffer::new(10);
        assert_eq!(rb.write(b"12345"), 5);
        assert_eq!(rb.len(), 5);
        let (snap, seq, dropped) = rb.snapshot();
        assert_eq!(snap, b"12345");
        assert_eq!(seq, 5);
        assert_eq!(dropped, 0);

        // Partial delta read
        let (delta, end, drop1) = rb.read_since(2);
        assert_eq!(delta, b"345");
        assert_eq!(end, 5);
        assert_eq!(drop1, 0);

        // Wrap around capacity=10
        assert_eq!(rb.write(b"67890abc"), 13);
        let (snap2, seq2, drop2) = rb.snapshot();
        assert_eq!(snap2, b"4567890abc");
        assert_eq!(seq2, 13);
        assert_eq!(drop2, 3);

        // Read from stale offset 1 reports 2 dropped bytes (window starts at 3)
        let (chunk, end2, drop3) = rb.read_since_limited(1, 4);
        assert_eq!(chunk, b"4567");
        assert_eq!(end2, 7);
        assert_eq!(drop3, 2);

        // Oversized write keeps only the final cap bytes
        assert_eq!(rb.write(b"ABCDEFGHIJKLMNO"), 28);
        let (snap3, seq3, drop4) = rb.snapshot();
        assert_eq!(snap3, b"FGHIJKLMNO");
        assert_eq!(seq3, 28);
        assert_eq!(drop4, 18);
    }
}
