import { describe, expect, it } from "vitest";
import {
  buildBrowserKeyCombo,
  computeBrowserDpr,
  computeBrowserViewport,
  mapMouseButton,
  normalizeBrowserCursor,
  shouldResizeBrowserViewport,
} from "./browserViewport.logic";

describe("browserViewport.logic", () => {
  it("measures actual split-pane dimensions and clamps safely", () => {
    expect(computeBrowserViewport({ width: 642.4, height: 836.6 })).toEqual({
      width: 642,
      height: 837,
    });
    expect(computeBrowserViewport({ width: 200, height: 220 })).toEqual({
      width: 360,
      height: 320,
    });
    expect(computeBrowserViewport({ width: 3200, height: 2400 })).toEqual({
      width: 1920,
      height: 1400,
    });
    expect(computeBrowserViewport(null)).toEqual({ width: 960, height: 720 });
    expect(computeBrowserViewport({ width: 0, height: 0 })).toEqual({
      width: 960,
      height: 720,
    });
  });

  it("clamps devicePixelRatio safely for HiDPI rendering", () => {
    expect(computeBrowserDpr(undefined)).toBe(1);
    expect(computeBrowserDpr(0.75)).toBe(1);
    expect(computeBrowserDpr(1.5)).toBe(1.5);
    expect(computeBrowserDpr(2)).toBe(2);
    expect(computeBrowserDpr(3)).toBe(2);
  });

  it("debounces trivial resize deltas while triggering real layout or DPR changes", () => {
    const prev = { width: 640, height: 800 };
    expect(shouldResizeBrowserViewport(null, prev)).toBe(true);
    expect(shouldResizeBrowserViewport(prev, { width: 650, height: 810 })).toBe(false);
    expect(shouldResizeBrowserViewport(prev, { width: 668, height: 800 })).toBe(true);
    expect(shouldResizeBrowserViewport(prev, { width: 640, height: 760 })).toBe(true);
    expect(shouldResizeBrowserViewport(prev, prev, 24, 1, 2)).toBe(true);
    expect(shouldResizeBrowserViewport(prev, prev, 24, 1.5, 1.5)).toBe(false);
  });

  it("forwards special and modifier keys while routing plain text, IME, and paste cleanly", () => {
    expect(buildBrowserKeyCombo({ key: "Enter" })).toBe("Enter");
    expect(buildBrowserKeyCombo({ key: "Backspace" })).toBe("Backspace");
    expect(buildBrowserKeyCombo({ key: "Tab", shiftKey: true })).toBe("Shift+Tab");
    expect(buildBrowserKeyCombo({ key: "a", ctrlKey: true })).toBe("Ctrl+a");
    expect(buildBrowserKeyCombo({ key: "z", ctrlKey: true, shiftKey: true })).toBe("Ctrl+Shift+z");
    expect(buildBrowserKeyCombo({ key: "ArrowDown" })).toBe("ArrowDown");

    // Plain printable chars, space, IME composition, Ctrl+V paste, and workbench shortcuts return null
    expect(buildBrowserKeyCombo({ key: "s" })).toBeNull();
    expect(buildBrowserKeyCombo({ key: " " })).toBeNull();
    expect(buildBrowserKeyCombo({ key: "+" })).toBeNull();
    expect(buildBrowserKeyCombo({ key: "Process" })).toBeNull();
    expect(buildBrowserKeyCombo({ key: "Enter", isComposing: true })).toBeNull();
    expect(buildBrowserKeyCombo({ key: "v", ctrlKey: true })).toBeNull();
    expect(buildBrowserKeyCombo({ key: "k", ctrlKey: true })).toBeNull();
  });

  it("maps pointer buttons cleanly", () => {
    expect(mapMouseButton(0)).toBe("left");
    expect(mapMouseButton(1)).toBe("middle");
    expect(mapMouseButton(2)).toBe("right");
  });

  it("normalizes both fractional and pixel virtual cursor coordinates", () => {
    expect(normalizeBrowserCursor({ x: 0.25, y: 0.5 }, { width: 800, height: 600 })).toEqual({
      leftPct: 25,
      topPct: 50,
    });
    expect(normalizeBrowserCursor({ x: 400, y: 300 }, { width: 800, height: 600 })).toEqual({
      leftPct: 50,
      topPct: 50,
    });
    expect(normalizeBrowserCursor({ x: 9999, y: -10 }, { width: 800, height: 600 })).toEqual({
      leftPct: 100,
      topPct: 0,
    });
    expect(normalizeBrowserCursor(undefined, { width: 800, height: 600 })).toBeNull();
  });
});
