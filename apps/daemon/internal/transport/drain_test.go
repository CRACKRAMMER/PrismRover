package transport

import (
	"context"
	"encoding/json"
	"testing"
)

func TestAdmitOrDrain(t *testing.T) {
	r := NewRouter()
	s := Server{router: r}
	started, finish, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	r.Register("test", func(context.Context, *ClientConn, json.RawMessage) (any, error) {
		close(started)
		<-finish
		return true, nil
	})
	frame := []byte(`{"jsonrpc":"2.0","method":"test","id":1}`)
	go func() { defer close(done); r.Dispatch(context.Background(), nil, frame) }()
	<-started
	idle := func() bool { return true }
	if s.DrainIfIdle(idle) {
		t.Fatal("drained during RPC")
	}
	close(finish)
	<-done
	if s.DrainIfIdle(func() bool { return false }) {
		t.Fatal("drained with work")
	}
	if !s.DrainIfIdle(idle) {
		t.Fatal("idle process did not drain")
	}
	if r.Dispatch(context.Background(), nil, frame).Error == nil {
		t.Fatal("accepted new RPC during shutdown")
	}
}
