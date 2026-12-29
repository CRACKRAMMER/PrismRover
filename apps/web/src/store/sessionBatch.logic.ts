import type { Desk, RpcResult, Thread } from "@prism-rover/protocol";
import { sessionVersion } from "./threadEvents.logic";

export type BatchAction = "archive" | "trash";
export type BatchTarget = {
  threadId: string;
  title: string;
  expectedVersion: number;
  action: BatchAction;
  commandId: string;
};
export type BatchResult = BatchTarget & {
  outcome: "accepted" | "blocked" | "unconfirmed" | "offline";
};

export function prepareBatch(
  action: BatchAction,
  ids: readonly string[],
  threads: readonly Thread[],
  desk: Desk | undefined,
  previous: readonly BatchResult[],
  mint: () => string,
): BatchTarget[] {
  const current = new Map(threads.map((t) => [t.id, t]));
  const unknown = new Map(
    previous
      .filter((r) => r.outcome === "unconfirmed" && r.action === action)
      .map((r) => [r.threadId, r]),
  );
  return [...new Set(ids)].map((threadId) => {
    const pending = unknown.get(threadId);
    if (pending) return pending;
    const thread = current.get(threadId);
    return {
      threadId,
      title: thread?.title ?? "",
      expectedVersion: thread
        ? (sessionVersion(thread, desk) ?? thread.stateVersion ?? 0)
        : -1,
      action,
      commandId: mint(),
    };
  });
}

export function batchReceipt(
  target: BatchTarget,
  response: RpcResult<"command.lookup">,
): "accepted" | "unconfirmed" | "absent" {
  const receipt = response.receipt;
  if (response.found === false && !receipt) return "absent";
  if (
    response.found &&
    receipt?.commandId === target.commandId &&
    receipt.operation === "desk.edit" &&
    receipt.target?.threadId === target.threadId &&
    receipt.result?.ok === true &&
    receipt.status === "completed"
  )
    return "accepted";
  return "unconfirmed";
}

export function batchTotals(results: readonly BatchResult[]) {
  const counts = { accepted: 0, blocked: 0, unconfirmed: 0, offline: 0 };
  for (const row of results) counts[row.outcome]++;
  return counts;
}

export function rejectedByHost(err: unknown) {
  // Internal errors and timeouts can arrive after a durable commit.
  return (
    !!err &&
    typeof err === "object" &&
    "code" in err &&
    typeof err.code === "number" &&
    [-32600, -32601, -32602, -32001, -32004, -32013].includes(err.code)
  );
}
