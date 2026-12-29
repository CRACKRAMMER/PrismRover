import type { RpcResult } from "@prism-rover/protocol";

// Persist with the *local* draft, never the handoff or automatically synced
// text. One opaque action identifies both halves of a workspace's first send.
export type Dispatch = {
  action: "queue" | "steer" | "interrupt" | "update_queue";
  threadId: string;
  expectedTurn?: number;
  item?: { id: string; revision?: number };
};
export type Submission = { id: string; receiver: string; dispatch?: Dispatch; receiptScope?: string };
export type Destination = {
  nodeId: string;
  worktreeId: string;
  threadId?: string;
};

export function submissionId(value?: Submission) {
  const route = value?.dispatch;
  if (
    route &&
    (!["queue", "steer", "interrupt", "update_queue"].includes(route.action) ||
      typeof route.threadId !== "string" ||
      !route.threadId ||
      (route.action === "update_queue" &&
        (!route.item?.id || !Number.isSafeInteger(route.item.revision))) ||
      (["steer", "interrupt"].includes(route.action) &&
        (!Number.isSafeInteger(route.expectedTurn) ||
          (route.expectedTurn ?? 0) < 1)))
  )
    return;
  return value &&
    typeof value.receiver === "string" &&
    typeof value.id === "string" &&
    /^[a-f0-9]{32}$/.test(value.id)
    ? value.id
    : undefined;
}

export function submissionFor(
  receiver: string,
  dispatch?: Dispatch,
  receiptScope?: string,
): Submission {
  return { id: crypto.randomUUID().replaceAll("-", ""), receiver, dispatch, receiptScope };
}

export function receiptParams(id: string, route?: Dispatch) {
  return route?.action === "interrupt"
    ? { commandId: "send_" + id, source: "interrupt" as const }
    : { commandId: "send_" + id };
}

export function dispatchReceipt(
  id: string,
  route: Dispatch,
  destination: Destination,
  lookup: RpcResult<"command.lookup">,
) {
  if (route.action === "interrupt")
    return promptReceipt(id, destination, lookup);
  if (lookup.found === false && !lookup.receipt) return undefined;
  const r = lookup.receipt;
  if (
    !lookup.found ||
    !r ||
    r.operation !== "desk.edit" ||
    r.commandId !== "send_" + id ||
    r.target?.threadId !== route.threadId ||
    r.status !== "completed" ||
    r.result?.ok !== true
  )
    throw Error(
      "无法核对队列回执，请检查会话。 / Unexpected queue receipt. Review the conversation.",
    );
  return route.threadId;
}

export function promptReceipt(
  id: string,
  destination: Destination,
  lookup: RpcResult<"command.lookup">,
) {
  if (lookup.found === false && !lookup.receipt) return undefined;
  const r = lookup.receipt;
  // An execution failure still consumed the user's turn. The original
  // acceptance is authoritative even if more turns have since completed.
  if (
    !lookup.found ||
    !r ||
    r.operation !== "thread.prompt" ||
    r.commandId !== "send_" + id ||
    r.target?.nodeId !== destination.nodeId ||
    r.target?.worktreeId !== destination.worktreeId ||
    typeof r.target?.threadId !== "string" ||
    !r.target.threadId ||
    (destination.threadId !== undefined &&
      r.target.threadId !== destination.threadId) ||
    r.result?.threadId !== r.target.threadId ||
    r.result?.accepted !== true ||
    r.result?.commandId !== r.commandId ||
    !Number.isSafeInteger(r.turn) ||
    !r.turn ||
    r.turn < 1 ||
    r.result?.turn !== r.turn
  ) {
    throw Error(
      "无法核对发送回执，请检查会话。 / Unexpected delivery receipt. Review the conversation.",
    );
  }
  return r.target.threadId;
}
