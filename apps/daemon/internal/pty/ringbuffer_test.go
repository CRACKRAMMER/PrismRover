package pty

import (
	"bytes"
	"sync"
	"testing"
)

func TestRingBufferWrapAndReadSince(t *testing.T) {
	rb := NewRingBuffer(10)

	seq1 := rb.Write([]byte("hello"))
	if seq1 != 5 || rb.Len() != 5 {
		t.Fatalf("expected seq=5 len=5, got seq=%d len=%d", seq1, rb.Len())
	}

	snap, seq, dropped := rb.Snapshot()
	if string(snap) != "hello" || seq != 5 || dropped != 0 {
		t.Fatalf("unexpected snapshot: %q seq=%d dropped=%d", snap, seq, dropped)
	}

	// Write another 8 bytes -> total 13, capacity 10 -> retains last 10 bytes ("llo1234567")
	seq2 := rb.Write([]byte("12345678"))
	if seq2 != 13 || rb.Len() != 10 {
		t.Fatalf("expected seq=13 len=10, got seq=%d len=%d", seq2, rb.Len())
	}

	snap, seq, dropped = rb.Snapshot()
	if string(snap) != "lo12345678" || seq != 13 || dropped != 3 {
		t.Fatalf("expected %q seq=13 dropped=3, got %q seq=%d dropped=%d", "lo12345678", snap, seq, dropped)
	}

	// ReadSince within window (since seq=8 -> last 5 bytes "45678")
	delta, seq, dropped := rb.ReadSince(8)
	if string(delta) != "45678" || seq != 13 || dropped != 0 {
		t.Fatalf("expected delta %q seq=13 dropped=0, got %q seq=%d dropped=%d", "45678", delta, seq, dropped)
	}

	// ReadSince before window (since seq=1 -> window starts at 3 -> dropped=2, returns full window)
	delta, seq, dropped = rb.ReadSince(1)
	if string(delta) != "lo12345678" || seq != 13 || dropped != 2 {
		t.Fatalf("expected full window with dropped=2, got %q seq=%d dropped=%d", delta, seq, dropped)
	}

	// Write payload larger than capacity -> keeps tail
	seq3 := rb.Write([]byte("ABCDEFGHIJKLMNO")) // 15 bytes
	if seq3 != 28 {
		t.Fatalf("expected seq=28, got %d", seq3)
	}
	snap, _, dropped = rb.Snapshot()
	if string(snap) != "FGHIJKLMNO" || dropped != 18 {
		t.Fatalf("expected %q dropped=18, got %q dropped=%d", "FGHIJKLMNO", snap, dropped)
	}
}

func TestRingBufferDefault8MiBAndConcurrency(t *testing.T) {
	rb := NewRingBuffer(0)
	if rb.Cap() != 8*1024*1024 {
		t.Fatalf("expected 8MiB default capacity, got %d", rb.Cap())
	}

	var wg sync.WaitGroup
	chunk := bytes.Repeat([]byte("A"), 4096)
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 100; j++ {
				rb.Write(chunk)
				_, _, _ = rb.Snapshot()
			}
		}()
	}
	wg.Wait()

	if rb.TotalWritten() != 8*100*4096 {
		t.Fatalf("unexpected total written: %d", rb.TotalWritten())
	}
	if rb.Len() != 8*100*4096 {
		t.Fatalf("lost history above 2 MiB, got %d", rb.Len())
	}
}

func TestReadSinceBoundedAcrossWrap(t *testing.T) {
	r := NewRingBuffer(7)
	r.Write([]byte("123456"))
	r.Write([]byte("789"))
	first, seq, dropped := r.readSince(0, 4)
	if string(first) != "3456" || seq != 6 || dropped != 2 {
		t.Fatalf("first chunk = %q,%d,%d", first, seq, dropped)
	}
	next, seq, dropped := r.readSince(seq, 4)
	if string(next) != "789" || seq != 9 || dropped != 0 {
		t.Fatalf("final chunk = %q,%d,%d", next, seq, dropped)
	}
}
