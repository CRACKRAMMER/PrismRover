import type { Thread, ReadingTarget } from "@prism-rover/protocol";
import { fileDrafts, useDocuments, scopeOf } from "@/store/documents";
import { useWorkbenchStore as workbench } from "@/store/useWorkbenchStore";
import {
  reading,
  readableTab,
  sharedFileDraft,
  unsafeSheetCells,
  type FileSnapshot,
  type ReadingSnapshot,
} from "./continuity.logic";

function timeline(thread: Thread) {
  return Array.from(
    document.querySelectorAll<HTMLElement>("[data-timeline-for]"),
  ).find(
    (view) => view.dataset.timelineFor === thread.id && view.clientHeight > 0,
  );
}

export function collectReading(thread: Thread): ReadingSnapshot {
  const s = workbench.getState();
  const view = timeline(thread);
  const rect = view?.getBoundingClientRect();
  const item =
    rect &&
    view &&
    Array.from(view.querySelectorAll<HTMLElement>("[data-event-id]")).find(
      (node) => {
        const r = node.getBoundingClientRect();
        return r.height > 0 && r.bottom > rect.top && r.top < rect.bottom;
      },
    );
  const anchor =
    item &&
    s.threadEvents[thread.id]?.find((e) => e.id === item.dataset.eventId)
      ?.eventId;
  return reading(
    useDocuments.getState().tabs,
    s.openInspectorTabs,
    scopeOf(s),
    thread.id,
    anchor || undefined,
  );
}

export function tabName(item: ReadingTarget, zh: boolean) {
  switch (item.kind) {
    case "plan":
      return (zh ? "计划 #" : "Plan #") + item.turn;
    case "file":
      return item.path;
    case "files":
      return zh ? "文件" : "Files";
    case "changes":
      return zh ? "更改" : "Changes";
    case "terminal":
      return zh ? "终端" : "Terminal";
  }
}

export function restoreReading(
  thread: Thread,
  snap: ReadingSnapshot,
  selected: number[],
  includePosition: boolean,
) {
  const s = workbench.getState();
  if (
    s.activeThreadId !== thread.id ||
    s.activeWorktreeId !== thread.worktreeId
  )
    return false;
  const prev = useDocuments.getState().active;
  let complete = true;
  for (const [idx, item] of snap.tabs.entries()) {
    if (!selected.includes(idx)) continue;
    if (item.kind === "file") s.openFileInEditor(item.path);
    else if (item.kind === "plan") {
      if (
        s.threadEvents[thread.id]?.some(
          (e) => e.kind === "plan" && e.turn === item.turn,
        )
      )
        s.openPlan(item.turn, tabName(item, s.locale === "zh"), {
          preserveFocus: true,
        });
      else complete = false;
    } else
      s.setInspectorTab(
        item.kind === "changes"
          ? "diff"
          : item.kind === "terminal"
            ? "pty"
            : "files",
      );
  }
  // Preserve local layout and focus. Reopening a tab must never seize PTY control.
  if (prev) useDocuments.getState().focus(prev);
  if (snap.eventId && includePosition) {
    const found =
      timeline(thread)?.dispatchEvent(
        new CustomEvent("prismrover-reading-target", {
          cancelable: true,
          detail: snap.eventId,
        }),
      ) === false;
    complete = complete && found;
  }
  return complete;
}

export function activeFileSnapshot(thread: Thread): FileSnapshot | undefined {
  const docs = useDocuments.getState();
  const tab = docs.tabs.find((t) => t.id === docs.active);
  const s = workbench.getState();
  if (
    !tab?.dirty ||
    tab.kind !== "file" ||
    tab.saving ||
    !readableTab(tab, scopeOf(s), thread.id) ||
    s.activeWorktreeId !== thread.worktreeId
  )
    return;
  return sharedFileDraft(tab.path, fileDrafts.get(tab.id));
}

// A continuation must never alias the original tab's draft storage or bypass
// the editor's expectedRevision guard. This branch only supports Save As.
export async function openFileCopy(
  thread: Thread,
  snapshot: FileSnapshot,
  revision: number,
  available: () => boolean,
) {
  const s = workbench.getState();
  if (
    s.activeThreadId !== thread.id ||
    thread.worktreeId !== s.activeWorktreeId
  )
    return false;
  const file = await s.transport.call("fs.readFile", {
    worktreeId: thread.worktreeId,
    path: snapshot.path,
  });
  const now = workbench.getState();
  if (
    file.encoding !==
      (snapshot.kind === "sheet" && /\.xlsx$/i.test(snapshot.path)
        ? "base64"
        : "utf-8") ||
    unsafeSheetCells(snapshot) ||
    !file.revision ||
    !available() ||
    now.transport !== s.transport ||
    now.activeThreadId !== s.activeThreadId ||
    scopeOf(s) !== scopeOf(now) ||
    now.access !== "control"
  )
    return false;
  if (snapshot.kind === "sheet" && file.revision !== snapshot.baseRevision)
    return "stale" as const;
  const scope = scopeOf(s);
  const id = JSON.stringify([
    "continuation",
    scope,
    thread.id,
    revision,
    snapshot.path,
  ]);
  const docs = useDocuments.getState();
  if (
    !fileDrafts.has(id) &&
    !fileDrafts.get(id) &&
    !docs.tabs.some((t) => t.id === id)
  ) {
    if (
      !fileDrafts.tryPersist(id, {
        original: file.content,
        content: snapshot.kind === "document" ? snapshot.text : "",
        ...(snapshot.kind === "sheet"
          ? { edits: { kind: "sheet" as const, data: snapshot.cells } }
          : {}),
        revision: snapshot.baseRevision,
      })
    )
      return false;
  }
  docs.open({
    kind: "file",
    scope,
    id,
    path: snapshot.path,
    continuationRevision: revision,
    ownerThreadId: thread.id,
  });
  s.setInspectorOpen(true);
  return true;
}
