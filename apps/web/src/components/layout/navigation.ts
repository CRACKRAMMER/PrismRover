import { activeGit } from "@/platform/workspaces";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";

/** Always leave a historical comparison before reviewing the current checkout. */
export function reviewWorkspace() {
  const s = store.getState();
  if (!activeGit(s)) return;
  if (s.roverOpen || s.workspaceView !== "chat") s.setWorkspaceView("chat");
  if (s.checkpointDiffView) s.clearCheckpointDiff();
  store.getState().setInspectorTab("diff");
}
