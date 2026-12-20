package store

import (
	"context"
	"fmt"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

// ForkConversation copies just the visible dialogue prefix in one transaction.
// Event cursors retain their order within the new thread. No old events are
// republished on the host's live stream, and no approvals or tools are cloned.
func (s *Store) ForkConversation(ctx context.Context, child *protocol.Thread, parent, message string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var end int64
	err = tx.QueryRowContext(ctx, `SELECT e.rowid,e.turn FROM thread_events e JOIN threads t ON t.id=e.thread_id
 WHERE e.thread_id=? AND e.id=? AND t.worktree_id=? AND e.kind='assistant_message'
 AND e.turn>0 AND length(trim(json_extract(e.payload_json,'$.text')))>0`, parent, message, child.WorktreeID).Scan(&end, &child.TurnCount)
	if err != nil {
		return err
	}
	child.Title = fmt.Sprintf("↳ %d · %s", child.TurnCount, child.Title)
	if err = upsertThread(ctx, tx, *child); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO thread_events(id,event_id,thread_id,turn,kind,payload_json,created_at)
 SELECT 'evt_' || lower(hex(randomblob(12))),event_id,?,turn,kind,
 CASE WHEN id=? THEN json_set(payload_json,'$.forkedFrom',?) ELSE payload_json END,created_at
 FROM thread_events WHERE thread_id=? AND rowid<=? AND turn<=? AND kind IN ('user_message','assistant_message')
 ORDER BY event_id,rowid`, child.ID, message, parent, parent, end, child.TurnCount)
	if err != nil {
		return err
	}
	return tx.Commit()
}

type ForkMessage struct {
	Turn       int
	Kind, Text string
}

// Newest first so a long history cannot displace the selected answer.
func (s *Store) ForkMessages(ctx context.Context, id string) ([]ForkMessage, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT turn,kind,substr(json_extract(payload_json,'$.text'),1,32000)
 FROM thread_events WHERE thread_id=? AND kind IN ('user_message','assistant_message')
 ORDER BY event_id DESC,rowid DESC LIMIT 128`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var events []ForkMessage
	for rows.Next() {
		var ev ForkMessage
		if err := rows.Scan(&ev.Turn, &ev.Kind, &ev.Text); err != nil {
			return nil, err
		}
		events = append(events, ev)
	}
	return events, rows.Err()
}
