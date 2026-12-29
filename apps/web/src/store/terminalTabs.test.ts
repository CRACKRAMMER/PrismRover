import { expect, it } from "vitest";
import type { PtySession } from "@prism-rover/protocol";
import {
  forgetTerminal,
  terminalTabs,
  reconcileTerminals,
  rememberTerminalExit,
} from "./terminalTabs";
function p(id: string, exitCode?: number) {
  return {
    id,
    exitCode,
    status: exitCode == null ? "running" : "exited",
  } as PtySession;
}
it("selects a running neighbor and suppresses completed tabs on refresh", () => {
  const transport = {};
  const s = { activePtyId: "b", ptySessions: [p("a"), p("b"), p("c")] };
  const next = terminalTabs(s, [p("c"), p("a"), p("b", 0)], transport);
  expect(next.activePtyId).toBe("c");
  expect(next.ptySessions.map((p) => p.id)).toEqual(["c", "a"]);
  expect(
    terminalTabs(next, [p("a", 0), p("b", 0), p("c", 0)], transport),
  ).toEqual({ activePtyId: null, ptySessions: [] });
});
it("keeps failed shells until dismissed and never reopens a closed tab on refresh", () => {
  const transport = {};
  const s = { activePtyId: "a", ptySessions: [p("a"), p("b")] };
  const snapshot = [
    p("a", 1),
    p("b", 0),
    { ...p("mirror"), internalMirror: true },
  ];
  expect(terminalTabs(s, snapshot, transport).activePtyId).toBe("a");
  forgetTerminal(transport, "a");
  expect(terminalTabs(s, snapshot, transport).ptySessions).toHaveLength(0);
  expect(terminalTabs(s, snapshot, {}).ptySessions).toHaveLength(1);
});

it("keeps pinned logs but selects a running neighbor for an unpinned shell", () => {
  const s = { ptySessions: [p("a"), p("b")], activePtyId: "a" };
  expect(
    terminalTabs(s, [p("a", 0), p("b")], {}, (t) => t.id === "a").activePtyId,
  ).toBe("a");
  expect(terminalTabs(s, [p("a", 0), p("b")], {}).activePtyId).toBe("b");
});

it("cannot revive a clean or failed process with an older refresh or late create response", () => {
  const transport = {},
    state = { activeNodeId: "one", ptySessions: [p("a")], activePtyId: "a" };
  rememberTerminalExit(transport, "one", "a", { exitCode: 0 });
  const stale = [p("a"), p("b")];
  expect(terminalTabs(state, stale, transport).activePtyId).toBe("b");
  expect(
    terminalTabs({ ...state, activeNodeId: "two" }, stale, transport)
      .activePtyId,
  ).toBe("a");
  terminalTabs(state, [p("b", 1)], transport);
  expect(terminalTabs(state, stale, transport).ptySessions).toMatchObject([
    { id: "b", status: "exited", exitCode: 1 },
  ]);
});
it("concurrent terminal events survive an older list without resurrecting missed exits", () => {
  const before = [p("old"), p("live")],
    live = [before[1], p("new")];
  expect(
    reconcileTerminals(before, live, [p("live", 0)]).map((x) => [
      x.id,
      x.status,
    ]),
  ).toEqual([
    ["live", "exited"],
    ["new", "running"],
  ]);
});
