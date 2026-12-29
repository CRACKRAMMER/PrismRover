import type {
  CommitReview,
  GitDiffResult,
  GitStatusResult,
  GitFileStatus,
} from "@prism-rover/protocol";

/** The daemon may supply just "Turn N" or prefix an actual change note. */
export function turnChangeLabel(turn: number, summary: string, zh: boolean) {
  const label = zh ? `第 ${turn} 轮更改` : `Turn ${turn} changes`;
  const text = summary.trim();
  const prefix = /^Turn (\d+)(?:\s*[:·]\s*|$)/i.exec(text);
  const detail =
    prefix && Number(prefix[1]) === turn ? text.slice(prefix[0].length) : text;
  return detail && detail !== label ? [label, detail].join(" · ") : label;
}

export type CommitSnapshot = CommitReview & { worktreeId: string };
export function reviewIdentity(snapshot: CommitSnapshot): CommitReview {
  const { branch, headSha, indexTree } = snapshot;
  return { branch, headSha, indexTree };
}
export type WorkspaceDiff = GitDiffResult & { stagedSnapshot?: CommitSnapshot };

export function commitSnapshot(s: GitStatusResult): CommitSnapshot | undefined {
  if (
    !s.indexTree ||
    !s.branch ||
    s.detached ||
    s.files.some((f) => f.conflict) ||
    !s.files.some((f) => f.staged)
  )
    return;
  const { worktreeId, branch, headSha, indexTree } = s;
  return { worktreeId, branch, headSha, indexTree };
}

export function sameSnapshot(a?: CommitSnapshot, b?: CommitSnapshot): boolean {
  return (
    !!a?.indexTree &&
    !!b &&
    a.worktreeId === b.worktreeId &&
    a.branch === b.branch &&
    a.headSha === b.headSha &&
    a.indexTree === b.indexTree
  );
}

export function canConfirmCommit(
  review: CommitSnapshot | undefined,
  status?: GitStatusResult,
  diff?: WorkspaceDiff,
) {
  return (
    !!status &&
    !!diff?.staged &&
    !diff.ignoreWhitespace &&
    sameSnapshot(review, commitSnapshot(status)) &&
    sameSnapshot(review, diff.stagedSnapshot)
  );
}

export function indexPaths(
  path: string,
  entry?: GitFileStatus,
  unstage = false,
): string[] {
  // A rename has two index entries. A copy must leave the source alone.
  const code = unstage ? entry?.indexStatus : entry?.worktreeStatus;
  return code === "R" && entry?.oldPath && entry.oldPath !== path
    ? [entry.oldPath, path]
    : [path];
}
