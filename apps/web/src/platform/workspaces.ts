import type { Workspace, Worktree } from "@prism-rover/protocol";
import product from "../../../../products/prism-rover/product.json";
export const brandName: string = product.name;
export const features = product.features;
export { product };
export function hasGit(w?: Worktree) {
  return (
    features.git &&
    !!w &&
    (w.capabilities?.includes("git") ??
      (!w.kind || ["git", "worktree"].includes(w.kind)))
  );
}
export function activeGit(s: {
  worktrees: Worktree[];
  activeWorktreeId: string | null;
}) {
  return hasGit(s.worktrees.find((w) => w.id === s.activeWorktreeId));
}
export function allowed(id: string, git: boolean) {
  switch (id.replace(/^[/!]/, "")) {
    case "worktree":
      return git && features.worktree;
    case "diff":
    case "git":
      return git;
    case "terminal":
    case "pty":
      return features.terminal;
    case "ports":
      return features.remoteAccess;
    default:
      return true;
  }
}
export function workspaceOf(
  w: Worktree,
  hostId: string,
  remote: boolean,
): Workspace {
  return {
    id: w.id,
    kind: w.kind ?? (w.isMain ? "git" : "worktree"),
    name: w.name,
    root: w.path,
    projectId: w.repoId,
    hostId,
    remote,
    capabilities: (
      w.capabilities ?? ["files", "git", "terminal", "chat", "context"]
    ).filter((c) => allowed(c, hasGit(w))),
  };
}
