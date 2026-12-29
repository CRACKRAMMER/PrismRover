import { connectedHost } from "./hostStatus.logic";
import { receiverOf } from "./sideChat.logic";
import { useWorkbenchStore } from "./useWorkbenchStore";
import { withdrawDirect } from "./withdrawal";

// Older mobile builds kept standalone sends here. The ordinary composer
// stores its pending text in the prompt stash and never copies it to this key.
type Input = {
  nodeId?: string;
  worktreeId?: string;
  mode?: "plan" | "execute";
  threadId: string;
  kind: "prompt" | "inline_comment";
  text: string;
};
export interface OfflineQueueItem extends Input {
  id: string;
  createdAt: string;
  receiver?: ReturnType<typeof receiverOf>;
  receiptScope?: string;
  delivery?:
    | "local"
    | "sending"
    | "uncertain"
    | "withdrawing"
    | "verify"
    | "accepted";
  acceptedTurn?: number;
}
export type MobileQueue = {
  offlineQueue: OfflineQueueItem[];
  enqueueOffline: (item: Input) => string;
  removeOfflineItem: (id: string) => void;
  withdrawOfflineItem: (id: string) => Promise<void>;
  flushOfflineQueue: (onlyId?: string) => Promise<number>;
};

const KEY = "prismrover.offlineQueue.v1";
const state = () => useWorkbenchStore.getState();

function restore(): OfflineQueueItem[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const rows = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(rows)) return [];
    return rows
      .filter(
        (row) =>
          row &&
          typeof row.id === "string" &&
          typeof row.threadId === "string" &&
          typeof row.text === "string" &&
          typeof row.createdAt === "string",
      )
      .map((row) => ({
        ...row,
        delivery:
          row.delivery === "sending"
            ? "uncertain"
            : row.delivery === "withdrawing"
              ? "verify"
              : row.delivery,
      }));
  } catch {
    return [];
  }
}

export function mobileQueue(
  set: (update: Pick<MobileQueue, "offlineQueue">) => void,
  get: () => MobileQueue,
): MobileQueue {
  function persist(rows: OfflineQueueItem[], beforeDispatch = false) {
    try {
      if (typeof localStorage !== "undefined")
        localStorage.setItem(KEY, JSON.stringify(rows));
    } catch {
      state().showToast(
        state().locale === "zh"
          ? "离线记录无法保存，请先复制原文"
          : "Storage full. Copy the original message first.",
        "error",
      );
      if (beforeDispatch) return false;
      // Never resurrect an old send on a failed write. A restart can only
      // attempt the same host key and is still gated on manual reconciliation.
    }
    set({ offlineQueue: rows });
    return true;
  }
  function replace(
    item: OfflineQueueItem,
    next?: OfflineQueueItem,
    requireWrite = false,
  ) {
    const queue = get().offlineQueue;
    if (!queue.includes(item)) return false;
    return persist(
      queue.flatMap((i) => (i === item ? (next ? [next] : []) : [i])),
      requireWrite,
    );
  }
  function remove(id: string) {
    const item = get().offlineQueue.find((i) => i.id === id);
    if (
      item &&
      (!item.delivery ||
        item.delivery === "local" ||
        item.delivery === "accepted")
    )
      replace(item);
  }
  return {
    offlineQueue: restore(),
    enqueueOffline(item) {
      const s = state();
      const thread = s.threads.find(
        (t) => t.id === item.threadId && t.worktreeId === item.worktreeId,
      );
      const local = thread && item.nodeId && item.nodeId === s.activeNodeId;
      const entry: OfflineQueueItem = {
        ...item,
        id: "oq_" + crypto.randomUUID().replaceAll("-", ""),
        createdAt: new Date().toISOString(),
        delivery: "local",
        receiver: local ? receiverOf(thread) : undefined,
        receiptScope: local ? s.receiptScope : undefined,
      };
      persist([...get().offlineQueue, entry]);
      return entry.id;
    },
    removeOfflineItem: remove,
    async withdrawOfflineItem(id) {
      const item = get().offlineQueue.find((i) => i.id === id);
      if (!item) return;
      if (item.delivery === "local") {
        remove(id);
        return;
      }
      if (
        !item.nodeId ||
        !item.worktreeId ||
        !item.receiptScope ||
        !item.delivery ||
        item.delivery === "accepted" ||
        item.delivery === "withdrawing"
      )
        return;
      const next: OfflineQueueItem = { ...item, delivery: "withdrawing" };
      if (!replace(item, next, true)) return;
      const outcome = await withdrawDirect(
        item.id,
        {
          threadId: item.threadId,
          nodeId: item.nodeId,
          worktreeId: item.worktreeId,
        },
        item.receiptScope,
      );
      if (!outcome) replace(next, { ...item, delivery: "verify" });
      else if (outcome.status === "accepted")
        replace(next, {
          ...item,
          delivery: "accepted",
          acceptedTurn: outcome.turn,
        });
      else if (replace(next) && state().activeNodeId === item.nodeId)
        state().showToast(
          state().locale === "zh" ? "主机已确认撤回" : "Withdrawal confirmed.",
          "success",
        );
    },
    async flushOfflineQueue(onlyId) {
      let sent = 0;
      for (const item of get().offlineQueue) {
        const s = state();
        if (
          (onlyId && item.id !== onlyId) ||
          !["local", "uncertain"].includes(item.delivery ?? "") ||
          item.kind !== "prompt" ||
          !item.nodeId ||
          !item.worktreeId ||
          !item.mode ||
          !item.receiptScope ||
          s.receiptScope !== item.receiptScope ||
          !item.receiver ||
          connectedHost(s) !== item.nodeId ||
          s.access !== "control" ||
          s.desk?.sessions[item.threadId]?.state
        )
          continue;
        const target = s.threads.find(
          (t) => t.id === item.threadId && t.worktreeId === item.worktreeId,
        );
        if (
          !target ||
          JSON.stringify(receiverOf(target)) !== JSON.stringify(item.receiver)
        )
          continue;
        const active: OfflineQueueItem = { ...item, delivery: "sending" };
        if (!replace(item, active, true)) continue;
        try {
          const ack = await s.transport.call(
            "thread.prompt",
            {
              requestId: item.id,
              expectedNodeId: item.nodeId,
              expectedWorktreeId: item.worktreeId,
              expectedReceiptScope: item.receiptScope,
              expectedReceiver: item.receiver,
              threadId: item.threadId,
              text: item.text,
              mode: item.mode,
            },
            { nodeId: item.nodeId },
          );
          if (
            ack.accepted &&
            ack.threadId === item.threadId &&
            ack.commandId === item.id &&
            Number.isSafeInteger(ack.turn) &&
            ack.turn > 0
          ) {
            if (replace(active)) sent++;
            continue;
          }
        } catch {
          // Never replace a concurrent withdrawal with a retryable message.
        }
        if (
          replace(active, { ...item, delivery: "uncertain" }) &&
          state().activeNodeId === item.nodeId
        )
          s.showToast(
            s.locale === "zh"
              ? "未确认，已保留原稿"
              : "Delivery unconfirmed. Draft kept.",
            "info",
          );
      }
      return sent;
    },
  };
}
