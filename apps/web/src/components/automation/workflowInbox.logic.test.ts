import { describe, it, expect } from "vitest";
import type { DurableWorkflowRunView as View } from "@prism-rover/protocol";
import {
  workflowInbox,
  pendingRun,
  sameRequest,
  reviewScope,
  scopeRecipient,
} from "./workflowInbox.logic";
const target = {
  runId: "one",
  requestId: "r",
  workflowId: "weekly",
  repoId: "repo",
  workflowName: "Report",
  revision: 2,
};
const review = {
  kind: "model",
  stepId: "analyze",
  provider: "api",
  profileId: "sales",
  model: "sample",
  label: "Confirm",
  prompt: "Summarize",
  fields: { channel: "All", sales: 88 },
};
function waiting(patch: object = {}) {
  return {
    run: {
      id: "one",
      workflowId: "weekly",
      repoId: "repo",
      activeRequestId: "r",
      runRevision: 2,
      currentStep: 0,
      status: "waiting_signal",
      activeAttempt: 1,
    },
    steps: [
      {
        runId: "one",
        stepKind: "human_signal",
        status: "waiting_signal",
        stepId: "release",
        outputJson: JSON.stringify({
          requestId: "r",
          attempt: 1,
          review,
          ...patch,
        }),
      },
      { runId: "one", stepKind: "agent_prompt", stepId: "analyze" },
    ],
  } as View;
}
describe("workflow review pointers", () => {
  it("rejects incomplete or duplicated host listings", () => {
    expect(workflowInbox({ requests: [target], total: 1 }).requests).toEqual([
      target,
    ]);
    for (const rows of [
      [target, target],
      [{ ...target, runId: "" }],
      [{ ...target, revision: 1.1 }],
    ]) {
      expect(() =>
        workflowInbox({ requests: rows, total: rows.length }),
      ).toThrow();
    }
    expect(() => workflowInbox({ requests: [], total: 2 })).toThrow();
  });
  it("never reuses a run for a later question or another project", () => {
    expect(pendingRun(target, waiting())).toBe(true);
    for (const patch of [
      { runId: "two" },
      { requestId: "later" },
      { revision: 3 },
      { workflowId: "other" },
      { repoId: "else" },
    ]) {
      expect(sameRequest(target, { ...target, ...patch })).toBe(false);
      expect(pendingRun({ ...target, ...patch }, waiting())).toBe(false);
    }
    const done = waiting();
    done.run.status = "completed";
    expect(pendingRun(target, done)).toBe(false);
  });
  it("keeps only the authorized data fields and the original request for one model call", () => {
    expect(reviewScope(waiting())).toEqual(review);
    expect(reviewScope(waiting({ review: undefined }))).toBeUndefined();
    for (const patch of [
      { attempt: 2 },
      { requestId: "later" },
      { review: { ...review, fields: { ...review.fields, baseline: 100 } } },
      { review: { ...review, stepId: "other" } },
      { review: null },
    ]) {
      expect(reviewScope(waiting(patch))).toBe("invalid");
    }
  });
  it("checks the output action and requires the exact board revision and filename", () => {
    const action = {
      kind: "export",
      label: "Save",
      stepId: "analyze",
      filename: "out.html",
      path: "board.bihx",
      revision: "v1",
    };
    const v = waiting({ review: action });
    expect(reviewScope(v)).toBe("invalid");
    v.steps[1].stepKind = "plugin_tool";
    expect(reviewScope(v)).toEqual(action);
    v.steps[0].outputJson = v.steps[0].outputJson.replace('"v1"', '""');
    expect(reviewScope(v)).toBe("invalid");
  });
});

it("uses only the matching recipient and distinguishes duplicate profile names", () => {
  const model = reviewScope(
    waiting({ review: { ...review, profileUpdatedAt: "a" } }),
  );
  const profile = { id: "sales", name: "Primary", updatedAt: "a" };
  expect(scopeRecipient(model, [profile])).toEqual({
    name: "Primary",
    blocked: false,
  });
  expect(
    scopeRecipient(model, [profile, { ...profile, id: "other" }])?.name,
  ).toContain("sales");
  expect(scopeRecipient(model, [{ ...profile, updatedAt: "b" }])?.blocked).toBe(
    true,
  );
  expect(scopeRecipient(model, [])?.blocked).toBe(true);
  expect(scopeRecipient(reviewScope(waiting()), [profile])?.blocked).toBe(true);
});
