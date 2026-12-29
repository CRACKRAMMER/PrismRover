import type { Thread } from "@prism-rover/protocol";
import { isDelegatedThread } from "@/components/canvas/needsYou.logic";
import { connectedHost } from "./hostStatus.logic";
import { sidebarUndo, useSidebarPrefs } from "./sidebarPrefs";
import { applyThreadMark } from "./threadSnapshot.logic";
import { useWorkbenchStore as store } from "./useWorkbenchStore";

export function canMark(thread: Thread) {
  return (
    thread.id !== "rover_main" &&
    !isDelegatedThread(thread) &&
    (!thread.lifecycle || thread.lifecycle === "active")
  );
}

function changed() {
  const s = store.getState();
  s.showToast(
    s.locale === "zh"
      ? "会话标记已更新或暂不可用，正在同步。"
      : "Session mark changed or unavailable. Refreshing…",
    "info",
  );
  void s.refreshDesk();
}

function write(thread: Thread, markedDone: boolean, undo = false) {
  const s = store.getState(),
    host = connectedHost(s);
  if (!host || s.access !== "control" || !canMark(thread)) return false;
  const threadId = thread.id,
    expectedRevision = thread.doneRevision ?? 0;
  if (
    !s.threads.some(
      (t) =>
        t.id === threadId &&
        canMark(t) &&
        (t.doneRevision ?? 0) === expectedRevision,
    )
  ) {
    changed();
    return true;
  }
  const record = undo ? undefined : sidebarUndo.begin(host);
  const current = () =>
    store.getState().transport === s.transport &&
    connectedHost(store.getState()) === host &&
    store.getState().access === "control";
  void s.transport
    .call("thread.setDone", { threadId, markedDone, expectedRevision })
    .then((mark) => {
      if (!current()) return;
      if (
        mark.threadId !== threadId ||
        mark.markedDone !== markedDone ||
        mark.doneRevision !== expectedRevision + 1
      ) {
        changed();
        return;
      }
      store.setState((now) => ({
        threads: applyThreadMark(now.threads, mark),
        hiddenThreads: applyThreadMark(now.hiddenThreads, mark),
      }));
      const t = store.getState().threads.find((row) => row.id === threadId);
      if (!t || t.doneRevision !== mark.doneRevision) return;
      record?.({
        kind: "mark",
        threadId,
        previous: !markedDone,
        revision: mark.doneRevision,
      });
      const zh = s.locale === "zh";
      const label = markedDone
        ? zh
          ? "已标记完成"
          : "Marked done"
        : zh
          ? "已取消完成标记"
          : "Unmarked";
      const live =
        markedDone && (t.status === "working" || t.status === "blocked");
      s.showToast(
        undo
          ? zh
            ? "已撤销标记操作"
            : "Mark change undone"
          : live
            ? zh
              ? "已标记完成，任务仍在进行"
              : "Marked done. The task is still active."
            : label,
        "info",
      );
    })
    .catch(() => {
      if (current()) changed();
    });
  return true;
}

export function toggleDone(thread: Thread) {
  return write(thread, !thread.markedDone);
}

export function undoSidebar() {
  const s = store.getState(),
    host = s.activeNodeId;
  if (!host) return false;
  const entry = sidebarUndo.take(host);
  if (!entry) return false;
  if (entry.kind === "pin") {
    const restored = useSidebarPrefs.getState().undoPin(host, entry);
    s.showToast(
      restored
        ? s.locale === "zh"
          ? "已撤销置顶操作"
          : "Pin change undone"
        : s.locale === "zh"
          ? "置顶列表已有更新，保留最新顺序"
          : "Pins changed. Kept the latest order.",
      "info",
    );
    return true;
  }
  if (s.access !== "control" || !connectedHost(s)) return false;
  const t = s.threads.find((row) => row.id === entry.threadId);
  if (!t || t.doneRevision !== entry.revision || !canMark(t)) {
    changed();
    return true;
  }
  return write(t, entry.previous, true);
}
