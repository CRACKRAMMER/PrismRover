import { expect, it } from "vitest";
import { findPatchLines } from "./patchFind.logic";
import type { GitDiffLine } from "@prism-rover/protocol";

it("orders edits by display mode, deduplicates shared context and treats metacharacters literally", () => {
  const types = [
    "hunk",
    "context",
    "del",
    "del",
    "add",
    "add",
    "context",
  ] as const;
  const lines = types.map(
    (type, i): GitDiffLine => ({ type, content: "行" + i + " [a.+] [a.+]" }),
  );
  const order = (split: boolean) =>
    [...findPatchLines([{ lines }], "[A.+]", split).keys()].map((l) =>
      lines.indexOf(l),
    );
  expect(order(false)).toEqual([1, 2, 3, 4, 5, 6]);
  expect(order(true)).toEqual([1, 2, 4, 3, 5, 6]);
  expect(findPatchLines([{ lines }], "", true).size).toBe(0);
  expect(findPatchLines([{ lines }], "[a.*]", false).size).toBe(0);
  expect(findPatchLines([{ lines }], "行1", true).get(lines[1])).toEqual({
    index: 0,
    start: 0,
    end: 2,
  });
});
