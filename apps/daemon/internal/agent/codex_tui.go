package agent

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"time"
)

// The native TUI writes committed scrollback in a restricted scrolling region.
// Its input editor, spinner, status bar and terminal title render outside it.
var codexRegion = regexp.MustCompile("(?s)\\x1b\\[1;[0-9]+r(.*?)\\x1b\\[r")
var codexActivity = regexp.MustCompile("\\x1b\\]7501;state=([a-z_]+):app=codex(?:\\x07|\\x1b\\\\)")
var codexWorked = regexp.MustCompile(`(?i)(^|\n)[ \t]*Worked for <?[0-9][0-9.hms ]*(?:\s*•\s*\d{1,2}:\d{2}(?: [ap]m)?)?\s*$`)
var codexPaste = regexp.MustCompile("(?:\\^\\[|\\x1b)\\[200~")
var codexPasteEnd = regexp.MustCompile("(?:\\^\\[|\\x1b)\\[201~")

type codexConsole struct {
	ready chan struct{}
	state string
	carry string
}

func (r *cliRuntime) observeCodex(data []byte) {
	c := r.console
	if c == nil {
		return
	}
	buf := c.carry + string(data)
	c.carry = ""
	if pos := strings.LastIndexByte(buf, 27); pos >= 0 && len(buf)-pos < 96 {
		last := buf[pos:]
		if last == "\x1b" || strings.HasPrefix(last, "\x1b]") && !strings.Contains(last, "\x07") {
			c.carry = last
		}
		// An ST terminator can be split between ESC and backslash.
		if last == "\x1b" {
			if start := strings.LastIndex(buf[:pos], "\x1b]7501;"); start >= 0 && len(buf)-start < 96 {
				c.carry = buf[start:]
			}
		}
	}
	for _, event := range codexActivity.FindAllStringSubmatch(buf, -1) {
		c.state = event[1]
		if c.state == "idle" || c.state == "done" {
			select {
			case <-c.ready:
			default:
				close(c.ready)
			}
		}
		if r.turn != nil {
			if c.state == "working" {
				r.turn.started = true
				r.turn.settled = time.Time{}
			}
			if r.turn.started && (c.state == "done" || c.state == "idle" || c.state == "error") {
				r.turn.settled = time.Now()
			}
		}
	}
	if t := r.turn; t != nil {
		t.screen.Write(data)
		if t.screen.Len() > 2<<20 {
			tail := tailString(t.screen.String(), 1<<20)
			t.screen.Reset()
			t.screen.WriteString(tail)
		}
	}
}

// No speculative Enter during first-run, login or trust prompts. The user can
// complete those in Raw CLI and then submit again. No prompt is replayed.
func (r *cliRuntime) awaitCodex(ctx context.Context) error {
	if r.console == nil {
		return nil
	}
	select {
	case <-r.console.ready:
		r.mu.Lock()
		state := r.console.state
		r.mu.Unlock()
		if state == "working" {
			return ErrTurnInProgress
		}
		return ctx.Err()
	case <-ctx.Done():
		return ctx.Err()
	case <-r.done:
		return ErrRuntimeExited
	case <-time.After(15 * time.Second):
		return errors.New("Codex is not ready. Check login or trust prompts in Raw CLI. No message was sent.")
	}
}

func codexTranscript(raw string) (string, bool) {
	regions := codexRegion.FindAllStringSubmatch(raw, -1)
	if len(regions) == 0 {
		return "", false
	}
	var messages []string
	for _, match := range regions {
		line := strings.TrimSpace(NormalizeTerminalText(StripANSI(match[1])))
		line = strings.TrimSpace(codexWorked.ReplaceAllString(line, ""))
		if line == "" || strings.HasPrefix(line, "›") || strings.HasPrefix(line, ">_ OpenAI Codex") {
			continue
		}
		if strings.HasPrefix(line, "• ") {
			line = strings.TrimPrefix(line, "• ")
		}
		messages = append(messages, strings.ReplaceAll(line, "\n  ", "\n"))
	}
	return tailString(strings.Join(messages, "\n"), 16*1024), true
}

// Earlier engines could write into a PTY still in cooked echo mode. Strip
// only the echoed paste and never use it as a previous assistant response.
func dropInputEcho(s string) string {
	s = strings.TrimSpace(s)
	if start := codexPaste.FindStringIndex(s); start != nil && start[0] == 0 {
		if end := codexPasteEnd.FindStringIndex(s); end != nil {
			return strings.TrimSpace(s[end[1]:])
		}
		return ""
	}
	return s
}

// The TUI renders fenced code as indented lines. Only rebuild a final,
// schema-checked question during an explicit interview or its follow-up.
func restoreCodexQuestion(text string) string {
	if !strings.HasSuffix(text, "}") || proverQuestionBlockRE.MatchString(text) {
		return text
	}
	for i, attempt := len(text), 0; i > 0 && attempt < 12; attempt++ {
		i = strings.LastIndexByte(text[:i], '{')
		if i < 0 {
			break
		}
		if i > 0 && text[i-1] != '\n' {
			continue
		}
		raw := strings.ReplaceAll(text[i:], "\n", "")
		fenced := "\x60\x60\x60prover-question\n" + raw + "\n\x60\x60\x60"
		if _, ok := ParseStructuredQuestion(fenced); ok {
			return text[:i] + fenced
		}
	}
	return text
}
