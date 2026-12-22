import { describe, expect, it } from "vitest";
import {
  buildTerminalAttachment,
  clampTerminalDrawerHeight,
  stripAnsi,
  TERMINAL_DRAWER_MIN_HEIGHT,
} from "./terminalDrawer";

describe("terminalDrawer helpers", () => {
  it("clamps drawer height to safe min/max and viewport bounds", () => {
    expect(clampTerminalDrawerHeight(50, 900)).toBe(TERMINAL_DRAWER_MIN_HEIGHT);
    expect(clampTerminalDrawerHeight(900, 800)).toBe(Math.floor(800 * 0.68));
    expect(clampTerminalDrawerHeight(320, 900)).toBe(320);
  });

  it("strips ANSI escape sequences and builds clean terminal ContextAttachment", () => {
    const raw = "\x1b[32mPASS\x1b[0m tests/app.test.ts\r\n\x1b]0;zsh\x07Done\r\n";
    expect(stripAnsi(raw).trim()).toBe("PASS tests/app.test.ts\nDone");

    const att = buildTerminalAttachment(raw, "zsh · main", "pty_123");
    expect(att).not.toBeNull();
    expect(att?.type).toBe("terminal");
    expect(att?.sourceId).toBe("pty_123");
    expect(att?.label).toContain("zsh · main");
    expect(att?.snippet).toBe("PASS tests/app.test.ts\nDone");

    expect(buildTerminalAttachment("   \x1b[0m  ")).toBeNull();
  });
});
