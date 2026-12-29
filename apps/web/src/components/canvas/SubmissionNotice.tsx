import { useEffect, useRef, useState } from "react";
import type { Thread } from "@prism-rover/protocol";
import { Action } from "@/components/ui/Controls";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { connectedHost } from "@/store/hostStatus.logic";
import { withdrawDirect } from "@/store/withdrawal";
import type { Submission } from "@/store/submission.logic";

// Mounted only for a direct send. A queued/steered item has its own host
// version and withdrawal operation. Do not treat it like an ordinary turn.
export function SubmissionNotice({
  thread,
  submission,
  sending,
  withdrawn,
}: {
  thread: Thread;
  submission: Submission;
  sending: boolean;
  withdrawn: (id: string) => void;
}) {
  const host = useWorkbenchStore((s) => s.activeNodeId);
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const live = useWorkbenchStore(
    (s) =>
      !!connectedHost(s) &&
      s.access === "control" &&
      !!s.receiptScope &&
      s.receiptScope === submission.receiptScope,
  );
  const [show, setShow] = useState(!sending);
  const [status, setStatus] = useState<
    "sending" | "checking" | "uncertain" | number
  >(sending ? "sending" : "uncertain");
  const checking = useRef(false);
  // Keep routine sub-second acknowledgements from shifting the transcript.
  useEffect(() => {
    if (!sending) {
      setShow(true);
      setStatus((s) => (s === "sending" ? "uncertain" : s));
      return;
    }
    const timer = window.setTimeout(() => setShow(true), 450);
    return () => window.clearTimeout(timer);
  }, [sending]);
  if (!show || !host) return null;

  async function request() {
    if (checking.current || !live || !host) return;
    checking.current = true;
    setStatus("checking");
    const result = await withdrawDirect(
      "send_" + submission.id,
      {
        threadId: thread.id,
        worktreeId: thread.worktreeId,
        nodeId: host,
      },
      submission.receiptScope,
    );
    checking.current = false;
    if (result?.status === "withdrawn") withdrawn(submission.id);
    else if (result?.status === "accepted") setStatus(result.turn);
    else setStatus("uncertain");
  }
  const accepted = typeof status === "number";
  const stop = async () => {
    const s = useWorkbenchStore.getState();
    if (
      !accepted ||
      !live ||
      s.activeNodeId !== host ||
      s.activeThreadId !== thread.id
    )
      return;
    try {
      await s.transport.call("thread.cancel", {
        threadId: thread.id,
        expectedTurn: status,
      });
    } catch {
      s.showToast(
        zh ? "请核对本轮状态" : "Check this turn before trying again",
        "error",
      );
    }
  };
  return (
    <div
      className="mb-2 flex items-center gap-2 rounded-xl bg-[var(--bg-elevated)] px-3 text-xs text-[var(--text-secondary)]"
      data-testid="submission-notice"
    >
      <span role="status" className="flex-1 py-2">
        {status === "checking"
          ? zh
            ? "正在确认撤回…"
            : "Checking withdrawal…"
          : accepted
            ? zh
              ? "主机已受理，无法撤回"
              : "Already accepted by host"
            : !live || status === "uncertain"
              ? zh
                ? "发送结果待核实，已保留原稿"
                : "Delivery unconfirmed. Draft kept."
              : zh
                ? "正在等待主机受理…"
                : "Waiting for host…"}
      </span>
      {accepted ? (
        thread.status === "working" &&
        thread.turnCount === status && (
          <Action
            className="min-h-10"
            type="button"
            disabled={!live}
            onClick={() => void stop()}
          >
            {zh ? "停止本轮" : "Stop this turn"}
          </Action>
        )
      ) : (
        <Action
          className="min-h-10"
          type="button"
          disabled={!live || status === "checking"}
          onClick={() => void request()}
        >
          {zh ? "撤回" : "Withdraw"}
        </Action>
      )}
    </div>
  );
}
