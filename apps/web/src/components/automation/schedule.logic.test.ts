import { it, expect } from "vitest";
import { formFor, settings, canSchedule } from "./schedule.logic";
import { weekly } from "./graph.logic";
it("round trips a civil weekly rule and never rearms remembered grants", () => {
  const f = {
    ...formFor("Asia/Shanghai"),
    days: [6, 1],
    releases: ["analysis"],
  };
  const out = settings(f)!;
  expect(out.source).toEqual({
    kind: "cron",
    expression: "0 9 * * 1,6",
    zone: "Asia/Shanghai",
  });
  expect(f.days).toEqual([6, 1]);
  expect(formFor("UTC", out)).toMatchObject({
    zone: "Asia/Shanghai",
    days: [1, 6],
    releases: [],
  });
  expect(settings({ ...f, days: [] })).toBeUndefined();
  expect(
    settings({ ...f, frequency: "once", at: "2026-12-20T00:00" })?.releases,
  ).toEqual([]);
  expect(settings({ ...f, frequency: "head", missed: "latest" })?.missed).toBe(
    "skip",
  );
  expect(settings({ ...f, maxModelCallsPerHour: 0 })).toBeUndefined();
  expect(canSchedule(weekly(false))).toBe(true);
  expect(
    canSchedule([
      { kind: "agent_prompt", id: "x", title: "X", flow: { needs: [] } },
    ]),
  ).toBe(false);
});
