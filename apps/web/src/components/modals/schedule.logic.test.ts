import { expect, it } from "vitest";
import type { Schedule } from "@prism-rover/protocol";
import { manualAction, runLabel, scheduleStatus } from "./schedule.logic";
const job: Schedule = {
  id: "j",
  name: "Notes",
  threadId: "th",
  text: "Read",
  mode: "session",
  every: "once",
  next: 100,
  enabled: false,
  targetStatus: "bound",
  catchUp: false,
  history: [{ at: 9200, result: "skipped_missed", nominalAt: 100 }],
};
it("recognizes one-off missed and late runs by nominal time and allows a single catch-up", () => {
  expect(scheduleStatus(job, true)).toContain("跳过");
  expect(manualAction(job, 9300)).toBe("missed");
  const caught = {
    ...job,
    history: [{ at: 9300, nominalAt: 100, manual: true, result: "accepted" }],
  };
  expect(scheduleStatus(caught, false)).toBe("Accepted");
  expect(manualAction(caught, 9400)).toBeUndefined();
  expect(
    manualAction({ ...job, targetStatus: "requiresBinding" }, 9400),
  ).toBeUndefined();
  expect(manualAction({ ...job, running: true }, 9400)).toBeUndefined();
});
it("never shows a queued request as completed or prints legacy host errors", () => {
  expect(runLabel("queued", true)).toBe("已排队");
  expect(runLabel("requires_binding: private path", false)).toBe(
    "Review target",
  );
  expect(runLabel("dispatch_error: private path", true)).not.toContain(
    "private",
  );
  expect(manualAction({ ...job, next: 9999, enabled: true }, 9400)).toBe("run");
  expect(
    scheduleStatus({ ...job, history: [{ at: 300, result: "" }] }, false),
  ).toBe("Paused");
});
