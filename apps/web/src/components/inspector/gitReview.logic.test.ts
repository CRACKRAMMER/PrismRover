import { describe, it, expect } from "vitest";
import type { GitStatusResult } from "@prism-rover/protocol";
import {
  canConfirmCommit,
  commitSnapshot,
  turnChangeLabel,
  indexPaths,
} from "./gitReview.logic";

describe("reviewed Git operations", () => {
  it("shows a localized reviewed turn once and keeps real descriptions", () => {
    expect(turnChangeLabel(7, "Turn 7", true)).toBe("第 7 轮更改");
    expect(turnChangeLabel(7, "  Turn 7:   ", false)).toBe("Turn 7 changes");
    expect(turnChangeLabel(7, "Turn 7: update title", false)).toBe(
      "Turn 7 changes · update title",
    );
    expect(turnChangeLabel(7, "Turn 70: earlier", false)).toBe(
      "Turn 7 changes · Turn 70: earlier",
    );
    expect(turnChangeLabel(7, "Turn 7 improvements", true)).toBe(
      "第 7 轮更改 · Turn 7 improvements",
    );
  });
  const file = {
    indexStatus: "R" as const,
    worktreeStatus: "" as const,
    staged: true,
    path: "path b",
    oldPath: "path a",
    additions: 0,
    deletions: 0,
  };
  const staged: GitStatusResult = {
    worktreeId: "w",
    branch: "main",
    headSha: "h",
    indexTree: "tree",
    clean: false,
    ahead: 0,
    behind: 0,
    files: [file],
  };
  const review = commitSnapshot(staged)!;
  const diff = {
    worktreeId: "w",
    staged: true,
    files: [],
    totalAdditions: 0,
    totalDeletions: 0,
    stagedSnapshot: review,
  };
  it("requires the exact branch, HEAD, index and worktree to match the shown patch", () => {
    expect(canConfirmCommit(review, staged, diff)).toBe(true);
    for (const key of [
      "worktreeId",
      "branch",
      "headSha",
      "indexTree",
    ] as const) {
      expect(
        canConfirmCommit(review, { ...staged, [key]: "changed" }, diff),
      ).toBe(false);
      expect(
        canConfirmCommit(review, staged, {
          ...diff,
          stagedSnapshot: { ...review, [key]: "x" },
        }),
      ).toBe(false);
    }
    expect(
      canConfirmCommit(review, staged, { ...diff, ignoreWhitespace: true }),
    ).toBe(false);
    expect(canConfirmCommit(review, staged, { ...diff, staged: false })).toBe(
      false,
    );
    expect(commitSnapshot({ ...staged, detached: true })).toBeUndefined();
    expect(
      commitSnapshot({ ...staged, files: [file, { ...file, conflict: "UU" }] }),
    ).toBeUndefined();
  });
  it("unstages both ends of a staged rename, without changing the source of a copy", () => {
    expect(indexPaths(file.path, file, true)).toEqual(["path a", "path b"]);
    expect(indexPaths(file.path, { ...file, indexStatus: "C" }, true)).toEqual([
      "path b",
    ]);
    expect(indexPaths(file.path, file, false)).toEqual(["path b"]);
  });
});
