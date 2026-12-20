import { expect, it } from "vitest";
import type { PtySession } from "@prism-rover/protocol";
import { forgetTerminal, terminalTabs } from "./terminalTabs";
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
