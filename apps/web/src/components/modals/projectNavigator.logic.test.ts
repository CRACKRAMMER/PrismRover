import { expect, it } from "vitest";
import type { Worktree } from "@prism-rover/protocol";
import {
  treeChoices,
  nextChoice,
  appendSearchPage,
} from "./projectNavigator.logic";

const ready = (repoId: string, id: string, branch: string) =>
  ({ repoId, id, branch, name: branch, status: "ready" }) as Worktree;

it("filters projects by every term, reserves a busy branch, and only offers new trees to a controller", () => {
  const trees = [
    ready("A", "one", "main"),
    ready("B", "two", "main"),
    { ...ready("A", "busy", "locks"), status: "creating" } as Worktree,
  ];
  const names = new Map([
    ["A", "Sales report"],
    ["B", "Daily"],
  ]);
  const options = (allowNew: boolean) =>
    treeChoices(trees, names, "one", "", {
      repoId: "A",
      names: ["main", "locks", "new", "new"],
      allowNew,
    });
  expect(treeChoices(trees, names, "one", "MAIN   daily")).toMatchObject([
    { kind: "existing", name: "Daily", current: false },
  ]);
  expect(options(false)).toMatchObject([
    { kind: "existing", name: "Sales report", current: true },
  ]);
  expect(options(true)).toMatchObject([
    { kind: "existing", name: "Sales report", current: true },
    { kind: "new", name: "new", repoId: "A" },
  ]);
  expect(nextChoice(1, 2, 1)).toBe(0);
  expect(nextChoice(0, 2, -1)).toBe(1);
  expect(nextChoice(0, 0, -1)).toBe(0);
});

it("keeps a bounded window, advances past skipped pages and highlights the first new hit", () => {
  const rows = (base: number) => Array.from({ length: 50 }, (_, i) => base + i);
  let page = appendSearchPage(undefined, rows(0));
  for (let i = 1; i <= 35; i++) {
    page = appendSearchPage(page, rows(i * 50));
    expect(page.items.length).toBeLessThanOrEqual(200);
    expect(page.items[page.firstNew]).toBe(i * 50);
    expect(page.omitted).toBe(page.items[0]);
  }
  const skipped = appendSearchPage(page, []);
  expect(skipped.items).toEqual(page.items);
  expect(skipped.omitted).toBe(1600);
});
