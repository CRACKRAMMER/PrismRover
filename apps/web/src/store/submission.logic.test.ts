import { describe, expect, it } from "vitest";
import { submissionId, submissionFor, promptReceipt } from "./submission.logic";
import type { RpcResult } from "@prism-rover/protocol";

const dest = { nodeId: "a", worktreeId: "tree", threadId: "conversation" };
const id = submissionFor("receiver").id;
const commandId = "send_" + id;
const receipt: NonNullable<RpcResult<"command.lookup">["receipt"]> = {
  commandId,
  operation: "thread.prompt",
  turn: 7,
  status: "accepted",
  target: dest,
  createdAt: "",
  updatedAt: "",
  result: { threadId: dest.threadId, accepted: true, turn: 7, commandId },
};
describe("local draft delivery receipts", () => {
  it("accepts the original turn even if a provider later fails", () => {
    expect(submissionId({ id, receiver: "receiver" })).toBe(id);
    expect(
      submissionId({ id: id + "0", receiver: "receiver" }),
    ).toBeUndefined();
    expect(submissionId({ id: "", receiver: "" })).toBeUndefined();
    expect(submissionFor("receiver").id).not.toEqual(id);
    expect(promptReceipt(id, dest, { found: false })).toBeUndefined();
    for (const status of [
      "accepted",
      "running",
      "completed",
      "failed",
      "uncertain",
    ] as const) {
      expect(
        promptReceipt(id, dest, {
          found: true,
          receipt: { ...receipt, status },
        }),
      ).toEqual(dest.threadId);
    }
  });
  it("a different host, worktree, conversation, call, redacted or invalid result cannot clear a draft", () => {
    for (const patch of [
      { target: { ...dest, nodeId: "b" } },
      { target: { ...dest, worktreeId: "b" } },
      { target: { ...dest, threadId: "b" } },
      { result: {} },
      { operation: "thread.create" },
      { commandId: commandId + "2" },
      { turn: 9 },
      { result: { ...receipt.result, accepted: false } },
      { result: { ...receipt.result, threadId: "b" } },
    ])
      expect(() =>
        promptReceipt(id, dest, {
          found: true,
          receipt: { ...receipt, ...patch },
        }),
      ).toThrow(/receipt/);
    expect(() => promptReceipt(id, dest, { found: true })).toThrow(/receipt/);
  });
});

import {
  dispatchReceipt,
  receiptParams,
  type Dispatch,
} from "./submission.logic";
it("a follow-up receipt must match the original action, queue and subject namespace", () => {
  const route: Dispatch = {
    action: "update_queue",
    threadId: dest.threadId,
    item: { id: "a", revision: 1 },
  };
  expect(
    submissionId({
      ...submissionFor("receiver"),
      dispatch: { ...route, item: undefined },
    }),
  ).toBeUndefined();
  const queued = {
    ...receipt,
    operation: "desk.edit",
    status: "completed" as const,
    target: { threadId: dest.threadId },
    result: { ok: true },
  };
  expect(
    dispatchReceipt(id, route, dest, { found: true, receipt: queued }),
  ).toBe(dest.threadId);
  expect(() =>
    dispatchReceipt(id, route, dest, { found: true, receipt }),
  ).toThrow();
  expect(() =>
    dispatchReceipt(id, { ...route, threadId: "new" }, dest, {
      found: true,
      receipt: queued,
    }),
  ).toThrow();
  const stop: Dispatch = {
    action: "interrupt",
    threadId: dest.threadId,
    expectedTurn: 1,
  };
  expect(receiptParams(id, stop)).toEqual({ commandId, source: "interrupt" });
  expect(receiptParams(id, route)).toEqual({ commandId });
  expect(dispatchReceipt(id, stop, dest, { found: true, receipt })).toBe(
    dest.threadId,
  );
});
