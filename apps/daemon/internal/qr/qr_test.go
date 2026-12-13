package qr

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func TestRenderTerminalEmptyError(t *testing.T) {
	for _, input := range []string{"", "   ", "\t\n"} {
		if _, err := RenderTerminal(input); err == nil {
			t.Fatalf("expected error for empty input %q", input)
		}
	}
}

func TestRenderTerminalPairingURL(t *testing.T) {
	url := "https://workstation.tail1234.ts.net?token=0123456789abcdef0123456789abcdef"
	rendered, err := RenderTerminal(url)
	if err != nil {
		t.Fatalf("RenderTerminal failed: %v", err)
	}

	lines := strings.Split(strings.TrimSuffix(rendered, "\n"), "\n")
	if len(lines) < 12 {
		t.Fatalf("expected compact multi-line QR code, got only %d lines", len(lines))
	}

	expectedWidth := utf8.RuneCountInString(lines[0])
	if expectedWidth < 25 {
		t.Fatalf("unexpected narrow QR width %d", expectedWidth)
	}

	seen := map[rune]bool{}
	for idx, line := range lines {
		width := utf8.RuneCountInString(line)
		if width != expectedWidth {
			t.Fatalf("line %d rune width=%d, want %d", idx, width, expectedWidth)
		}
		runes := []rune(line)
		for _, r := range runes {
			switch r {
			case '▀', '▄', '█', ' ':
				seen[r] = true
			default:
				t.Fatalf("line %d contains unexpected rune %q (%U)", idx, r, r)
			}
		}
		// Left and right quiet zone must be solid light modules ('█').
		if runes[0] != '█' || runes[1] != '█' || runes[len(runes)-1] != '█' || runes[len(runes)-2] != '█' {
			t.Fatalf("line %d missing quiet zone border: %q", idx, line)
		}
	}

	// Top and bottom lines must be solid quiet zone borders.
	fullBorder := strings.Repeat("█", expectedWidth)
	if lines[0] != fullBorder {
		t.Fatalf("top quiet zone border is not solid: %q", lines[0])
	}
	if lines[len(lines)-1] != fullBorder {
		t.Fatalf("bottom quiet zone border is not solid: %q", lines[len(lines)-1])
	}

	for _, r := range []rune{'▀', '▄', '█', ' '} {
		if !seen[r] {
			t.Fatalf("expected rendered QR code to use half-block rune %q", r)
		}
	}

	// Deterministic rendering for identical input.
	rendered2, err := RenderTerminal(url)
	if err != nil {
		t.Fatalf("second RenderTerminal failed: %v", err)
	}
	if rendered != rendered2 {
		t.Fatalf("RenderTerminal output is not deterministic")
	}
}
