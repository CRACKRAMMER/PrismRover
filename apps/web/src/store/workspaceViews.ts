import { allowed, hasGit } from "@/platform/workspaces";
import { linkedFolders } from "./folders";
import { scopeOf, useDocuments, type DocumentTab } from "./documents";
import type { WorkbenchState } from "./useWorkbenchStore";

type Panel = Pick<
  WorkbenchState,
  "openInspectorTabs" | "inspectorTab" | "inspectorOpen" | "selectedDiffFile"
>;
type Destination = Pick<
  WorkbenchState,
  | "activeNodeId"
  | "activeThreadId"
  | "activeWorktreeId"
  | "worktrees"
  | "folderTargets"
  | "folderLinks"
  | "threads"
  | "portForwards"
>;
const recent = new Map<string, Panel & { document?: string }>();

export function validWorkspaceTool(s: Destination, tool: string) {
  const tree = s.worktrees.find((w) => w.id === s.activeWorktreeId);
  return !!tree && allowed(tool, hasGit(tree) || linkedFolders(s).some(hasGit));
}

export function canRestoreDocument(tab: DocumentTab, s: Destination) {
  if (tab.scope !== scopeOf(s)) return false;
  if (tab.folderId && !linkedFolders(s).some((w) => w.id === tab.folderId))
    return false;
  if (tab.kind === "port")
    return s.portForwards.some(
      (p) =>
        p.id === tab.portId &&
        p.status === "active" &&
        (!p.worktreeId || p.worktreeId === s.activeWorktreeId),
    );
  // Never rebind a session's plugin, child activity or proposal to the selected session.
  const source = tab.ownerThreadId ?? tab.threadId;
  if (source)
    return s.threads.some(
      (t) => t.id === source && t.worktreeId === s.activeWorktreeId,
    );
  return true;
}

export function rememberWorkspace(s: WorkbenchState) {
  if (!s.activeNodeId || !s.activeWorktreeId) return;
  const scope = scopeOf(s);
  const { tabs, active } = useDocuments.getState();
  const document = tabs.find((t) => t.id === active && t.scope === scope)?.id;
  recent.delete(scope);
  recent.set(scope, {
    document,
    inspectorTab: s.inspectorTab,
    openInspectorTabs: s.openInspectorTabs,
    inspectorOpen: s.inspectorOpen,
    selectedDiffFile: s.selectedDiffFile,
  });
  const oldest = recent.keys().next().value;
  if (recent.size > 64 && oldest !== undefined) recent.delete(oldest);
}

// Only UI choices are remembered. Do not replay a navigation, write, approval,
// lease or terminal command when a host, workspace or folder link changes.
export function changeWorkspace(
  s: WorkbenchState,
  next: Destination,
  desktop: boolean,
): Partial<Panel> {
  const scope = scopeOf(next);
  const docs = useDocuments.getState();
  const changed = scope !== scopeOf(s);
  if (changed) rememberWorkspace(s);
  if (!changed && !docs.active) return {};
  const available = docs.tabs.filter(
    (t) =>
      t.scope === scope &&
      (!t.folderId || linkedFolders(next).some((w) => w.id === t.folderId)),
  );
  if (!changed && available.some((t) => t.id === docs.active)) return {};
  const saved = changed ? recent.get(scope) : s;
  const selected = changed ? recent.get(scope)?.document : undefined;
  const candidates = available.filter((t) => canRestoreDocument(t, next));
  const openInspectorTabs =
    saved?.openInspectorTabs.filter((tab) => validWorkspaceTool(next, tab)) ??
    [];
  const target =
    candidates.find((t) => t.id === selected) ??
    (!openInspectorTabs.length ? candidates.at(-1) : undefined);
  const active = desktop ? target?.id : undefined;
  if ((active ?? null) !== docs.active) docs.focus(active);
  return {
    openInspectorTabs,
    inspectorTab:
      saved && openInspectorTabs.includes(saved.inspectorTab)
        ? saved.inspectorTab
        : (openInspectorTabs.at(-1) ?? "files"),
    inspectorOpen:
      desktop &&
      !!saved?.inspectorOpen &&
      !!(openInspectorTabs.length || target),
    selectedDiffFile: saved?.selectedDiffFile ?? null,
  };
}
