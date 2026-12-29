import type { Repository, Worktree } from "@prism-rover/protocol";

// Use project + branch in the compact field. Only ambiguous destinations
// require a path in the list. The full path stays available for inspection.
export function importDestinations(
  repos: readonly Pick<Repository, "id" | "name">[],
  trees: readonly Pick<
    Worktree,
    "id" | "repoId" | "targetId" | "name" | "branch" | "path" | "status"
  >[],
) {
  const names = new Map(repos.map((repo) => [repo.id, repo.name]));
  const counts = new Map<string, number>();
  const ready = trees
    .filter(
      (tree) =>
        tree.targetId === "local" &&
        tree.status === "ready" &&
        names.has(tree.repoId),
    )
    .map((tree) => {
      const label =
        [names.get(tree.repoId), tree.branch || tree.name]
          .filter(Boolean)
          .join(" · ") || tree.path;
      counts.set(label, (counts.get(label) ?? 0) + 1);
      return { ...tree, label };
    });
  return ready.map((tree) =>
    counts.get(tree.label) === 1
      ? tree
      : { ...tree, label: tree.label + " · " + tree.path },
  );
}
