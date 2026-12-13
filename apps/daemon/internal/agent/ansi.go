package agent

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

// ansiSequenceRE matches CSI, OSC, DCS/SOS/PM/APC strings, two-byte ESC sequences
// and stray C0 control characters (except \t, \n, \r).
var ansiSequenceRE = regexp.MustCompile(
	`\x1b\[[0-?]*[ -/]*[@-~]` + // CSI ... final byte
		`|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)` + // OSC ... BEL | ST
		`|\x1b[PX^_][^\x1b]*\x1b\\` + // DCS / SOS / PM / APC ... ST
		`|\x1b[ -/]*[0-~]` + // two-byte / nF escape sequences
		`|[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]`, // C0 controls
)

// StripANSI removes terminal escape sequences and control characters from s,
// preserving tabs, newlines and carriage returns.
func StripANSI(s string) string {
	out := ansiSequenceRE.ReplaceAllString(s, "")
	return strings.ReplaceAll(out, "\x1b", "")
}

// NormalizeTerminalText collapses carriage-return line rewrites (spinners,
// progress bars) the way a terminal would display the final state of each line.
func NormalizeTerminalText(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	if !strings.Contains(s, "\r") {
		return s
	}
	lines := strings.Split(s, "\n")
	for i, line := range lines {
		if !strings.Contains(line, "\r") {
			continue
		}
		segs := strings.Split(line, "\r")
		final := ""
		for j := len(segs) - 1; j >= 0; j-- {
			if strings.TrimSpace(segs[j]) != "" {
				final = segs[j]
				break
			}
		}
		lines[i] = final
	}
	return strings.Join(lines, "\n")
}

// ansiStripper is a streaming ANSI stripper that carries incomplete escape
// sequences and partial UTF-8 runes across PTY chunk boundaries.
type ansiStripper struct {
	carry []byte
}

func (a *ansiStripper) Feed(p []byte) string {
	data := make([]byte, 0, len(a.carry)+len(p))
	data = append(data, a.carry...)
	data = append(data, p...)
	a.carry = a.carry[:0]

	// Carry a trailing, incomplete escape sequence.
	if idx := lastIndexByte(data, 0x1b); idx >= 0 && len(data)-idx < 256 {
		rest := data[idx:]
		if !escapeComplete(rest) {
			a.carry = append(a.carry, rest...)
			data = data[:idx]
		}
	}
	// Carry a trailing partial UTF-8 rune.
	if n := len(data); n > 0 {
		start := n - 1
		for start > 0 && n-start < utf8.UTFMax && !utf8.RuneStart(data[start]) {
			start--
		}
		if !utf8.FullRune(data[start:]) {
			a.carry = append(append([]byte{}, data[start:]...), a.carry...)
			data = data[:start]
		}
	}
	return StripANSI(string(data))
}

func lastIndexByte(b []byte, c byte) int {
	for i := len(b) - 1; i >= 0; i-- {
		if b[i] == c {
			return i
		}
	}
	return -1
}

// escapeComplete reports whether seq (starting with ESC) contains a complete sequence.
func escapeComplete(seq []byte) bool {
	if len(seq) < 2 {
		return false
	}
	switch seq[1] {
	case '[':
		for _, c := range seq[2:] {
			if c >= 0x40 && c <= 0x7e {
				return true
			}
		}
		return false
	case ']':
		for i := 2; i < len(seq); i++ {
			if seq[i] == 0x07 {
				return true
			}
			if seq[i] == 0x1b && i+1 < len(seq) && seq[i+1] == '\\' {
				return true
			}
		}
		return false
	case 'P', 'X', '^', '_':
		for i := 2; i+1 < len(seq); i++ {
			if seq[i] == 0x1b && seq[i+1] == '\\' {
				return true
			}
		}
		return false
	default:
		for _, c := range seq[1:] {
			if c >= 0x30 && c <= 0x7e {
				return true
			}
		}
		return false
	}
}
