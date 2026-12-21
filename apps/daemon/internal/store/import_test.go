package store

import (
	"context"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"testing"
)

func TestImportText(t *testing.T) {
	db, err := Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx := context.Background()
	thread := protocol.Thread{ID: "imported", WorktreeID: "work"}
	history := []protocol.HistoryMessage{{Role: "user", Text: "start"}, {Role: "assistant", Text: "answer"}}
	for _, bad := range [][]protocol.HistoryMessage{nil, history[:1], {history[0], {Role: "tool", Text: "unsafe"}, history[1]}} {
		if db.ImportConversation(ctx, &thread, bad) == nil {
			t.Fatal("accepted invalid dialogue")
		}
	}
	if err := db.ImportConversation(ctx, &thread, history); err != nil {
		t.Fatal(err)
	}
	items, err := db.ListThreadEvents(ctx, thread.ID, 0, 100)
	if err != nil || len(items) != 2 || items[0].Kind != "user_message" || items[1].Kind != "assistant_message" || items[0].EventID >= items[1].EventID || thread.TurnCount != 1 {
		t.Fatal(err, items)
	}
}
