import { connectedHost } from "@/store/hostStatus.logic";
import { withdrawalRecorded } from "./withdrawal.logic";
import { useEffect, useRef } from "react";
import {
  submissionId,
  promptReceipt,
  receiptParams,
  dispatchReceipt,
  type Dispatch,
  type Submission,
} from "./submission.logic";
import { useWorkbenchStore } from "./useWorkbenchStore";

// Reconnects may query the host, but never dispatch the draft automatically.
export function useSubmissionRecovery(
  worktreeId: string | undefined,
  threadId: string | undefined,
  paused: boolean,
  drafts: (Submission | undefined)[],
  confirmed: (id: string, thread: string) => void,
  withdrawn?: (id: string) => void,
) {
  const receiptScope = useWorkbenchStore((s) => s.receiptScope);
  const host = useWorkbenchStore((s) => s.activeNodeId);
  const transport = useWorkbenchStore((s) => s.transport);
  const online = useWorkbenchStore(
    (s) => !!connectedHost(s) && s.access === "control",
  );
  const ids = JSON.stringify(
    drafts
      .flatMap((draft) => {
        if (draft?.receiptScope && draft.receiptScope !== receiptScope)
          return [];
        const id = submissionId(draft);
        return id ? [{ id, dispatch: draft?.dispatch }] : [];
      })
      .slice(0, 21),
  );
  const onWithdrawn = useRef(withdrawn);
  const onConfirmed = useRef(confirmed);
  useEffect(() => {
    onConfirmed.current = confirmed;
    onWithdrawn.current = withdrawn;
  });
  useEffect(() => {
    if (paused || !online || !host || !worktreeId || ids === "[]") return;
    let active = true;
    // Bound recovery bursts when restoring a shelf after a long offline period.
    void (async () => {
      const items: { id: string; dispatch?: Dispatch }[] = JSON.parse(ids);
      for (const { id, dispatch } of items) {
        if (!active) return;
        try {
          const result = await transport.call(
            "command.lookup",
            receiptParams(id, dispatch),
          );
          const destination = { nodeId: host, worktreeId, threadId };
          if (
            !dispatch &&
            threadId &&
            withdrawalRecorded("send_" + id, destination, result)
          ) {
            const state = useWorkbenchStore.getState();
            if (
              active &&
              state.transport === transport &&
              state.activeNodeId === host &&
              state.receiptScope === receiptScope &&
              state.access === "control"
            )
              onWithdrawn.current?.(id);
            continue;
          }
          const match = dispatch
            ? dispatchReceipt(id, dispatch, destination, result)
            : promptReceipt(id, destination, result);
          const current = useWorkbenchStore.getState();
          if (
            active &&
            match &&
            current.transport === transport &&
            current.activeNodeId === host &&
            current.receiptScope === receiptScope &&
            current.access === "control"
          )
            onConfirmed.current(id, match);
        } catch {
          // No evidence of delivery. Retain the draft and its original command ID.
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [
    host,
    transport,
    worktreeId,
    threadId,
    online,
    paused,
    ids,
    receiptScope,
  ]);
}
