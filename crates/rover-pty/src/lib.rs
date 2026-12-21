//! Cross-platform persistent PTY subsystem for PrismRover (`proverd`).
//!
//! Uses `portable-pty` (Unix PTY + Windows ConPTY, zero CGO) with an 8 MiB
//! monotonic-sequence ring buffer per session, multi-client attach/detach with
//! history replay, dropped-bytes accounting, and a `CustomPty` hook for SSH
//! remote PTY sessions.

pub mod manager;
pub mod ring_buffer;

pub use manager::{
    CreateOptions, CustomPty, ExitEvent, OutputChunk, PtyCallbacks, PtyError, PtyManager,
    PtyResult, PtySessionHandle,
};
pub use ring_buffer::{RingBuffer, DEFAULT_RING_BUFFER_BYTES};
