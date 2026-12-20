package transport

import (
	"context"
	"encoding/json"
	"testing"
	"time"
)

func TestEngineScopedAutomation(t *testing.T) {
	local := &ClientConn{local: true, done: make(chan struct{})}
	worker := &ClientConn{local: true, done: make(chan struct{}), sendCh: make(chan []byte, 4)}
	e := Engine{owner: local, kind: "browser", thread: "mine", current: generation{worker, 1}}
	call := func(op string, id uint64) error {
		raw, _ := json.Marshal(map[string]any{"op": op, "id": id})
		_, err := e.run(context.Background(), local, raw)
		return err
	}
	if _, err := e.run(context.Background(), &ClientConn{}, json.RawMessage(`{"op":"status"}`)); err == nil {
		t.Fatal("remote could manage local grant")
	}
	for _, tc := range [][2]string{{"other", "browser_use"}, {"mine", "computer_use"}} {
		if _, err := e.Tool(context.Background(), tc[0], tc[1], map[string]any{"op": "inspect"}); err == nil {
			t.Fatal("cross session access")
		}
	}
	go func() {
		for {
			select {
			case <-worker.done:
				return
			case raw := <-worker.sendCh:
				var req struct{ Params struct{ ID uint64 } }
				_ = json.Unmarshal(raw, &req)
				e.mu.Lock()
				e.reply <- response{ID: req.Params.ID, Result: map[string]any{"text": "ok", "image": "should stay local"}}
				e.mu.Unlock()
			}
		}
	}()
	defer close(worker.done)
	for i, op := range []string{"approve", "deny", "pause"} {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		done := make(chan bool, 1)
		go func() {
			out, err := e.Tool(ctx, "mine", "browser_use", map[string]any{"op": "click", "target": "test"})
			done <- err == nil && out == `{"text":"ok"}`
		}()
		for {
			e.mu.Lock()
			p := e.pending
			e.mu.Unlock()
			if p != nil {
				break
			}
			if ctx.Err() != nil {
				cancel()
				t.Fatal("missing approval")
			}
			time.Sleep(time.Millisecond)
		}
		if call("approve", 999) == nil {
			t.Fatal("invalid approval")
		}
		if err := call(op, uint64(i+1)); err != nil {
			cancel()
			t.Fatal(err)
		}
		if (<-done) != (op == "approve") {
			cancel()
			t.Fatal("unexpected decision")
		}
		cancel()
		if call("approve", uint64(i+1)) == nil {
			t.Fatal("reused approval")
		}
	}
	if _, err := e.Tool(context.Background(), "mine", "browser_use", map[string]any{"op": "inspect"}); err == nil {
		t.Fatal("read during pause")
	}
}
