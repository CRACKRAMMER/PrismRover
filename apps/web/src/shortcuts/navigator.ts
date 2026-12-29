import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { activeGit } from "@/platform/workspaces";
import type { JumpMode } from "@/components/modals/projectNavigator.logic";

export function openNavigator(mode: JumpMode) {
  const s = store.getState();
  if (!s.activeNodeId) return false;
  if (mode === "workspace") {
    if (!s.worktrees.some((w) => w.status === "ready")) return false;
  } else if (mode === "chat.unassigned") {
    if (s.access !== "control") return false;
  } else {
    if (
      s.roverOpen ||
      !s.worktrees.some(
        (w) => w.id === s.activeWorktreeId && w.status === "ready",
      )
    )
      return false;
    if (mode === "branch" && !activeGit(s)) return false;
  }
  store.setState({
    navigatorRequest: { mode, worktreeId: s.activeWorktreeId },
  });
  return true;
}
