import type { FolderLink, Worktree } from "@prism-rover/protocol";

type State = {
  worktrees: Worktree[];
  folderTargets: Worktree[];
  folderLinks: FolderLink[];
  activeWorktreeId: string | null;
  activeThreadId: string | null;
};
export function linkedFolders(s: State) {
  const repo = s.worktrees.find((w) => w.id === s.activeWorktreeId)?.repoId;
  const ids = new Set(
    s.folderLinks
      .filter(
        (l) =>
          l.repoId === repo && (!l.threadId || l.threadId === s.activeThreadId),
      )
      .map((l) => l.targetId),
  );
  return s.folderTargets.filter((w) => ids.has(w.id));
}
export function folderName(w: Worktree) {
  return w.path?.split(/[\\/]/).filter(Boolean).pop() || w.name;
}
