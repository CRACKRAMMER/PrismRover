import { useWorkbenchStore as store } from "./useWorkbenchStore";
import { connectedHost } from "./hostStatus.logic";
import type { RoverTransport } from "@/transport/types";
import {
  batchReceipt,
  rejectedByHost,
  type BatchTarget,
  type BatchResult,
} from "./sessionBatch.logic";

// Never use the current selection to route a pending write. A host change
// invalidates the rest of the batch, even when both hosts have matching IDs.
export async function submitBatch(
  route: RoverTransport,
  targets: readonly BatchTarget[],
  previous: readonly BatchResult[],
): Promise<BatchResult[]> {
  const live = () => store.getState().transport === route;
  const canSubmit = () =>
    live() &&
    !!connectedHost(store.getState()) &&
    store.getState().access === "control";
  const results: BatchResult[] = [];
  const unknown = new Set(
    previous.filter((r) => r.outcome === "unconfirmed").map((r) => r.commandId),
  );
  const lookup = async (row: BatchTarget) => {
    if (!canSubmit()) return "unconfirmed";
    try {
      return batchReceipt(
        row,
        await route.call("command.lookup", { commandId: row.commandId }),
      );
    } catch {
      return "unconfirmed";
    }
  };
  const send = async (row: BatchTarget): Promise<BatchResult["outcome"]> => {
    if (unknown.has(row.commandId)) {
      const outcome = await lookup(row);
      if (outcome !== "absent") return outcome;
    }
    if (!canSubmit())
      return connectedHost(store.getState()) ? "blocked" : "offline";
    const { threadId, commandId, action, expectedVersion } = row;
    if (
      expectedVersion < 0 ||
      !store.getState().threads.some((t) => t.id === threadId)
    )
      return "blocked";
    try {
      const reply = await route.call("desk.edit", {
        threadId,
        commandId,
        action,
        expectedVersion,
        confirm: action === "trash",
      });
      if (reply.ok === true) return "accepted";
    } catch (e) {
      if (rejectedByHost(e)) return "blocked";
    }
    return (await lookup(row)) === "accepted" ? "accepted" : "unconfirmed";
  };
  for (const row of targets) {
    if (!live()) break;
    const outcome = await send(row);
    results.push({ ...row, outcome });
  }
  if (live() && connectedHost(store.getState()))
    await store.getState().refreshDesk();
  return results;
}
