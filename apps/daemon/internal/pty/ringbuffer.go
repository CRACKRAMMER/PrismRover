package pty

import "sync"

// DefaultRingBufferBytes is the default 2 MiB ring buffer per PTY session.
const DefaultRingBufferBytes = 2 * 1024 * 1024

// RingBuffer is a thread-safe fixed-capacity circular byte buffer that tracks
// a monotonic byte sequence offset so reconnecting clients can replay history
// without unbounded memory growth.
type RingBuffer struct {
	mu           sync.Mutex
	buf          []byte
	cap          int
	writePos     int
	size         int
	totalWritten uint64
}

// NewRingBuffer allocates a circular buffer of size capacity bytes.
func NewRingBuffer(capacity int) *RingBuffer {
	if capacity <= 0 {
		capacity = DefaultRingBufferBytes
	}
	return &RingBuffer{
		buf: make([]byte, capacity),
		cap: capacity,
	}
}

// Write appends p into the ring buffer, overwriting oldest bytes if full.
// Returns the new monotonic total byte sequence number.
func (r *RingBuffer) Write(p []byte) uint64 {
	if len(p) == 0 {
		r.mu.Lock()
		seq := r.totalWritten
		r.mu.Unlock()
		return seq
	}

	r.mu.Lock()
	defer r.mu.Unlock()

	r.totalWritten += uint64(len(p))

	// If incoming slice is larger than the entire buffer, keep only the tail.
	if len(p) >= r.cap {
		copy(r.buf, p[len(p)-r.cap:])
		r.writePos = 0
		r.size = r.cap
		return r.totalWritten
	}

	first := r.cap - r.writePos
	if len(p) <= first {
		copy(r.buf[r.writePos:], p)
		r.writePos = (r.writePos + len(p)) % r.cap
	} else {
		copy(r.buf[r.writePos:], p[:first])
		rem := len(p) - first
		copy(r.buf[0:rem], p[first:])
		r.writePos = rem
	}

	if r.size+len(p) >= r.cap {
		r.size = r.cap
	} else {
		r.size += len(p)
	}
	return r.totalWritten
}

// Snapshot returns a contiguous copy of all bytes currently retained,
// the current monotonic sequence number, and total dropped bytes prior to the window.
func (r *RingBuffer) Snapshot() (data []byte, seq uint64, dropped uint64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.snapshotLocked()
}

// ReadSince returns only bytes written after sinceSeq if still available in the ring buffer.
// If sinceSeq is older than the retained window (or 0), it returns the full retained snapshot
// along with the number of bytes dropped relative to sinceSeq.
func (r *RingBuffer) ReadSince(sinceSeq uint64) (data []byte, seq uint64, dropped uint64) {
	r.mu.Lock()
	defer r.mu.Unlock()

	seq = r.totalWritten
	if r.size == 0 || sinceSeq >= seq {
		return nil, seq, 0
	}

	windowStart := r.totalWritten - uint64(r.size)
	if sinceSeq <= windowStart {
		full, _, _ := r.snapshotLocked()
		return full, seq, windowStart - sinceSeq
	}

	deltaLen := int(seq - sinceSeq)
	out := make([]byte, deltaLen)
	startIdx := (r.writePos - deltaLen + r.cap) % r.cap
	if startIdx+deltaLen <= r.cap {
		copy(out, r.buf[startIdx:startIdx+deltaLen])
	} else {
		first := r.cap - startIdx
		copy(out, r.buf[startIdx:])
		copy(out[first:], r.buf[:deltaLen-first])
	}
	return out, seq, 0
}

// Len returns the number of currently retained bytes.
func (r *RingBuffer) Len() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.size
}

// Cap returns the fixed byte capacity of the ring buffer.
func (r *RingBuffer) Cap() int {
	return r.cap
}

// TotalWritten returns the monotonic byte counter.
func (r *RingBuffer) TotalWritten() uint64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.totalWritten
}

func (r *RingBuffer) snapshotLocked() (data []byte, seq uint64, dropped uint64) {
	seq = r.totalWritten
	if r.size == 0 {
		return nil, seq, 0
	}
	dropped = r.totalWritten - uint64(r.size)
	out := make([]byte, r.size)
	if r.size < r.cap {
		copy(out, r.buf[:r.size])
		return out, seq, dropped
	}
	// Full buffer: oldest byte is at r.writePos.
	first := r.cap - r.writePos
	copy(out, r.buf[r.writePos:])
	copy(out[first:], r.buf[:r.writePos])
	return out, seq, dropped
}
