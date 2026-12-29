import { describe, expect, it } from "vitest";
import type { ThreadEvent, ToolSource } from "@prism-rover/protocol";
import { activityRuns, runIsOpen } from "./activityRuns.logic";
import { findTimelineMatches } from "./timelineNavigation";
import { groupEventsByTurn } from "./transcriptWindow.logic";

function ev(
  id: string,
  kind: ThreadEvent["kind"],
  payload: object,
  turn = 1,
  threadId = "thread",
) {
  return {
    id,
    kind,
    payload,
    turn,
    threadId,
    timestamp: "2026-01-01T00:00:00Z",
  } as ThreadEvent;
}
const call = (
  id: string,
  turn = 1,
  source: ToolSource = "native",
  callId = "shared",
) =>
  ev(
    id,
    "tool_call",
    { toolName: "read", callId, source, summary: "Read" },
    turn,
  );
const result = (
  id: string,
  turn = 1,
  source: ToolSource = "native",
  callId = "shared",
) =>
  ev(
    "r-" + id,
    "tool_result",
    {
      toolName: "read",
      callId,
      source,
      output: "reply-" + id,
      ok: id !== "error",
    },
    turn,
  );

describe("Chronological activity", () => {
  it("pairs adjacent entries only for the same tool scope, and reuses the visible index when searching", () => {
    const output = result("first");
    const wrongTool = ev("write", "tool_result", {
      source: "native",
      toolName: "write",
      callId: "shared",
      output: "private",
    });
    const events = [
      call("one"),
      output,
      call("two"),
      output,
      result("second"),
      call("three"),
      wrongTool,
      result("third"),
      call("four"),
      result("late", 2),
      result("fourth"),
      call("five"),
      result("external", 1, "mcp"),
      result("fifth"),
      call("six"),
      { ...result("external2"), threadId: "other" },
      result("sixth"),
      call("seven"),
      result("unrelated", 1, "native", "unique"),
      result("seventh"),
    ];
    const { results } = activityRuns(events);
    expect([...results.values()].map((r) => r.id)).toEqual([
      "r-first",
      "r-second",
      "r-third",
      "r-fourth",
      "r-fifth",
      "r-sixth",
      "r-seventh",
    ]);
    expect(findTimelineMatches(events, "private", results)).toEqual([]);
    expect(findTimelineMatches(events, "reply-", results)).toEqual(
      findTimelineMatches(events, "reply-"),
    );
    expect(findTimelineMatches(events, "reply-", results)).toHaveLength(7);
  });

  it("fills results without moving commands across commentary, approvals or plan updates", () => {
    const events = [
      call("file"),
      result("ok"),
      call("next"),
      ev("explain", "reasoning", {
        phase: "agentMessage",
        content: "next step",
      }),
      call("verify", 1, "native", "v"),
      ev("approval", "permission_requested", {}),
      call("run", 1, "native", "run"),
      ev("plan", "reasoning", { phase: "plan" }),
      call("final", 1, "native", "f"),
      result("error"),
    ];
    const { runs, targets } = activityRuns(events);
    expect([...runs.values()].map((r) => r.steps.map((s) => s.id))).toEqual([
      ["file", "next"],
      ["verify"],
      ["run"],
      ["final"],
    ]);
    expect(targets.get("r-error")).toEqual({ runId: "file", id: "next" });
    expect(findTimelineMatches(events, "next step")[0]?.eventId).toBe(
      "explain",
    );
    const first = runs.get("file")!;
    expect(runIsOpen(first, false, new Set())).toBe(true);
    expect(runIsOpen(first, true, new Set(["fold:file"]))).toBe(false);
    const last = runs.get("final")!;
    expect(runIsOpen(last, false, new Set())).toBe(false);
    expect(runIsOpen(last, true, new Set())).toBe(true);
    expect(runIsOpen(last, false, new Set(),false)).toBe(true);
    expect(runIsOpen(last, false, new Set(["fold:"+last.id]),false)).toBe(false);
    expect(runIsOpen(last, false, new Set(["run:final"]))).toBe(true);
  });
  it("keeps a late result scoped to the originating turn, thread and source", () => {
    const a = call("a"),
      b = call("b", 2),
      c = call("c", 2, "mcp"),
      r = result("error");
    const events = [
      a,
      b,
      c,
      { ...result("unrelated"), threadId: "other" },
      result("mcp", 2, "mcp"),
      r,
      r,
      result("native", 2),
    ];
    const { results } = activityRuns(events);
    expect(results.get("a")).toBe(r);
    expect(results.get("b")?.payload.output).toBe("reply-native");
    expect(results.get("c")?.payload.output).toBe("reply-mcp");
    expect(
      findTimelineMatches(events, "reply-error").map((t) => t.eventId),
    ).toEqual(["a"]);
    expect(
      findTimelineMatches(events, "reply-native").map((t) => t.eventId),
    ).toEqual(["b"]);
    expect(findTimelineMatches(events, "unrelated")).toEqual([]);
  });
  it("ignores duplicate deliveries, distinguishes sequential reuse, never guesses concurrent collisions", () => {
    const a = call("a"),
      r = result("aa");
    const index = activityRuns([
      a,
      a,
      r,
      r,
      call("b"),
      result("bb"),
      call("c"),
      call("d"),
      result("dd"),
      result("cc"),
      call("e"),
      result("ee"),
    ]);
    expect([...index.uncertain]).toEqual(["c", "d"]);
    expect([...index.results.keys()]).toEqual(["a", "b", "e"]);
    expect(index.runs.get("a")?.steps.map((e) => e.id)).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
    ]);
  });
  it("recognizes the exact historical MCP envelope and breaks at media", () => {
    const legacy = { toolName: "browser_read", callId: "x" };
    const events = [
      ev("a", "tool_call", { ...legacy, source: "native", arguments: {} }),
      ev("r", "tool_result", {
        ...legacy,
        source: "mcp",
        ok: true,
        output: "Page",
      }),
      call("image"),
      ev("im", "tool_result", {
        toolName: "read",
        callId: "shared",
        source: "native",
        media: [{}],
      }),
      call("later"),
    ];
    expect([...activityRuns(events).runs.keys()]).toEqual([
      "a",
      "image",
      "later",
    ]);
    expect(activityRuns(events).results.get("a")?.id).toBe("r");
  });
  it("preserves out-of-order contiguous turn blocks with stable virtualized keys", () => {
    const a = call("a"),
      b = call("b", 2),
      c = call("late");
    const order = groupEventsByTurn([a, b, c]);
    expect(order.map((x) => x.eventIds)).toEqual([["a"], ["b"], ["late"]]);
    expect(new Set(order.map((x) => x.turnKey)).size).toBe(3);
    expect(groupEventsByTurn([a, b, c, result("late")])[2]?.turnKey).toBe(
      order[2]?.turnKey,
    );
  });
});

it("doesn't dereference a missing previous event on legacy turn-less histories", () => {
  const first = {
    id: "old",
    kind: "user_message",
    payload: { text: "First" },
  } as ThreadEvent;
  const a = call("one");
  const second = { ...call("two"), threadId: "other" };
  const { runs } = activityRuns([first, a, second]);
  expect(Array.from(runs.values()).map((r) => [r.id, r.firstInTurn])).toEqual([
    ["one", true],
    ["two", true],
  ]);
});
