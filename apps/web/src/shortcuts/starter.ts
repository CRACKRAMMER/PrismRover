import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { starterKey } from "@/store/starterDrafts";

let mounted: { scope: string; root: HTMLElement } | undefined;
let pending: { cancel: () => void; schedule: () => void } | undefined;

// The workspace editor mounts only after the asynchronous draft lease.
// Also support opening a new prompt when the right editor is already mounted.
export function registerStarter(scope: string, root: HTMLElement | null) {
  if (!root) return;
  mounted = { scope, root };
  pending?.schedule();
  return () => {
    if (mounted?.root === root) mounted = undefined;
  };
}

export function openStarter(tree: string) {
  pending?.cancel();
  const start = store.getState();
  if (
    start.access !== "control" ||
    !start.worktrees.some((w) => w.id === tree && w.status === "ready")
  )
    return false;
  void start.selectWorktree(tree, true);
  const scope = starterKey(start.activeNodeId, tree);
  const current = () => {
    const now = store.getState();
    return (
      now.transport === start.transport &&
      now.activeNodeId === start.activeNodeId &&
      now.activeWorktreeId === tree &&
      !now.activeThreadId &&
      now.access === "control" &&
      now.workspaceView === "chat" &&
      !now.roverOpen
    );
  };
  if (!current()) return false;

  const events = new AbortController();
  const options = { capture: true, signal: events.signal };
  const unsubscribe = store.subscribe(() => {
    if (!current()) cancel();
  });
  const expiry = window.setTimeout(cancel, 5000);
  let frame = 0;
  function cancel() {
    events.abort();
    unsubscribe();
    clearTimeout(expiry);
    cancelAnimationFrame(frame);
    if (pending?.cancel === cancel) pending = undefined;
  }
  function schedule() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      // A command palette/drawer may restore focus as it closes. Any later
      // choice by the user takes precedence, even before a draft is ready.
      window.addEventListener("focusin", cancel, options);
      if (!current() || mounted?.scope !== scope) return;
      const field = mounted.root.querySelector<HTMLElement>(
        '[role="textbox"], textarea',
      );
      cancel();
      if (
        field?.isConnected &&
        field.getClientRects().length &&
        !field.closest("[inert]") &&
        !document.querySelector("dialog[open]")
      )
        field.focus();
    });
  }
  pending = { cancel, schedule };
  window.addEventListener("pointerdown", cancel, options);
  window.addEventListener("keydown", cancel, options);
  window.addEventListener("blur", cancel, { signal: events.signal });
  schedule();
  return true;
}
