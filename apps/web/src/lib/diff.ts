import type { GitDiffHunk, GitDiffLine, GitFileDiff } from "@prism-rover/protocol";

/**
 * Minimal line-based diff (LCS) producing protocol-shaped `GitFileDiff` hunks.
 * Used by the mock daemon so every agent edit / editor save / rollback yields a
 * real, consistent unified diff.
 */

type Op = { t: "eq" | "add" | "del"; a?: number; b?: number; line: string };

function lcsOps(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ t: "eq", a: i, b: j, line: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ t: "del", a: i, line: a[i] });
      i++;
    } else {
      ops.push({ t: "add", b: j, line: b[j] });
      j++;
    }
  }
  while (i < n) ops.push({ t: "del", a: i, line: a[i++] });
  while (j < m) ops.push({ t: "add", b: j, line: b[j++] });
  return ops;
}

function splitLines(s: string | undefined): string[] {
  if (s === undefined || s === "") return [];
  const lines = s.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function languageOf(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    go: "go",
    ts: "typescript",
    tsx: "typescript",
    js: "javascript",
    json: "json",
    md: "markdown",
    yaml: "yaml",
    yml: "yaml",
    mod: "go",
    sh: "shell",
    rs: "rust",
    py: "python",
  };
  return map[ext] ?? "text";
}

export function diffFile(path: string, before: string | undefined, after: string | undefined, context = 3): GitFileDiff | null {
  if (before === after) return null;
  const a = splitLines(before);
  const b = splitLines(after);
  const ops = lcsOps(a, b);
  let additions = 0;
  let deletions = 0;
  for (const op of ops) {
    if (op.t === "add") additions++;
    else if (op.t === "del") deletions++;
  }
  if (additions === 0 && deletions === 0) return null;

  // Group ops into hunks with `context` lines around each change.
  const changeIdx = ops.map((op, idx) => (op.t === "eq" ? -1 : idx)).filter((x) => x >= 0);
  const ranges: Array<[number, number]> = [];
  for (const idx of changeIdx) {
    const start = Math.max(0, idx - context);
    const end = Math.min(ops.length - 1, idx + context);
    const last = ranges[ranges.length - 1];
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else ranges.push([start, end]);
  }

  const hunks: GitDiffHunk[] = ranges.map(([s, e]) => {
    const slice = ops.slice(s, e + 1);
    // Compute starting line numbers (1-based).
    let oldLine = 1;
    let newLine = 1;
    for (let k = 0; k < s; k++) {
      if (ops[k].t !== "add") oldLine++;
      if (ops[k].t !== "del") newLine++;
    }
    const oldStart = oldLine;
    const newStart = newLine;
    let oldCount = 0;
    let newCount = 0;
    const lines: GitDiffLine[] = [];
    for (const op of slice) {
      if (op.t === "eq") {
        lines.push({ type: "context", oldLine, newLine, content: op.line });
        oldLine++;
        newLine++;
        oldCount++;
        newCount++;
      } else if (op.t === "del") {
        lines.push({ type: "del", oldLine, content: op.line });
        oldLine++;
        oldCount++;
      } else {
        lines.push({ type: "add", newLine, content: op.line });
        newLine++;
        newCount++;
      }
    }
    const header = `@@ -${oldCount === 0 ? oldStart - 1 : oldStart},${oldCount} +${newCount === 0 ? newStart - 1 : newStart},${newCount} @@`;
    return { header, oldStart, oldCount, newStart, newCount, lines };
  });

  const status: GitFileDiff["status"] = before === undefined ? "added" : after === undefined ? "deleted" : "modified";
  const rawPatch = [
    `--- ${before === undefined ? "/dev/null" : "a/" + path}`,
    `+++ ${after === undefined ? "/dev/null" : "b/" + path}`,
    ...hunks.flatMap((h) => [
      h.header,
      ...h.lines.map((l) => (l.type === "add" ? "+" : l.type === "del" ? "-" : " ") + l.content),
    ]),
  ].join("\n");

  return { path, status, additions, deletions, language: languageOf(path), hunks, rawPatch };
}
