import type { RpcResult } from "@prism-rover/protocol";
import type { Destination } from "./submission.logic";

export type Withdrawal =
  | { status: "withdrawn" }
  | { status: "accepted"; turn: number };

function matches(
  dest: Destination,
  value: Record<string, unknown> | undefined,
) {
  return (
    !!dest.threadId &&
    value?.nodeId === dest.nodeId &&
    value?.threadId === dest.threadId &&
    value?.worktreeId === dest.worktreeId
  );
}

export function withdrawalRecorded(
  requestId: string,
  dest: Destination,
  result: RpcResult<"command.lookup">,
) {
  const rec = result.receipt;
  return (
    result.found === true &&
    !!rec &&
    rec.operation === "thread.withdrawPrompt" &&
    rec.commandId === requestId &&
    rec.status === "completed" &&
    matches(dest, rec.target) &&
    matches(dest, rec.result) &&
    rec.result.commandId === requestId &&
    rec.result.status === "withdrawn"
  );
}

// Treat a malformed reply or a response for another target as unconfirmed.
export function withdrawalResult(
  requestId: string,
  dest: Destination,
  result: RpcResult<"thread.withdrawPrompt">,
): Withdrawal | undefined {
  if (!result || !matches(dest, result) || result.commandId !== requestId)
    return;
  if (result.status === "withdrawn") return { status: "withdrawn" };
  if (
    result.status === "accepted" &&
    Number.isSafeInteger(result.turn) &&
    result.turn > 0
  )
    return { status: "accepted", turn: result.turn };
}
