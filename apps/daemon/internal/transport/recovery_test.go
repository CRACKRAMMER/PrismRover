package transport

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

func TestURLReplayAcrossQueueAndPageBoundaries(t *testing.T) {
	ts, _, bus, _, _ := newTestServer(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	const history = 711
	for i := 1; i <= history; i++ {
		ev, err := bus.PublishDurable(ctx, "thread", "test.event", i)
		if err != nil || ev.EventID != int64(i) {
			t.Fatal(ev, err)
		}
	}
	ws, _, err := websocket.Dial(ctx, wsURLFor(ts)+"?lastEventId=1", &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer secret-test-token"}}})
	if err != nil {
		t.Fatal(err)
	}
	defer ws.CloseNow()
	// This event may be in the replay page or the live queue, but only once.
	if _, err = bus.PublishDurable(ctx, "thread", "test.event", history+1); err != nil {
		t.Fatal(err)
	}
	for i := 2; i <= history+2; i++ {
		if i == history+2 {
			if _, err = bus.PublishDurable(ctx, "thread", "test.event", i); err != nil {
				t.Fatal(err)
			}
		}
		_, frame, err := ws.Read(ctx)
		if err != nil {
			t.Fatalf("event %d: %v", i, err)
		}
		var n protocol.Notification
		if err := json.Unmarshal(frame, &n); err != nil || n.EventID != int64(i) {
			t.Fatalf("expected %d, got %s: %v", i, frame, err)
		}
	}
}

func TestVirtualQueuePreservesTerminalReplies(t *testing.T) {
	_, srv, _, _, _ := newTestServer(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	const frames = 330
	receive := make(chan []byte)
	session := srv.OpenVirtualSession(ctx, func(frame []byte) error {
		select {
		case receive <- frame:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	})
	defer session.Close()
	// Simulate a transport stall long enough to fill the queue.
	blocked := make(chan struct{})
	go func() {
		for i := 1; i <= frames; i++ {
			session.HandleFrame([]byte(fmt.Sprintf(`{"jsonrpc":"2.0","method":"pty.list","id":%d}`, i)))
			if i == 257 {
				close(blocked)
			}
		}
	}()
	select {
	case <-blocked:
	case <-ctx.Done():
		t.Fatal("queue did not fill")
	}
	for i := 1; i <= frames; i++ {
		select {
		case frame := <-receive:
			var r protocol.Response
			if err := json.Unmarshal(frame, &r); err != nil || string(r.ID) != fmt.Sprint(i) || r.Error != nil {
				t.Fatalf("reply %d: %s %v", i, frame, err)
			}
		case <-ctx.Done():
			t.Fatalf("lost reply %d", i)
		}
	}
}

func TestControlTransitionOnSaturatedClient(t *testing.T) {
	dropped := make(chan struct{}, 1)
	c := &ClientConn{done: make(chan struct{}), sendCh: make(chan []byte, 1), disconnect: func() { dropped <- struct{}{} }}
	c.sendCh <- []byte("pending")
	s := &Server{owners: map[string]*ClientConn{"term": c}}
	s.releaseControls(c)
	if len(s.owners) > 0 {
		t.Fatal("control retained")
	}
	select {
	case <-dropped:
	case <-time.After(2 * time.Second):
		t.Fatal("stale UI was not resynchronized")
	}
}

func TestLateAttachReleasesDetachedSession(t *testing.T) {
	c := &ClientConn{done: make(chan struct{}), ptyHooks: map[string]func(){}}
	close(c.done)
	detached := false
	c.trackPTY("term", func() { detached = true })
	if !detached || len(c.ptyHooks) != 0 {
		t.Fatal("late attachment survived disconnection")
	}
}
