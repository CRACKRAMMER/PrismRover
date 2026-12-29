import type { RpcResult, Worktree } from "@prism-rover/protocol";
export type JumpMode =
  | "file.open"
  | "project.search"
  | "workspace"
  | "branch"
  | "chat.unassigned";
export type Hit = RpcResult<"fs.searchText">["matches"][number];
export type Entry =
  | { kind: "file"; path: string; hit?: Hit }
  | { kind: "existing"; tree: Worktree; name: string; current: boolean }
  | { kind: "new"; name: string; repoId: string };
export function nextChoice(index: number, count: number, direction: number) {
  return count > 0 ? (index + count + direction) % count : 0;
}
export function treeChoices(
  all: Worktree[],
  names: Map<string, string>,
  currentId: string | null,
  filter: string,
  branch?: { repoId: string; names: string[]; allowNew: boolean },
): Entry[] {
  const tokens = filter.trim().toLowerCase().split(/\s+/);
  const matches = (s: string) =>
    tokens.every((token) => s.toLowerCase().includes(token));
  const choices: Entry[] = [];
  const open = new Set<string>();
  for (const w of all) {
    if (branch && branch.repoId !== w.repoId) continue;
    open.add(w.branch);
    if (w.status !== "ready") continue;
    const name = names.get(w.repoId) || w.name;
    if (matches([name, w.name, w.branch].join(" ")))
      choices.push({
        kind: "existing",
        name,
        tree: w,
        current: w.id === currentId,
      });
  }
  if (branch?.allowNew)
    for (const name of branch.names) {
      if (!open.has(name) && matches(name)) {
        choices.push({ kind: "new", name, repoId: branch.repoId });
        open.add(name);
        if (choices.length >= 200) break;
      }
    }
  return choices;
}

// Bound the mounted result list even for a very common query. Keep the
// cursor at the daemon; only retain recent, already displayed excerpts.
export type SearchWindow<T> = { items: T[]; omitted?: number };
export function appendSearchPage<T>(
  previous: SearchWindow<T> | undefined,
  rows: T[],
) {
  const cap = 200;
  const recent = previous?.items ?? [];
  const drop = Math.max(0, recent.length + rows.length - cap);
  return {
    items: [...recent, ...rows].slice(-cap),
    omitted: (previous?.omitted ?? 0) + drop,
    firstNew: Math.max(0, recent.length - drop),
  };
}
