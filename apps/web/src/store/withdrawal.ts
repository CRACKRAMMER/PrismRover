import { connectedHost } from "./hostStatus.logic";
import { useWorkbenchStore } from "./useWorkbenchStore";
import { withdrawalResult } from "./withdrawal.logic";
import type { Destination } from "./submission.logic";

export async function withdrawDirect(
  requestId: string,
  dest: Required<Destination>,
  receiptScope: string | undefined,
) {
  const { transport } = useWorkbenchStore.getState();
  function valid() {
    const s = useWorkbenchStore.getState();
    return (
      s.activeNodeId === dest.nodeId &&
      s.access === "control" &&
      s.transport === transport &&
      connectedHost(s) &&
      s.receiptScope === receiptScope
    );
  }
  if (!receiptScope || !valid()) return;
  try {
    const result = await transport.call(
      "thread.withdrawPrompt",
      {
        requestId,
        threadId: dest.threadId,
        expectedNodeId: dest.nodeId,
        expectedWorktreeId: dest.worktreeId,
        expectedReceiptScope: receiptScope,
      },
      { nodeId: dest.nodeId },
    );
    if (valid()) return withdrawalResult(requestId, dest, result);
  } catch {
    // A missing receipt, including older hosts, is never proof of cancellation.
  }
}
