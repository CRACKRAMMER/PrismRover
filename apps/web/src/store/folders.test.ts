import { expect, it } from "vitest";
import type { Worktree } from "@prism-rover/protocol";
import { linkedFolders, folderName } from "./folders";

it("shares project roots across worktrees, scopes session roots, and ignores indirect links", () => {
  const state = {
    worktrees: [
      { id: "main", repoId: "a" },
      { id: "feature", repoId: "a" },
      { id: "other", repoId: "b" },
    ] as Worktree[],
    folderTargets: ["docs", "notes", "nested"].map((id) => ({
      id,
      path: "/repo/" + id,
    })) as Worktree[],
    folderLinks: [
      { repoId: "a", targetId: "docs" },
      { repoId: "a", threadId: "one", targetId: "notes" },
      { repoId: "a", threadId: "one", targetId: "docs" },
      { repoId: "b", targetId: "nested" },
    ],
  };
  const names = (activeWorktreeId: string, activeThreadId: string | null) =>
    linkedFolders({ ...state, activeThreadId, activeWorktreeId }).map(
      folderName,
    );
  expect(names("main", "one")).toEqual(["docs", "notes"]);
  expect(names("main", "two")).toEqual(["docs"]);
  expect(names("feature", null)).toEqual(["docs"]);
  expect(names("other", null)).toEqual(["nested"]);
  expect(names("missing", null)).toEqual([]);
});
