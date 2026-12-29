import type { GitDiffLine, GitDiffHunk } from "@prism-rover/protocol";

interface SplitRow {
  left?: GitDiffLine;
  right?: GitDiffLine;
}

export function toSplitRows(lines: GitDiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (l.type === "context") {
      rows.push({ left: l, right: l });
      i++;
    } else if (l.type === "del") {
      const dels: GitDiffLine[] = [];
      const adds: GitDiffLine[] = [];
      while (i < lines.length && lines[i].type === "del") dels.push(lines[i++]);
      while (i < lines.length && lines[i].type === "add") adds.push(lines[i++]);
      const max = Math.max(dels.length, adds.length);
      for (let k = 0; k < max; k++)
        rows.push({ left: dels[k], right: adds[k] });
    } else if (l.type === "add") {
      rows.push({ right: l });
      i++;
    } else {
      i++;
    }
  }
  return rows;
}

export type LineHit = { index: number; start: number; end: number };
// Find lines in reading order. Side-by-side context appears in both
// columns, but is a single search result. Ignore hunk headers.
export function findPatchLines(
  hunks: readonly Pick<GitDiffHunk, "lines">[],
  query: string,
  split: boolean,
) {
  const matches = new Map<GitDiffLine, LineHit>();
  if (!query || query.length > 256) return matches;
  const pattern = new RegExp(
    query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    "iu",
  );
  const append = (line?: GitDiffLine) => {
    if (!line || line.type === "hunk" || matches.has(line)) return;
    const match = pattern.exec(line.content);
    if (match)
      matches.set(line, {
        index: matches.size,
        start: match.index,
        end: match.index + match[0].length,
      });
  };
  for (const h of hunks) {
    if (split) {
      for (const row of toSplitRows(h.lines)) {
        append(row.left);
        append(row.right);
      }
    } else h.lines.forEach(append);
  }
  return matches;
}
