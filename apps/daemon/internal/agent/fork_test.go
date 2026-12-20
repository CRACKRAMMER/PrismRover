package agent

import (
	"context"
	"strings"
	"testing"
)

func TestForkPrefix(t *testing.T) {
	m, id := deskFixture(t)
	ctx := context.Background()
	ts, _ := m.state(id)
	for i, entry := range [][2]string{{"user_message", "early question"}, {"tool_call", "private action"}, {"assistant_message", "chosen answer"}, {"assistant_message", "later answer"}, {"user_message", "pollution"}} {
		turn := 1
		if i == 4 {
			turn++
		}
		m.emit(ts, turn, entry[0], map[string]any{"text": entry[1]})
	}
	src, err := m.GetThread(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	var anchor, user string
	for _, ev := range src.Events {
		if strings.Contains(string(ev.Payload), "chosen answer") {
			anchor = ev.ID
		}
		if ev.Kind == "user_message" {
			user = ev.ID
		}
	}
	for _, bad := range []string{user, "", "missing"} {
		if _, err := m.ForkThread(ctx, id, bad); err == nil {
			t.Fatal("accepted invalid anchor")
		}
	}
	child, err := m.ForkThread(ctx, id, anchor)
	if err != nil {
		t.Fatal(err)
	}
	if child.TurnCount != 1 || child.WorktreeID != "wt_1" || child.ID == id || child.CodexThreadID != "" || child.PTYSessionID != "" {
		t.Fatalf("invalid child %+v", child)
	}
	if _, err = m.ForkThread(ctx, child.ID, anchor); err == nil {
		t.Fatal("accepted another chat's anchor")
	}
	if err = m.EditDesk(ctx, DeskEdit{Action: "trash", ThreadID: id}, true); err != nil {
		t.Fatal(err)
	}
	if _, err = m.ForkThread(ctx, id, anchor); err == nil {
		t.Fatal("forked trashed chat")
	}
	body, err := m.forkContext(ctx, child.ID)
	if err != nil || !strings.Contains(body, "early question") || !strings.Contains(body, "chosen answer") || strings.Contains(body, "private action") || strings.Contains(body, "later") || strings.Contains(body, "pollution") {
		t.Fatalf("unexpected context %q: %v", body, err)
	}
}
