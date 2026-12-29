import { describe, it, expect } from "vitest";
import {
  emptyBook,
  parseBoard,
  sqlKey,
} from "../../../../extensions/bi/board.logic";
import {
  addQuery,
  diverged,
  filterKey,
  forkBookKey,
  readFilters,
  recoveryIndex,
  sameFilters,
  selectionKey,
} from "../../../../extensions/bi/drafts.logic";

const board = parseBoard(
  {
    path: "sales.bihx",
    title: "Sales",
    documentId: "sales",
    revision: "v2",
    dirty: false,
    widgets: [],
    filters: [
      { id: "region", options: ["South", "North"] },
      { id: "limit", options: [0, 1] },
      { id: "active", options: [true, false] },
      { id: "custom" },
    ],
  },
  "sales.bihx",
);

describe("local BI draft recovery", () => {
  it("lists only other drafts for the same document on the same host and project", () => {
    const current = sqlKey("H", "P", "W", board);
    const old = sqlKey("H", "P", "W", { ...board, revision: "v1" });
    const branch = forkBookKey(current, "a".repeat(32));
    const index = recoveryIndex(current, [
      "unrelated",
      "",
      "{}",
      "[]",
      current,
      old,
      branch,
      sqlKey("H", "P", "W", { ...board, path: "moved.bihx" }),
      sqlKey("H", "P", "W", { ...board, documentId: "copy" }),
      sqlKey("B", "P", "W", board),
      sqlKey("H", "P2", "W", board),
      sqlKey("H", "P", "W2", board),
      forkBookKey(current, "bogus"),
    ]);
    expect(index.map((x) => x.key)).toEqual([branch, old]);
    expect(index[0].branch).toBe("a".repeat(32));
  });
  it("copies a query without replacing current pages and validates divergent records", () => {
    const source = { id: 1, sql: "select 1", start: 2, end: 4 };
    const book = emptyBook();
    let restored = addQuery(book, source);
    expect(restored.pages).toEqual([book.pages[0], { ...source, id: 2 }]);
    expect(restored.active).toBe(2);
    expect(diverged(restored, book)).toBe(true);
    expect(diverged(restored, undefined)).toBe(true);
    expect(diverged(book, undefined)).toBe(false);
    expect(diverged(book, {})).toBe(true);
    expect(diverged(restored, { ...restored, active: 1 })).toBe(false);
    expect(
      diverged(restored, {
        ...restored,
        pages: [book.pages[0], { ...source, id: 2, sql: "SELECT 2" }],
      }),
    ).toBe(true);
    for (let i = 0; i < 6; i++) restored = addQuery(restored);
    expect(addQuery(restored, source)).toBe(restored);
  });
  it("restores valid filter inputs only, isolated by revision and document", () => {
    const filters = { region: "South", limit: 0, active: false, custom: "x" };
    expect(readFilters(board, filters)).toEqual(filters);
    expect(sameFilters(filters, { ...filters, region: "North" })).toBe(false);
    expect(
      sameFilters(filters, {
        active: false,
        region: "South",
        limit: 0,
        custom: "x",
      }),
    ).toBe(true);
    for (const bad of [
      { limit: "0" },
      { active: "false" },
      { region: "West" },
      { stale: 1 },
      { custom: "\u0000" },
      [],
      null,
    ]) {
      expect(readFilters(board, bad)).toBeUndefined();
    }
    expect(filterKey(board)).not.toBe(filterKey({ ...board, revision: "v3" }));
    expect(selectionKey(board)).not.toBe(
      selectionKey({ ...board, documentId: "copy" }),
    );
  });
});
