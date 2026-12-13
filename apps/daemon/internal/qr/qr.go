package qr

import (
	"errors"
	"fmt"
	"strings"

	qrcode "github.com/skip2/go-qrcode"
)

const quietZoneModules = 2

// RenderTerminal encodes content into a compact UTF-8 half-block QR code suitable
// for rendering directly inside a terminal window. Each character cell encodes two
// vertical QR modules using '▀', '▄', '█', and ' ', framed by a clean quiet zone.
func RenderTerminal(content string) (string, error) {
	if strings.TrimSpace(content) == "" {
		return "", errors.New("qr: content must not be empty")
	}

	code, err := qrcode.New(content, qrcode.Medium)
	if err != nil {
		return "", fmt.Errorf("qr: encode content: %w", err)
	}
	code.DisableBorder = true

	bitmap := code.Bitmap()
	if len(bitmap) == 0 || len(bitmap[0]) == 0 {
		return "", errors.New("qr: generated empty bitmap")
	}

	rawHeight := len(bitmap)
	rawWidth := len(bitmap[0])
	totalHeight := rawHeight + quietZoneModules*2
	totalWidth := rawWidth + quietZoneModules*2

	isDark := func(x, y int) bool {
		rx := x - quietZoneModules
		ry := y - quietZoneModules
		if rx < 0 || ry < 0 || ry >= rawHeight || rx >= len(bitmap[ry]) {
			return false
		}
		return bitmap[ry][rx]
	}

	var sb strings.Builder
	sb.Grow(((totalHeight + 1) / 2) * (totalWidth*3 + 1))

	for y := 0; y < totalHeight; y += 2 {
		for x := 0; x < totalWidth; x++ {
			topDark := isDark(x, y)
			botDark := false
			if y+1 < totalHeight {
				botDark = isDark(x, y+1)
			}

			switch {
			case !topDark && !botDark:
				sb.WriteRune('█')
			case topDark && botDark:
				sb.WriteRune(' ')
			case !topDark && botDark:
				sb.WriteRune('▀')
			default:
				sb.WriteRune('▄')
			}
		}
		sb.WriteByte('\n')
	}

	return sb.String(), nil
}
