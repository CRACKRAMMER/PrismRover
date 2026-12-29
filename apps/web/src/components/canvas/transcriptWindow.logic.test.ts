import { describe, expect, it } from "vitest";
import {
  ALWAYS_KEEP_TAIL_TURNS,
  computeVisibleTurnWindow,
  groupEventsByTurn,
  VIRTUALIZE_TURN_THRESHOLD,
} from "./transcriptWindow.logic";

describe("transcriptWindow.logic", () => {
  it("groups events chronologically by turn number", () => {
    const groups = groupEventsByTurn([
      { id: "e1", turn: 1 },
      { id: "e2", turn: 1 },
      { id: "e3", turn: 2 },
      { id: "e4", turn: 3 },
    ]);
    expect(groups.map((g) => [g.turnKey, g.eventIds])).toEqual([
      ["turn-1", ["e1", "e2"]],
      ["turn-2", ["e3"]],
      ["turn-3", ["e4"]],
    ]);
  });

  it("disables virtualization when turn count is at or below threshold", () => {
    const keys = Array.from({ length: VIRTUALIZE_TURN_THRESHOLD }, (_, i) => `turn-${i + 1}`);
    const win = computeVisibleTurnWindow({
      turnKeys: keys,
      heights: {},
      defaultHeight: 200,
      scrollTop: 0,
      viewportHeight: 600,
      overscanPx: 400,
    });
    expect(win.virtualized).toBe(false);
    expect(win.visibleIndices).toHaveLength(VIRTUALIZE_TURN_THRESHOLD);
    expect(win.topSpacerPx).toBe(0);
    expect(win.bottomSpacerPx).toBe(0);
  });

  it("virtualizes 300 turns, preserves exact spacer height, keeps tail 8, and force-includes Cmd+F hits", () => {
    const keys = Array.from({ length: 300 }, (_, i) => `turn-${i + 1}`);
    const heights: Record<string, number> = { "turn-1": 300 };
    const defaultHeight = 200;
    const expectedTotal = 300 + 299 * defaultHeight;

    const win = computeVisibleTurnWindow({
      turnKeys: keys,
      heights,
      defaultHeight,
      scrollTop: 55_000,
      viewportHeight: 800,
      overscanPx: 400,
      alwaysKeepTail: ALWAYS_KEEP_TAIL_TURNS,
      forceIncludeKeys: new Set(["turn-1"]),
    });

    expect(win.virtualized).toBe(true);
    expect(win.totalHeightPx).toBe(expectedTotal);
    expect(win.visibleIndices[0]).toBe(0); // force-included turn-1 for Cmd+F
    for (let idx = 300 - ALWAYS_KEEP_TAIL_TURNS; idx < 300; idx += 1) {
      expect(win.visibleIndices).toContain(idx);
    }
    expect(win.visibleIndices.length).toBeLessThan(40);

    // Sum of all spacer segments + rendered turn heights MUST equal totalHeightPx exactly
    const summed = win.segments.reduce((acc, seg) => {
      if (seg.type === "spacer") return acc + seg.heightPx;
      return acc + (heights[seg.turnKey] ?? defaultHeight);
    }, 0);
    expect(summed).toBe(expectedTotal);
  });

  it("pins initial virtualized window directly to bottom without mounting turn 0", () => {
    const keys = Array.from({ length: 60 }, (_, i) => `turn-${i + 1}`);
    const win = computeVisibleTurnWindow({
      turnKeys: keys,
      heights: {},
      defaultHeight: 220,
      scrollTop: 0,
      viewportHeight: 700,
      overscanPx: 800,
      alwaysKeepTail: ALWAYS_KEEP_TAIL_TURNS,
      pinnedToBottom: true,
    });
    expect(win.virtualized).toBe(true);
    expect(win.visibleIndices).not.toContain(0);
    expect(win.visibleIndices).toContain(59);
    expect(win.topSpacerPx).toBeGreaterThan(0);
    expect(win.bottomSpacerPx).toBe(0);
  });
});
