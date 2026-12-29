import { describe, expect, it } from "vitest";
import type { ThreadEvent } from "@prism-rover/protocol";
import {
  buildMinimapTicks,
  cycleMatchIndex,
  findTimelineMatches,
} from "./timelineNavigation";

function ev(partial: Partial<ThreadEvent> & { id: string; kind: ThreadEvent["kind"]; turn: number }): ThreadEvent {
  return {
    eventId: 1,
    threadId: "th_1",
    timestamp: "2026-12-22T00:00:00Z",
    payload: {},
    ...partial,
  } as ThreadEvent;
}

describe("timelineNavigation (Minimap & Thread Find)", () => {
  it("routes an output hit to its visible tool, skipping hidden successes and orphan output", () => {
    const rows = ["Read", "rover_inventory"].flatMap((toolName, i) => {
      const tool = {callId: "c" + i, toolName, source: "native" as const};
      return [
        ev({id:"call"+i,turn:1,kind:"tool_call",payload:{...tool,summary:toolName}}),
        ev({id:"result"+i,turn:1,kind:"tool_result",payload:{...tool,ok:true,output:"a rare phrase"}}),
      ];
    });
    expect(findTimelineMatches(rows,"rare phrase").map(m=>m.eventId)).toEqual(["call0"]);
    expect(findTimelineMatches(rows,"rover_inventory")).toEqual([]);
    expect(findTimelineMatches(rows.slice(1),"rare phrase")).toEqual([]);
  });

  const sample: ThreadEvent[] = [
    ev({ id: "e1", turn: 1, kind: "user_message", payload: { text: "Fix ConPTY ring buffer drop count" } }),
    ev({ id: "e2", turn: 1, kind: "tool_call", payload: { callId: "c1", toolName: "read", source: "native", summary: "crates/rover-pty/src/ring_buffer.rs" } }),
    ev({ id: "e3", turn: 1, kind: "tool_call", payload: { callId: "c2", toolName: "exec", source: "native", summary: "cargo test -p rover-pty", command: "cargo test -p rover-pty" } }),
    ev({ id: "e4", turn: 1, kind: "assistant_message", payload: { text: "Updated ring buffer wrap logic and verified tests." } }),
    ev({ id: "e5", turn: 2, kind: "error", payload: { message: "Rate limit 429 encountered" } }),
  ];

  it("projects milestone ticks and deduplicates multiple tool calls per turn", () => {
    const ticks = buildMinimapTicks(sample);
    expect(ticks.map((t) => [t.eventId, t.kind])).toEqual([
      ["e1", "user"],
      ["e2", "tool"],
      ["e4", "assistant"],
      ["e5", "error"],
    ]);
  });

  it("finds case-insensitive matches across user, assistant, tool, and error events", () => {
    const m1 = findTimelineMatches(sample, "ring buffer");
    expect(m1.map((m) => m.eventId)).toEqual(["e1", "e4"]);

    const m2 = findTimelineMatches(sample, "rover-pty");
    expect(m2.map((m) => m.eventId)).toEqual(["e2", "e3"]);

    const m3 = findTimelineMatches(sample, "429");
    expect(m3.map((m) => m.eventId)).toEqual(["e5"]);

    expect(findTimelineMatches(sample, "   ")).toEqual([]);
  });

  it("cycles match indices wrapping cleanly in both directions", () => {
    expect(cycleMatchIndex(0, 3, 1)).toBe(1);
    expect(cycleMatchIndex(2, 3, 1)).toBe(0);
    expect(cycleMatchIndex(0, 3, -1)).toBe(2);
    expect(cycleMatchIndex(-1, 3, 1)).toBe(0);
    expect(cycleMatchIndex(0, 0, 1)).toBe(-1);
  });
});
