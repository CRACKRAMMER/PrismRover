import { describe, expect, it } from "vitest";
import type { AutomationTrigger, Schedule, WorkflowActivity } from "@prism-rover/protocol";
import { activityRows, emptyActivity } from "./activity.logic";

const schedule: Schedule = {
  id: "digest",
  threadId: "source",
  name: "Digest",
  text: "Summarize recent changes",
  enabled: true,
  catchUp: false,
  mode: "session",
  every: "daily",
  next: 4000,
  targetStatus: "bound",
};
const trigger: AutomationTrigger = {
  id: "file",
  createdAt: "",
  kind: "file_watch",
  spec: "f",
  name: "On save",
  provider: "api",
  prompt: "Review",
  enabled: true,
  targetStatus: "bound",
};

describe("the unified run history", () => {
  it("keeps attempts in the same second distinct and collapses only known receipts for the same run", () => {
    const { rows } = activityRows(
      emptyActivity,
      [],
      [
        {
          ...schedule,
          history: [
            { at: 11, result: "completed", runId: "a", threadId: "first" },
            { at: 10, result: "accepted", runId: "a" },
            { at: 10, result: "queued", threadId: "second" },
            { at: 10, result: "accepted", threadId: "third" },
          ],
        },
      ],
      false,
    );
    expect(rows.map((r) => r.thread)).toEqual(["first", "second", "third"]);
    expect(rows.map((r) => r.priority)).toEqual(["finished", "sent", "sent"]);
    expect(new Set(rows.map((r) => r.key)).size).toBe(3);
  });
  it("prioritizes pending decisions and current work over delivery receipts, independent of time", () => {
    function run(status: WorkflowActivity["status"]): WorkflowActivity {
      return {
        id: status,
        workflowName: "Workflow",
        workflowId: "flow",
        repoId: "repo",
        status,
        currentStep: 2,
        updatedAt: new Date(1000).toISOString(),
        definitionVersion: 2,
      };
    }
    const { rows } = activityRows(
      { ...emptyActivity, runs: [run("running"), run("failed"), run("waiting_signal")] },
      [{ ...trigger, lastStatus: "dispatched", lastRunAt: new Date(9000).toISOString() }],
      [],
      false,
    );
    expect(rows.map((r) => r.priority)).toEqual(["waiting", "failed", "active", "sent"]);
    expect(rows[0].detail).toContain("v2 · Step 3");
    expect(rows[3].state).toBe("Dispatched");
  });
  it("never echoes host diagnostic suffixes and never dates a skipped or blocked attempt with the previous delivery", () => {
    const { rows, next } = activityRows(
      emptyActivity,
      [
        {
          ...trigger,
          lastStatus: "requires_binding: /private/file",
          targetStatus: "requiresBinding",
          nextDue: 3,
        },
        {
          ...trigger,
          id: "b",
          lastStatus: "skipped_missed",
          lastRunAt: new Date(1000).toISOString(),
        },
        { ...trigger, id: "c", lastStatus: "dispatch_error: /private/details" },
        { ...trigger, id: "d", lastStatus: "unknown: /private" },
      ],
      [],
      true,
    );
    expect(rows.map((r) => [r.id, r.time, r.priority])).toEqual([
      ["file", 0, "waiting"],
      ["c", 0, "failed"],
      ["d", 0, "paused"],
      ["b", 0, "finished"],
    ]);
    expect(rows[1].state).toBe("分派失败");
    expect(JSON.stringify(rows)).not.toContain("/private");
    expect(next).toEqual([]);
  });
  it("sorts upcoming items separately, omitting paused, active, unbound and invalid dates", () => {
    const { next } = activityRows(
      emptyActivity,
      [{ ...trigger, kind: "cron", nextDue: 3 }],
      [
        schedule,
        { ...schedule, id: "paused", enabled: false },
        { ...schedule, id: "running", running: true },
        { ...schedule, id: "bad", next: Number.NaN },
        { ...schedule, id: "old", targetStatus: "requiresBinding" },
      ],
      false,
    );
    expect(next.map((r) => [r.id, r.time])).toEqual([
      ["file", 3000],
      ["digest", 4000000],
    ]);
  });
});
