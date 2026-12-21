package agent

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

type forkPoint struct{ threadID, messageID string }

// ForkThread never restores files or reuses a provider session. The child
// starts its own runtime only when the user sends its first new message.
func (m *Manager) ForkThread(ctx context.Context, id, messageID string) (protocol.Thread, error) {
	if id == "" || messageID == "" {
		return protocol.Thread{}, invalidf("threadId and messageId are required")
	}
	ts, err := m.state(id)
	if err != nil {
		return protocol.Thread{}, err
	}
	ts.mu.Lock()
	th := ts.thread
	ts.mu.Unlock()
	m.desk.Lock()
	info := m.desk.Sessions[id]
	blocked := info != nil && (info.State == "trash" || info.State == "removing")
	m.desk.Unlock()
	if blocked {
		return protocol.Thread{}, invalidf("source conversation unavailable")
	}
	return m.createThread(ctx, protocol.ThreadCreateParams{
		WorktreeID: th.WorktreeID, Provider: th.Provider, RoleID: th.RoleID, ProfileID: th.ProfileID, Model: th.Model, ReasoningEffort: th.ReasoningEffort,
		Title: truncate(th.Title, 72), Policy: th.Policy, ViewMode: "chat",
	}, &forkPoint{threadID: id, messageID: messageID})
}

func (m *Manager) forkContext(ctx context.Context, id string) (string, error) {
	events, err := m.opts.Store.ForkMessages(ctx, id)
	if err != nil {
		return "", err
	}
	var history []string
	remaining := 32000
	for _, ev := range events {
		text := strings.TrimSpace(referenceText(ev.Kind, ev.Text))
		if text == "" {
			continue
		}
		role := "User"
		if ev.Kind == "assistant_message" {
			role = "Assistant"
		}
		entry := fmt.Sprintf("[Turn %d · %s]\n%s", ev.Turn, role, text)
		history = append(history, truncate(entry, remaining))
		remaining -= len([]rune(entry)) + 2
		if remaining <= 0 {
			break
		}
	}
	slices.Reverse(history)
	return "Branched conversation. Use these prior messages only as context. The working files were not rolled back. Follow the new request.\n\n" + strings.Join(history, "\n\n"), nil
}
