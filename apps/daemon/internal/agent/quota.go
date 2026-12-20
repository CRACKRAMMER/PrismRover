package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

// QuotaFailure describes a detected provider rate-limit or quota exhaustion error.
type QuotaFailure struct {
	Detected   bool     `json:"detected"`
	HTTPStatus int      `json:"httpStatus,omitempty"`
	Reason     string   `json:"reason"`
	RetryAfter string   `json:"retryAfter,omitempty"`
	Suggested  []string `json:"suggestedProviders,omitempty"`
}

// PortableHandoffSnapshot is a self-contained portable summary of a thread's
// worktree state, latest checkpoint, recent turns, and any interrupted prompt
// (e.g. after a 429/Quota exhaustion), enabling one-click handoff to another provider.
type PortableHandoffSnapshot struct {
	ThreadID           string               `json:"threadId"`
	FromProvider       string               `json:"fromProvider"`
	FromModel          string               `json:"fromModel,omitempty"`
	WorktreeID         string               `json:"worktreeId"`
	WorktreeName       string               `json:"worktreeName"`
	Branch             string               `json:"branch"`
	WorktreePath       string               `json:"worktreePath,omitempty"`
	DiffSummary        string               `json:"diffSummary,omitempty"`
	Additions          int                  `json:"additions"`
	Deletions          int                  `json:"deletions"`
	LatestCheckpoint   *protocol.Checkpoint `json:"latestCheckpoint,omitempty"`
	QuotaExhausted     bool                 `json:"quotaExhausted,omitempty"`
	FailedPrompt       string               `json:"failedPrompt,omitempty"`
	SuggestedProviders []string             `json:"suggestedProviders,omitempty"`
	Summary            string               `json:"summary"`
}

// DefaultQuotaPatterns detect HTTP 429 / provider quota exhaustion in CLI PTY output or ACP errors.
var DefaultQuotaPatterns = []string{
	`(?i)\bRESOURCE_EXHAUSTED\b`,
	`(?i)\binsufficient_quota\b`,
	`(?i)\bquota\s+(exceeded|reached|exhausted|limit)\b`,
	`(?i)\b(rate[\s_-]*limit(ed)?(\s+exceeded|\s+reached|\s+error)?)\b`,
	`(?i)\btoo\s+many\s+requests\b`,
	`(?i)\b(http|status|code|error)\s*[:=]?\s*429\b`,
	`(?i)\b429\s+too\s+many\s+requests\b`,
	`(?i)\bcredit\s+balance\s+is\s+too\s+low\b`,
	`(?i)\b(usage|monthly|daily|spending|billing)\s+(hard\s+)?limit\s+(reached|exceeded)\b`,
	`(?i)\boverloaded_error\b`,
	`(?i)\bout\s+of\s+(quota|credits)\b`,
}

var (
	quotaRegexes = compilePatterns(DefaultQuotaPatterns)
	retryAfterRE = regexp.MustCompile(`(?i)(?:retry[- ]after[:\s]+|try again in\s+|resets?\s+in\s+|wait\s+)([0-9]+\s*(?:ms|s|sec(?:onds?)?|m|min(?:utes?)?|h|hours?|d|days?)(?:\s*[0-9]+\s*(?:m|min|s|sec))?|[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z?)`)
)

// DetectQuotaExhausted inspects an error or terminal output snippet for HTTP 429 /
// quota / rate-limit exhaustion signals and extracts any retry-after hint.
func DetectQuotaExhausted(text string) (QuotaFailure, bool) {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return QuotaFailure{}, false
	}
	matched := false
	for _, re := range quotaRegexes {
		if re.MatchString(trimmed) {
			matched = true
			break
		}
	}
	if !matched {
		return QuotaFailure{}, false
	}
	qf := QuotaFailure{
		Detected: true,
		Reason:   truncate(trimmed, 300),
	}
	if strings.Contains(trimmed, "429") || strings.Contains(strings.ToLower(trimmed), "too many requests") || strings.Contains(strings.ToLower(trimmed), "resource_exhausted") {
		qf.HTTPStatus = 429
	}
	if m := retryAfterRE.FindStringSubmatch(trimmed); len(m) > 1 {
		qf.RetryAfter = strings.TrimSpace(m[1])
	}
	return qf, true
}

func (m *Manager) handoffOptions(current, worktree string) []string {
	var out []string
	for _, a := range m.discover(context.Background(), false, false) {
		if a.ID != current && a.Available && (a.ID != "agy" || slices.Contains(a.AllowedWorktrees, worktree)) {
			out = append(out, a.ID)
		}
	}
	return out
}

// ExportHandoffBundle builds a portable handoff snapshot for threadID capturing
// branch state, latest hidden checkpoint, recent conversation turns, and any
// quota-interrupted prompt so callers can cleanly switch providers.
func (m *Manager) ExportHandoffBundle(ctx context.Context, threadID string) (PortableHandoffSnapshot, error) {
	ts, err := m.state(threadID)
	if err != nil {
		return PortableHandoffSnapshot{}, err
	}
	ts.mu.Lock()
	th := ts.thread
	failedPrompt := ts.lastFailedPrompt
	quotaFail := ts.lastQuotaFailure
	ts.mu.Unlock()

	wtInfo, _ := m.resolveWorktree(ctx, th.WorktreeID)
	events, err := m.opts.Store.RecentConversation(ctx, th.ID)
	if err != nil {
		return PortableHandoffSnapshot{}, err
	}
	checkpoints, _ := m.opts.Store.ListCheckpoints(ctx, th.ID)
	var latestCP *protocol.Checkpoint
	if len(checkpoints) > 0 {
		cp := checkpoints[len(checkpoints)-1]
		latestCP = &cp
	}

	suggested := m.handoffOptions(th.Provider, th.WorktreeID)
	summary := buildPortableHandoffSummary(th, wtInfo, events, latestCP, "", "", "", failedPrompt, quotaFail)

	return PortableHandoffSnapshot{
		ThreadID:           th.ID,
		FromProvider:       th.Provider,
		FromModel:          th.Model,
		WorktreeID:         th.WorktreeID,
		WorktreeName:       firstNonEmpty(wtInfo.Worktree.Name, th.WorktreeID),
		Branch:             wtInfo.Worktree.Branch,
		WorktreePath:       wtInfo.Worktree.Path,
		DiffSummary:        wtInfo.DiffSummary,
		Additions:          wtInfo.Additions,
		Deletions:          wtInfo.Deletions,
		LatestCheckpoint:   latestCP,
		QuotaExhausted:     quotaFail != nil && quotaFail.Detected,
		FailedPrompt:       failedPrompt,
		SuggestedProviders: suggested,
		Summary:            summary,
	}, nil
}

func buildPortableHandoffSummary(
	th protocol.Thread,
	wt WorktreeInfo,
	events []protocol.ThreadEvent,
	latestCP *protocol.Checkpoint,
	toProvider, toModel, instructions string,
	failedPrompt string,
	quotaFail *QuotaFailure,
) string {
	var sb strings.Builder
	target := firstNonEmpty(toProvider, "next-provider")
	if toModel != "" {
		target += " (" + toModel + ")"
	}
	fmt.Fprintf(&sb, "Handoff from %s to %s on worktree %s", th.Provider, target, firstNonEmpty(wt.Worktree.Name, th.WorktreeID))
	if wt.Worktree.Branch != "" {
		fmt.Fprintf(&sb, " (branch %s)", wt.Worktree.Branch)
	}
	sb.WriteByte('\n')
	if wt.Worktree.Path != "" {
		fmt.Fprintf(&sb, "Path: %s\n", wt.Worktree.Path)
	}
	if strings.TrimSpace(wt.DiffSummary) != "" {
		fmt.Fprintf(&sb, "Branch status: %s\n", strings.TrimSpace(wt.DiffSummary))
	} else if wt.Additions > 0 || wt.Deletions > 0 {
		fmt.Fprintf(&sb, "Branch changes: +%d -%d\n", wt.Additions, wt.Deletions)
	}
	if latestCP != nil {
		fmt.Fprintf(&sb, "Latest checkpoint: turn %d (%s · %s)\n", latestCP.Turn, latestCP.Ref, truncate(latestCP.CommitSHA, 12))
	}
	if quotaFail != nil && quotaFail.Detected {
		fmt.Fprintf(&sb, "Handoff trigger: previous provider (%s) hit quota/rate limit (429)", th.Provider)
		if quotaFail.RetryAfter != "" {
			fmt.Fprintf(&sb, ", retry-after: %s", quotaFail.RetryAfter)
		}
		sb.WriteByte('\n')
	}
	if strings.TrimSpace(failedPrompt) != "" {
		fmt.Fprintf(&sb, "Interrupted prompt to resume: %s\n", truncate(strings.TrimSpace(failedPrompt), 400))
	}

	type highlight struct {
		turn int
		role string
		text string
	}
	var highlights []highlight
	for _, ev := range events {
		if ev.Kind != "user_message" && ev.Kind != "assistant_message" {
			continue
		}
		var body struct {
			Text string `json:"text"`
		}
		if json.Unmarshal(ev.Payload, &body) == nil && strings.TrimSpace(body.Text) != "" {
			role := "User"
			if ev.Kind == "assistant_message" {
				role = "Assistant"
				body.Text = dropInputEcho(body.Text)
				if body.Text == "" || (codexPaste.MatchString(body.Text) && (strings.Contains(body.Text, "Handoff instructions:") || strings.Contains(body.Text, "· Assistant]") || strings.Contains(body.Text, "Interview me about this topic"))) || strings.HasPrefix(body.Text, "[Handoff Context]") || strings.HasPrefix(body.Text, "[Mode: Plan only —") {
					continue
				}
			} else if strings.HasPrefix(body.Text, "Enter interactive Grill-Me interview mode about: ") {
				topic, _, _ := strings.Cut(strings.TrimPrefix(body.Text, "Enter interactive Grill-Me interview mode about: "), ".\nAsk ONE focused")
				body.Text = "!grill-me " + topic
			}
			highlights = append(highlights, highlight{turn: ev.Turn, role: role, text: truncate(strings.TrimSpace(body.Text), 240)})
		}
	}
	if len(highlights) > 6 {
		highlights = highlights[len(highlights)-6:]
	}
	if len(highlights) > 0 {
		sb.WriteString("Recent turns:\n")
		for _, h := range highlights {
			fmt.Fprintf(&sb, "- [Turn %d · %s] %s\n", h.turn, h.role, h.text)
		}
	}
	if strings.TrimSpace(instructions) != "" {
		fmt.Fprintf(&sb, "Handoff instructions: %s\n", strings.TrimSpace(instructions))
	}
	return strings.TrimSpace(sb.String())
}
