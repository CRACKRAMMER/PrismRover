import type {
  Repository,
  Thread,
  Worktree,
  PtySession,
  PortForward,
} from "@prism-rover/protocol";
import { LocalDrafts, preferenceKey } from "./persistent";

export type ProjectState = "archived" | "removed";
const states = new LocalDrafts<{ state: ProjectState }>(
  "projects",
  (v) => v.state === "archived" || v.state === "removed",
);

// Visibility is device-local. Never delete worktrees or orphan thread history.
export function markProject(
  host: string | null,
  id: string,
  state?: ProjectState,
) {
  const key = preferenceKey(host, id);
  if (state) states.set(key, { state });
  else states.delete(key);
}
type Activity = {
  worktrees: Worktree[];
  threads: Thread[];
  ptySessions: PtySession[];
  portForwards: PortForward[];
};
export function busyProject(id: string, s: Activity) {
  const trees = s.worktrees.filter((w) => w.repoId === id);
  const belongs = (tree?: string) => !!tree && trees.some((w) => w.id === tree);
  return (
    trees.some((w) => w.status === "creating" || w.status === "removing") ||
    s.threads.some(
      (th) =>
        (th.repoId === id || belongs(th.worktreeId)) &&
        (th.status === "working" || th.status === "blocked"),
    ) ||
    s.ptySessions.some(
      (p) =>
        belongs(p.worktreeId) && !p.internalMirror && p.status === "running",
    ) ||
    s.portForwards.some((p) => belongs(p.worktreeId) && p.status === "active")
  );
}
export function projectList(
  host: string | null,
  all: Repository[],
  activity: Activity,
) {
  const archivedProjects: Repository[] = [],
    removedProjects: Repository[] = [];
  const repos = all.filter((repo) => {
    const state = states.get(preferenceKey(host, repo.id))?.state;
    if (!state) return true;
    if (busyProject(repo.id, activity)) {
      markProject(host, repo.id);
      return true;
    }
    (state === "archived" ? archivedProjects : removedProjects).push(repo);
    return false;
  });
  return {
    repos,
    archivedProjects,
    removedProjects,
    ...projectItems(repos, activity.worktrees, activity.threads),
  };
}

export function isVirtualThread(th: Pick<Thread, "id" | "worktreeId" | "roleId">): boolean {
  return (
    th.id === "rover_main" ||
    th.worktreeId === "wt_rover_main" ||
    Boolean(th.roleId?.startsWith("bot:"))
  );
}

export function projectItems(
  repos: Repository[],
  trees: Worktree[],
  all: Thread[],
) {
  const ids = new Set(repos.map((r) => r.id));
  const worktrees = trees.filter((w) => ids.has(w.repoId));
  const visible = new Set(worktrees.map((w) => w.id));
  return {
    worktrees,
    threads: all.filter((th) => visible.has(th.worktreeId) || isVirtualThread(th)),
  };
}
