package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"strings"
)

// ImportConversation projects completed text turns only. No tools, credentials,
// permissions, running processes or external session IDs are accepted.
func (s *Store) ImportConversation(ctx context.Context, child *protocol.Thread, items []protocol.HistoryMessage) error {
	if len(items) == 0 || len(items) > 256 || items[0].Role != "user" || items[len(items)-1].Role != "assistant" {
		return errors.New("expected a completed conversation of up to 256 messages")
	}
	var size, turns int
	for _, m := range items {
		size += len(m.Text)
		if size > 512*1024 || strings.TrimSpace(m.Text) == "" || (m.Role != "user" && m.Role != "assistant") {
			return errors.New("invalid conversation text or more than 512 KiB")
		}
		if m.Role == "user" {
			turns++
		}
	}
	child.TurnCount = turns
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = upsertThread(ctx, tx, *child); err != nil {
		return err
	}
	turn := 0
	for i, m := range items {
		if m.Role == "user" {
			turn++
		}
		fields := map[string]any{"text": m.Text, "imported": true}
		if i == len(items)-1 {
			fields["forkedFrom"] = "import"
		}
		payload, err := json.Marshal(fields)
		if err != nil {
			return err
		}
		ev := protocol.ThreadEvent{ID: fmt.Sprintf("import_%s_%d", child.ID, i), ThreadID: child.ID, Kind: m.Role + "_message", Turn: turn, Timestamp: child.CreatedAt, Payload: payload}
		data, err := json.Marshal(protocol.ThreadEventNotification{Event: ev})
		if err != nil {
			return err
		}
		res, err := tx.ExecContext(ctx, "INSERT INTO events(stream,method,payload,created_at) VALUES(?,?,?,?)", "thread:"+child.ID, protocol.EventThreadEvent, string(data), child.CreatedAt)
		if err != nil {
			return err
		}
		id, err := res.LastInsertId()
		if err != nil {
			return err
		}
		if _, err = tx.ExecContext(ctx, "INSERT INTO thread_events(id,event_id,thread_id,turn,kind,payload_json,created_at) VALUES(?,?,?,?,?,?,?)", ev.ID, id, child.ID, turn, ev.Kind, string(payload), child.CreatedAt); err != nil {
			return err
		}
	}
	return tx.Commit()
}
