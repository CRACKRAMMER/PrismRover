import { X, CornerDownRight } from "lucide-react";
import { useMemo } from "react";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { editDesk } from "@/store/outbox";
import { QueueRecovery } from "./QueueRecovery";
import { relayTargets, forwardLabel } from "./delegationRoute.logic";
import { Action } from "../ui/Controls";

export function ForwardedQueue({ origin }: { origin: string }) {
  const threads = store((s) => s.threads);
  const desk = store((s) => s.desk);
  const zh = store((s) => s.locale === "zh");
  const viewOnly = store((s) => s.access === "view");
  const children = useMemo(
    () => relayTargets(threads, origin),
    [threads, origin],
  );
  const queued = children.filter(
    (c) => desk?.sessions[c.thread.id]?.queue.length,
  );
  if (!queued.length) return null;
  return (
    <div
      role="region"
      aria-label={zh ? "转达队列" : "Forwarded messages"}
      className="prompt-queue"
    >
      {queued.map(({ thread, name, route }) => {
        const { queue, paused } = desk!.sessions[thread.id];
        return (
          <div key={thread.id}>
            <QueueRecovery
              key={queue[0].id + ":" + queue[0].revision}
              relay={route}
              thread={thread}
              current={queue[0]}
              readOnly={viewOnly}
              zh={zh}
              editing={false}
            />
            {queue.map((q) => (
              <div className="queue-row" key={q.id}>
                <CornerDownRight size={13} aria-hidden />
                <Action
                  className="relay-recipient truncate"
                  onClick={() =>
                    store.getState().openDelegation(thread.id, name)
                  }
                >
                  @{name}
                </Action>
                <span className="truncate flex-1" title={forwardLabel(q.text,q.prompt?.attachments)}>
                  {forwardLabel(q.text,q.prompt?.attachments)}
                </span>
                <small>
                  {q.sending
                    ? zh
                      ? "投递中"
                      : "Sending"
                    : paused
                      ? zh
                        ? "已暂停"
                        : "Paused"
                      : zh
                        ? "排队中"
                        : "Queued"}
                </small>
                <Action
                  disabled={viewOnly || q.sending}
                  title={zh ? "撤回" : "Withdraw"}
                  aria-label={zh ? "撤回" : "Withdraw"}
                  onClick={() =>
                    void editDesk({
                      action: "withdraw",
                      threadId: thread.id,
                      id: q.id,
                    })
                  }
                >
                  <X size={14} />
                </Action>
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}
