import { it, expect } from "vitest";
import type { Thread, RpcResult } from "@prism-rover/protocol";
import {
  batchTotals,
  batchReceipt,
  rejectedByHost,
  prepareBatch,
} from "./sessionBatch.logic";

it("keeps the id and version for an unconfirmed item only, revalidates rejections, never conflates host responses", () => {
  const threads = [
    { id: "t", title: "First", stateVersion: 2 },
    { id: "b", title: "Other", stateVersion: 3 },
  ] as Thread[];
  const [row, b] = prepareBatch(
    "trash",
    ["t", "b", "t"],
    threads,
    undefined,
    [],
    () => "initial",
  );
  const previous = [
    { ...row, outcome: "unconfirmed" as const },
    { ...b, outcome: "blocked" as const },
  ];
  expect(batchTotals(previous)).toEqual({
    accepted: 0,
    blocked: 1,
    unconfirmed: 1,
    offline: 0,
  });
  const updated = threads.map((t) => ({ ...t, stateVersion: 10 }));
  const [pending, review] = prepareBatch(
    "trash",
    ["t", "b"],
    updated,
    undefined,
    previous,
    () => "new",
  );
  expect(pending).toMatchObject({ commandId: "initial", expectedVersion: 2 });
  expect(review).toMatchObject({ commandId: "new", expectedVersion: 10 });
  const receipt = {
    commandId: "initial",
    target: { threadId: "t" },
    operation: "desk.edit",
    status: "completed" as const,
    result: { ok: true },
    createdAt: "",
    updatedAt: "",
  };
  const check = (r: RpcResult<"command.lookup">["receipt"]) =>
    batchReceipt(pending, { found: true, receipt: r });
  expect(check(receipt)).toBe("accepted");
  expect(check({ ...receipt, target: { threadId: "other" } })).toBe(
    "unconfirmed",
  );
  expect(check({ ...receipt, status: "running" })).toBe("unconfirmed");
  expect(check({ ...receipt, operation: "thread.prompt" })).toBe("unconfirmed");
  expect(check({ ...receipt, commandId: "other" })).toBe("unconfirmed");
  expect(batchReceipt(pending, { found: false })).toBe("absent");
  expect(rejectedByHost({ code: -32602 })).toBe(true);
  expect(rejectedByHost({ code: -32603 })).toBe(false);
  expect(rejectedByHost(new Error("connection closed"))).toBe(false);
});
