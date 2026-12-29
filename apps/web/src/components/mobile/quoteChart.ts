import type { ContextAttachment } from "@prism-rover/protocol";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { useDocuments } from "@/store/documents";
import { targetOf, targetsReceiver } from "@/store/draftTarget.logic";

// Switching tabs unmounts the chart and opens a window-scoped, asynchronous
// draft lease. Never broadcast a snapshot until the intended editor owns it.
export function quoteChart(
  threadId: string,
  attachment: ContextAttachment,
  isCurrent: () => boolean,
  unavailable: string,
) {
  const before = store.getState();
  const thread = before.threads.find((t) => t.id === threadId);
  if (!thread || !isCurrent() || before.mobileTab !== "diff") return;
  const target = targetOf(thread);
  const { activeWorktreeId, activeNodeId, transport } = before;
  const valid = () => {
    const s = store.getState();
    const selected = s.threads.find((t) => t.id === threadId);
    return (
      isCurrent() &&
      s.mobileTab === "chat" &&
      !s.roverOpen &&
      s.workspaceView === "chat" &&
      selected &&
      targetsReceiver(target, selected)
    );
  };
  const controller = new AbortController();
  const { signal } = controller;
  const stop = (notice = false) => {
    if (signal.aborted) return;
    controller.abort();
    if (notice && valid()) store.getState().showToast(unavailable, "error");
  };
  const changed = (_: unknown, event: { nodeId?: string }) => {
    if (event.nodeId === activeNodeId) stop(true);
  };
  const unshare = transport.on("chart.changed", changed);
  const unpair = transport.on("device.accessChanged", changed);
  const unwatch = store.subscribe(() => {
    if (!valid()) stop();
  });
  const timeout = setTimeout(() => stop(true), 5000);
  signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timeout);
      unwatch();
      unshare();
      unpair();
    },
    { once: true },
  );
  document.addEventListener("visibilitychange", () => stop(), { signal });
  window.addEventListener(
    "rover-composer-ready",
    (event) => {
      const recipient = (event as CustomEvent).detail;
      if (
        recipient?.threadId !== threadId ||
        recipient?.nodeId !== activeNodeId ||
        recipient?.worktreeId !== activeWorktreeId
      )
        return;
      // Run after the editor's mount effects. Abort before delivery so a second
      // mount or a synchronous state change can never insert a second copy.
      queueMicrotask(() => {
        if (signal.aborted) return;
        stop();
        if (!valid()) return;
        if (
          window.dispatchEvent(
            new CustomEvent("rover-compose", {
              cancelable: true,
              detail: { threadId, attachment },
            }),
          )
        )
          store.getState().showToast(unavailable, "error");
      });
    },
    { signal },
  );
  before.setMobileTab("chat");
  useDocuments.getState().focus();
}
