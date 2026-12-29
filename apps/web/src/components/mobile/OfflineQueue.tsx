import { useState } from "react";
import { CloudOff, ChevronDown, ChevronRight } from "lucide-react";
import { Action } from "@/components/ui/Controls";
import { connectedHost } from "@/store/hostStatus.logic";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store, type OfflineQueueItem } from "@/store/useV2Store";

export function OfflineQueue({ items }: { items: OfflineQueueItem[] }) {
  const [expanded, expand] = useState(false);
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const live = useWorkbenchStore(
    (s) => !!connectedHost(s) && s.access === "control" && s.receiptScope,
  );
  const Chevron = expanded ? ChevronDown : ChevronRight;
  if (!items.length) return null;
  return (
    <section
      className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-xs"
      aria-label={zh ? "离线队列" : "Offline queue"}
    >
      <button
        type="button"
        className="flex min-h-10 w-full items-center gap-2 text-[var(--text-secondary)]"
        aria-expanded={expanded}
        onClick={() => expand(!expanded)}
      >
        <CloudOff size={15} />
        {zh ? "离线记录" : "Offline items"} · {items.length}
        <Chevron className="ml-auto" size={14} />
      </button>
      {expanded && (
        <div className="max-h-[28dvh] overflow-auto">
          {items.map((item) => {
            const state = item.delivery;
            const local = state === "local";
            const bound = !!item.receiptScope && item.receiptScope === live;
            const legacy = !state || !item.receiptScope || !item.receiver;
            const label =
              state === "accepted"
                ? zh
                  ? "已发送"
                  : "Already sent"
                : legacy
                  ? zh
                    ? "请在原会话核对，无法自动重发"
                    : "Verify in the original conversation before resending"
                  : state === "sending"
                    ? zh
                      ? "等待主机受理…"
                      : "Waiting for host…"
                    : state === "withdrawing"
                      ? zh
                        ? "正在核实撤回…"
                        : "Checking withdrawal…"
                      : local
                        ? zh
                          ? "保存在本机"
                          : "On this device"
                        : zh
                          ? "待核实，原稿已保留"
                          : "Unconfirmed. Draft kept.";
            const canDismiss = state === "accepted" || !state;
            return (
              <div
                className="border-t border-[var(--border-subtle)] py-1"
                key={item.id}
              >
                <div className="line-clamp-2 break-words">{item.text}</div>
                <span role="status" className="text-[var(--text-secondary)]">
                  {label}
                </span>
                <div className="flex items-center gap-1">
                  <Action
                    className="min-h-10"
                    onClick={() =>
                      void navigator.clipboard
                        .writeText(item.text)
                        .catch(() => {
                          useWorkbenchStore
                            .getState()
                            .showToast(
                              zh ? "复制失败" : "Could not copy",
                              "error",
                            );
                        })
                    }
                  >
                    {zh ? "复制" : "Copy"}
                  </Action>
                  <Action
                    className="min-h-10"
                    onClick={() => {
                      const s = useWorkbenchStore.getState();
                      if (
                        s.activeNodeId !== item.nodeId ||
                        !s.threads.some(
                          (t) =>
                            t.id === item.threadId &&
                            t.worktreeId === item.worktreeId,
                        )
                      ) {
                        s.showToast(
                          zh
                            ? "原会话不可用"
                            : "Original conversation unavailable",
                          "info",
                        );
                        return;
                      }
                      s.setMobileTab("chat");
                      void s.selectThread(item.threadId);
                    }}
                  >
                    {zh ? "查看会话" : "Open chat"}
                  </Action>
                  {!legacy && (local || state === "uncertain") && (
                    <Action
                      className="min-h-10"
                      disabled={!bound}
                      onClick={() =>
                        void useV2Store.getState().flushOfflineQueue(item.id)
                      }
                    >
                      {local ? (zh ? "发送" : "Send") : zh ? "重试" : "Retry"}
                    </Action>
                  )}
                  {canDismiss ? (
                    <Action
                      className="min-h-10"
                      onClick={() =>
                        useV2Store.getState().removeOfflineItem(item.id)
                      }
                    >
                      {zh ? "仅移除本地记录" : "Dismiss local copy"}
                    </Action>
                  ) : (
                    <Action
                      className="min-h-10"
                      disabled={!local && (!bound || state === "withdrawing")}
                      onClick={() =>
                        void useV2Store.getState().withdrawOfflineItem(item.id)
                      }
                    >
                      {local
                        ? zh
                          ? "移除"
                          : "Remove"
                        : state === "verify"
                          ? zh
                            ? "核实撤回"
                            : "Verify withdrawal"
                          : zh
                            ? "撤回"
                            : "Withdraw"}
                    </Action>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
