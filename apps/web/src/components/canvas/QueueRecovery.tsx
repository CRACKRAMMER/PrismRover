import { useState } from "react";
import type { QueueReview, SessionInfo, Thread } from "@prism-rover/protocol";
import { AlertCircle, ArrowRight } from "lucide-react";
import { editDesk } from "@/store/outbox";
import { useWorkbenchStore as store, useT } from "@/store/useWorkbenchStore";
import { Action } from "../ui/Controls";
import "./queue.css";

type Item = SessionInfo["queue"][number];

function message(current: Item, zh: boolean) {
  if (current.state === "uncertain")
    return zh
      ? "主机重启前未能确认是否送达。请先核对对话，避免重复执行。"
      : "Delivery unknown after restart. Check the conversation before retrying.";
  switch (current.blockReason) {
    case "permission_changed":
      return zh
        ? "发送权限已变更。请核对收件方，必要时重新添加引用。"
        : "Access changed. Check the recipient and reattach references if needed.";
    case "reference_stale":
      return zh
        ? "引用内容已变更或不可用，请编辑消息并更新引用。"
        : "Reference changed. Edit the message and update its attachments.";
    case "workspace_changed":
      return zh
        ? "工作区或分支已变化。请先核对实际目录和目标分支。"
        : "Workspace or branch changed. Review the current checkout before sending.";
    case "receiver_drifted":
      return zh
        ? "助手或模型配置已更换。请核对发送目标。"
        : "Agent or model changed. Check the destination.";
    default:
      return zh
        ? "这条消息暂时无法投递。请检查助手和引用。"
        : "Unable to send. Check the agent and references.";
  }
}

export function QueueRecovery({
  thread,
  current,
  readOnly,
  zh,
  editing,
  relay,
}: {
  relay?: import("@prism-rover/protocol").DelegationRoute;
  thread: Thread;
  current: Item;
  readOnly: boolean;
  zh: boolean;
  editing: boolean;
}) {
  const t = useT();
  const [target, review] = useState<QueueReview>();
  const [pending, busy] = useState(false);
  const profile = store(
    (s) => s.apiProfiles.find((p) => p.id === target?.profileId)?.name,
  );
  if (current.state !== "blocked" && current.state !== "uncertain") return null;
  const payload = {
    relay,
    threadId: thread.id,
    id: current.id,
    expectedRevision: current.revision,
  };
  const check = async () => {
    const s = store.getState();
    busy(true);
    try {
      const res = await s.transport.call("desk.edit", {
        ...payload,
        action: "queue.review",
      });
      if (store.getState().transport === s.transport) review(res.review);
    } catch {
      if (store.getState().transport === s.transport) {
        s.showToast(
          zh
            ? "请检查当前助手配置或刷新队列"
            : "Check the current agent or refresh the queue",
          "error",
        );
        await s.refreshDesk();
      }
    } finally {
      busy(false);
    }
  };
  const confirm = async () => {
    if (!target) return;
    busy(true);
    try {
      await editDesk({
        ...payload,
        action: "queue.confirm",
        expectedVersion: target.version,
        confirm: true,
        receiverHash: target.receiverHash,
      });
      review(undefined);
    } finally {
      busy(false);
    }
  };
  return (
    <div
      className="queue-recovery"
      role="group"
      aria-label={zh ? "队列已暂停" : "Queue paused"}
    >
      <div>
        <AlertCircle size={15} aria-hidden="true" />
        <strong>{zh ? "队列已暂停" : "Queue paused"}</strong>
      </div>
      <p role="status">{message(current, zh)}</p>
      {!readOnly &&
        (target ? (
          <>
            <div className="queue-recipient">
              <ArrowRight size={15} aria-hidden="true" />
              <span>
                {profile || target.provider} /{" "}
                {target.model || (zh ? "默认模型" : "Default model")} ·{" "}
                {t(
                  target.policy === "turbo"
                    ? "thread.policy.turbo"
                    : target.policy === "auto"
                      ? "thread.policy.auto"
                      : "thread.policy.request_review",
                )}
                {target.checkoutBranch && <> · <bdi>{target.checkoutBranch}</bdi></>}
              </span>
            </div>
            <p>
              {zh
                ? "确认后将先发送这条消息，再按队列顺序继续。"
                : "Send this message first, then resume the queue."}
            </p>
            <div className="queue-review-actions">
              <Action disabled={pending} onClick={() => review(undefined)}>
                {zh ? "取消" : "Cancel"}
              </Action>
              <Action
                disabled={pending || editing}
                onClick={() => void confirm()}
              >
                {zh ? "确认并继续" : "Confirm and resume"}
              </Action>
            </div>
          </>
        ) : (
          <Action disabled={pending || editing} onClick={() => void check()}>
            {zh ? "核对发送目标" : "Review destination"}
          </Action>
        ))}
    </div>
  );
}
