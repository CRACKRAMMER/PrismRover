import { describe, expect, it } from "vitest";
import type { PermissionRequest, RpcResult } from "@prism-rover/protocol";
import { decisionEventFromLookup } from "./decisionRecovery.logic";

const original: PermissionRequest = {
  id: "a1",
  threadId: "child",
  worktreeId: "a",
  nodeId: "host",
  actionKind: "shell",
  source: "native",
  title: "Do something",
  status: "pending",
  createdAt: "2026-12-01T00:00:00Z",
  command: "private script",
};
const submission = {
  decisionId: "choice_1",
  expected: {
    threadId: "child",
    worktreeId: "a",
    turn: 3,
    createdAt: original.createdAt,
    receiptScope: "caller",
  },
};
function record() {
  const now = "2026-12-01T00:00:01Z";
  const receipt = {
    commandId: submission.decisionId,
    operation: "permission.resolve",
    status: "completed" as const,
    target: { ...submission.expected },
    effectId: "a1",
    turn: 3,
    result: {
      permission: {
        ...original,
        status: "approved",
        decision: "allow_once",
        resolvedAt: now,
      },
      handledBy: "device",
      committedEvent: {
        id: "decision_permission_resolved_a1",
        eventId: 51,
        timestamp: now,
      },
    },
    createdAt: now,
    updatedAt: now,
  };
  return receipt;
}
function recover(receipt: ReturnType<typeof record>, found = true) {
  const lookup: RpcResult<"command.lookup"> = { found, receipt };
  return decisionEventFromLookup(lookup, submission, "permission", original);
}

describe("Decision acknowledgements", () => {
  it("recovers the exact event in the originating delegate without copying arguments", () => {
    const r = record();
    const event = recover(r);
    expect(event).toMatchObject({
      ...r.result.committedEvent,
      threadId: "child",
      turn: 3,
      payload: {
        handledBy: "device",
        permission: { status: "approved", redacted: true },
      },
    });
    expect(JSON.stringify(event)).not.toContain("private script");
    expect(recover(r, false)).toBeUndefined();
  });
  it("fails closed on a mismatched caller operation, effect, target or status", () => {
    const mutate: ((r: ReturnType<typeof record>) => void)[] = [
      (r) => {
        r.operation = "question.answer";
      },
      (r) => {
        r.commandId = "unknown";
      },
      (r) => {
        r.turn++;
      },
      (r) => {
        r.target.threadId = "parent";
      },
      (r) => {
        r.target.worktreeId = "b";
      },
      (r) => {
        r.target.createdAt = "old";
      },
      (r) => {
        r.effectId = "a2";
      },
      (r) => {
        r.result.permission.status = "pending";
      },
      (r) => {
        r.result.permission.decision = "allow_always";
      },
      (r) => {
        r.result.permission.threadId = "another";
      },
      (r) => {
        r.result.committedEvent.eventId = 0;
      },
      (r) => {
        r.result.committedEvent.id = "foreign";
      },
      (r) => {
        r.result.committedEvent.timestamp = "bad";
      },
      (r) => {
        r.result.handledBy = "other";
      },
    ];
    for (const change of mutate) {
      const r = record();
      change(r);
      expect(recover(r)).toBeUndefined();
    }
  });
});
