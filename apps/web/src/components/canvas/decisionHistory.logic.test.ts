import { describe, it, expect } from "vitest";
import { approvalSummary, questionSummary } from "./decisionHistory.logic";

describe("read-only decision receipts", () => {
  it("does not repeat pending cards, or infer an approval from a missing or contradictory decision", () => {
    const fields = { actionKind: "file_write" as const };
    expect(approvalSummary({ ...fields, status: "pending" }, true)).toBeNull();
    expect(approvalSummary({ ...fields, status: "resolved" }, true)?.kind).toBe(
      "handled",
    );
    expect(
      approvalSummary(
        { ...fields, status: "denied", decision: "allow_always" },
        true,
      )?.kind,
    ).toBe("denied");
    expect(
      approvalSummary(
        { ...fields, status: "approved", decision: "allow_always" },
        true,
      )?.kind,
    ).toBe("approvedAlways");
    const old = {
      ...fields,
      status: "approved" as const,
      decision: "allow_once" as const,
      command: "private",
      title: "sensitive",
      reason: "private",
    };
    expect(approvalSummary(old, true)).toEqual({
      category: "文件修改",
      kind: "approvedOnce",
    });
  });
  it("distinguishes user skips from cancellation and expiry", () => {
    const q = {
      status: "cancelled" as const,
      source: "api" as const,
      totalSteps: 2,
      answers: { a: ["private"] },
    };
    expect(questionSummary(q, false, true)).toEqual({
      category: "提问 × 2",
      result: "已取消",
    });
    expect(questionSummary(q, true, true)?.result).toBe("已跳过");
    expect(
      questionSummary({ ...q, status: "timed_out" }, true, false)?.result,
    ).toBe("Timed out");
    expect(
      questionSummary({ ...q, status: "pending" }, false, true),
    ).toBeNull();
  });
});
