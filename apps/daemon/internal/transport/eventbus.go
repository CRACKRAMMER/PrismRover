package transport

import (
	"context"
	"encoding/json"
	"sync"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/store"
)

// EventBus persists durable domain events to SQLite (assigning monotonic eventIds)
// and fans out notifications to all connected WebSocket clients.
type EventBus struct {
	durable sync.Mutex
	mu      sync.RWMutex
	store   *store.Store
	subs    map[string]chan protocol.Notification
}

// NewEventBus creates an EventBus backed by the SQLite store.
func NewEventBus(st *store.Store) *EventBus {
	return &EventBus{
		store: st,
		subs:  make(map[string]chan protocol.Notification),
	}
}

// Subscribe registers a live client notification stream and returns an unsubscribe func.
func (b *EventBus) Subscribe(clientID string, bufSize int) (<-chan protocol.Notification, func()) {
	if bufSize <= 0 {
		bufSize = 128
	}
	ch := make(chan protocol.Notification, bufSize)
	b.mu.Lock()
	if old, ok := b.subs[clientID]; ok {
		close(old)
	}
	b.subs[clientID] = ch
	b.mu.Unlock()

	return ch, func() {
		b.mu.Lock()
		if cur, ok := b.subs[clientID]; ok && cur == ch {
			delete(b.subs, clientID)
			close(cur)
		}
		b.mu.Unlock()
	}
}

// PublishDurable persists an event into SQLite with a monotonic eventId and broadcasts it.
func (b *EventBus) PublishDurable(ctx context.Context, stream, method string, payload any) (protocol.StoredEvent, error) {
	b.durable.Lock()
	defer b.durable.Unlock()
	stored, err := b.store.AppendEvent(ctx, stream, method, payload)
	if err != nil {
		return protocol.StoredEvent{}, err
	}

	notif := protocol.Notification{
		JSONRPC:   protocol.JSONRPCVersion,
		Method:    method,
		Params:    json.RawMessage(stored.Payload),
		EventID:   stored.EventID,
		Timestamp: stored.CreatedAt,
	}
	b.fanout(notif)
	return stored, nil
}

// PublishEphemeral broadcasts a transient notification without persisting to SQLite.
func (b *EventBus) PublishEphemeral(method string, payload any) {
	notif := protocol.Notification{
		JSONRPC:   protocol.JSONRPCVersion,
		Method:    method,
		Params:    payload,
		Timestamp: time.Now().UTC().Format(time.RFC3339Nano),
	}
	b.fanout(notif)
}

func (b *EventBus) fanout(notif protocol.Notification) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for id, ch := range b.subs {
		select {
		case ch <- notif:
		default:
			// Force resync instead of silently skipping a durable decision.
			if notif.EventID > 0 {
				delete(b.subs, id)
				close(ch)
			}
		}
	}
}
