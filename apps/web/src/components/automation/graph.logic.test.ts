import { it, expect } from "vitest";
import {
  weekly,
  graphError,
  chartLayout,
  branch,
  withSource,
  describe,
} from "./graph.logic";

it("keeps the default report local without an explicit profile and never commits positions", () => {
  const local = weekly(true);
  expect(local.map((v) => v.kind)).toEqual([
    "local_artifact",
    "condition",
    "join",
  ]);
  expect(graphError(local, true)).toBeUndefined();
  const saved = JSON.stringify(local);
  const layout = chartLayout(local);
  expect(layout.positions.map((v) => v.id)).toEqual(local.map((s) => s.id));
  expect(layout.edges).toHaveLength(3);
  expect(JSON.stringify(local)).toBe(saved);
  expect(
    describe(
      { baseline: 0, current: 88, unit: "USD", comparable: false },
      false,
    ),
  ).toContain("No comparable baseline");
});
it("changing an input unlinks its predecessor and updating a branch cannot bypass consent", () => {
  const steps = weekly(false, { id: "p", model: "m" });
  expect(graphError(steps, false)).toBeUndefined();
  const release = steps[3].flow!;
  expect(withSource(release, "new").needs).toEqual(["down", "ok", "new"]);
  steps[3].flow = branch(release, "down", "false");
  expect(graphError(steps, false)).toContain("review");
  steps[2].flow = branch(steps[2].flow!, "down", "false");
  expect(graphError(steps, false)).toBeUndefined();
  steps[2].flow.needs.push("removed");
  expect(graphError(steps, false)).toContain("dependency");
});

it("checks values against the host types, bounds, retry scope and graph limits", () => {
  for (const amount of [88.5, 1e12 + 1, -1e12 - 1, Infinity, NaN]) {
    const steps = weekly(true);
    Object.assign(steps[0].flow!.action!, { current: amount });
    expect(graphError(steps, true)).toContain("整数");
  }
  for (const test of [
    { op: "isMissing", value: 10 },
    { field: "channel", op: "gt", value: "A" },
    { value: "88" },
    { value: Infinity },
    { field: "comparable", op: "eq", value: 1 },
  ]) {
    const steps = weekly(false);
    Object.assign(steps[1].flow!.action!, test);
    expect(graphError(steps, false)).toBeTruthy();
  }
  const steps = weekly(true);
  Object.assign(steps[1].flow!.action!, { op: "isMissing", value: null });
  expect(graphError(steps, false)).toBeUndefined();
  steps[0].flow!.maxAttempts = 2;
  expect(graphError(steps, false)).toContain("attempt");
  delete steps[0].flow!.maxAttempts;
  steps[0].flow!.timeoutSec = 0.5;
  expect(graphError(steps, false)).toBeTruthy();
  const deep = Array.from({ length: 25 }, (_, i) => ({
    id: "s" + i,
    kind: "shell_verify" as const,
    title: "Check",
    command: "git status",
    flow: { needs: i ? ["s" + (i - 1)] : [] },
  }));
  expect(graphError(deep, false)).toContain("24");
  expect(graphError(deep.slice(0, 24), false)).toBeUndefined();
  deep[20].flow.needs = deep.slice(0, 13).map((s) => s.id);
  expect(graphError(deep, false)).toContain("12");
});
