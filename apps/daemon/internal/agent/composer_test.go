package agent

import (
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"strings"
	"testing"
)

func TestCodexRedrawTranscript(t *testing.T) {
	p := "[Mode: Plan only — outline the implementation plan before editing files.]\n\n" + interviewPrompt("!grill-me 选择方案")
	bar := strings.Repeat("─", 60)
	echo := bar + "› " + strings.ReplaceAll(p, " ", "") + bar
	raw := "shortcuts" + echo + echo + bar + " Waiting for startup · esc cancel~/private\n• 保留这条回答。"
	if got := cleanCapture(cleanCodexFrames(raw, p), p); got != "• 保留这条回答。" {
		t.Fatal(got)
	}
	if got := cleanCodexFrames("plain\n› different", p); got != "plain\n› different" {
		t.Fatal(got)
	}
}
func TestProjectPromptIsData(t *testing.T) {
	s := composePromptText("compare", "", []protocol.ContextAttachment{{Type: "project", Label: "B / README", Snippet: "one\nsecond", Content: "unselected"}}, "")
	if !strings.Contains(s, `one\nsecond`) || strings.Contains(s, "unselected") || !strings.HasSuffix(s, "compare") {
		t.Fatal(s)
	}
}
