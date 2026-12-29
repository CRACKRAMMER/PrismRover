import { describe, it, expect } from "vitest";
import {
  chartSelection,
  reviewState,
  projectChart,
  emptyBook,
  filterOptions,
  importOptions,
  isQuery,
  parseBoard,
  parseBook,
  parseSelection,
  previewSelection,
  projectSources,
  queryTable,
  reportName,
  reportRequest,
  series,
  sqlKey,
} from "../../../../extensions/bi/board.logic";

const data = {
  columns: ["Channel", "Sales"],
  rows: [
    ["Online", 51],
    ["Store", 37],
  ],
};
const chart = {
  id: "c",
  title: "Sales",
  label: "Channel",
  value: "Sales",
  data,
};
const raw = {
  documentId: "id",
  revision: "v7",
  path: "sales.bihx",
  dirty: false,
  widgets: [chart],
};
const b = parseBoard(raw, raw.path);
describe("BI references and draft identity", () => {
  it("retains a concurrent draft hint without blocking the first board paint", () => {
    const dirty = { ...b, dirty: true };
    const hint = { documentId: "id", targetId: "c" };
    expect(reviewState(dirty, undefined, hint, false)).toBe("pending");
    expect(reviewState(dirty, hint, { ...hint }, true)).toBe("pending");
    expect(reviewState(dirty, hint, hint, true)).toBe("review");
    expect(reviewState(b, hint, hint, true)).toBe("stale");
    for (const stale of [
      { ...hint, documentId: "changed" },
      { ...hint, targetId: "other" },
      { ...hint, revision: "v9" },
    ]) {
      expect(reviewState(dirty, stale, stale, true)).toBe("stale");
    }
    expect(reviewState(dirty, hint, hint, false)).toBe("refresh");
  });
  it("shares only complete, reviewed axes. Dirty, partial and over-budget charts stay local", () => {
    const board = parseBoard(
      {
        ...raw,
        title: "Sales",
        widgets: [
          {
            ...chart,
            data: {
              columns: [...data.columns, "Private"],
              rows: [["Retail", 33, "hidden"]],
            },
          },
        ],
      },
      raw.path,
    );
    const current = board.charts[0];
    expect(projectChart(board, current)).toEqual({
      board: "Sales",
      title: "Sales",
      category: "Channel",
      measure: "Sales",
      revision: "v7",
      rows: [{ label: "Retail", value: 33 }],
    });
    expect(projectChart({ ...board, dirty: true }, current)).toBeUndefined();
    current.rows.push(["Row", null]);
    expect(projectChart(board, current)).toBeUndefined();
    current.rows = Array(101).fill(["A", 3]);
    expect(projectChart(board, current)).toBeUndefined();
    current.rows = Array(100).fill(["测".repeat(70), 3]);
    expect(projectChart(board, current)).toBeUndefined();
  });
  it("checks the original result before slicing a chart preview", () => {
    for (const sample of [
      { rows: Array(101).fill(["Retail", 41]) },
      { ...data, row_count: 250 },
      { ...data, truncated: true },
      { ...data, rows: [["a".repeat(700), 2]] },
      { ...data, rows: [[null, 2]] },
    ]) {
      const board = parseBoard(
        { ...raw, widgets: [{ ...chart, data: { ...data, ...sample } }] },
        raw.path,
      );
      expect(projectChart(board, board.charts[0])).toBeUndefined();
    }
  });
  it("pins exact chart, revision, source and immutable filters for review", () => {
    const filters = { channel: "online" };
    const target = parseSelection(chartSelection(b, b.charts[0], filters))!;
    filters.channel = "other";
    expect(target.filters).toEqual({ channel: "online" });
    expect(series(previewSelection(raw, target)!)).toEqual([
      { label: "Online", value: 51 },
      { label: "Store", value: 37 },
    ]);
    expect(
      previewSelection({ ...raw, revision: "v8" }, target),
    ).toBeUndefined();
    expect(
      previewSelection({ ...raw, documentId: "fork" }, target),
    ).toBeUndefined();
    expect(() =>
      previewSelection({ ...raw, path: "different.bihx" }, target),
    ).toThrow();
    expect(() =>
      parseBoard({ ...raw, widgets: [chart, chart] }, raw.path),
    ).toThrow();
    expect(
      parseSelection({ ...target, path: "../sales.bihx" }),
    ).toBeUndefined();
    expect(
      parseSelection({ ...target, filters: { secret: {} } }),
    ).toBeUndefined();
  });
  it("never reuses a query result in a different host, board or revision", () => {
    const key = sqlKey("A", "P", "W", b);
    for (const k of [
      sqlKey("B", "P", "W", b),
      sqlKey("A", "P", "X", b),
      sqlKey("A", "P", "W", { ...b, revision: "v8" }),
      sqlKey("A", "P", "W", { ...b, documentId: "other" }),
    ])
      expect(k).not.toBe(key);
    const v = { documentId: "id", revision: "v7", data };
    expect(queryTable(b, v).rows).toEqual(data.rows);
    expect(() => queryTable(b, { ...v, revision: "v1" })).toThrow();
    expect(() =>
      queryTable(b, { ...v, data: { ...data, rows: Array(51) } }),
    ).toThrow();
    expect(parseBook(emptyBook())).toEqual(emptyBook());
    expect(parseBook({ ...emptyBook(), active: 5 })).toBeUndefined();
    expect(
      parseBook({
        active: 1,
        pages: [{ id: 1, sql: "test", start: -1, end: 8 }],
      }),
    ).toBeUndefined();
    for (const s of [
      "DELETE x",
      "SELECT 1; DROP x",
      "SELECT 1;;",
      "WITH a AS (SELECT 1) DELETE FROM sales",
      "WITH a AS (DELETE FROM sales RETURNING *) SELECT * FROM a",
      "SELECT 1 INTO sales",
      "SELECT * FROM read_csv('x')",
      "SELECT 1 -- ignored",
      "WITH x AS (SELECT 1)",
      "SELECT 'oops",
      "SELECT '" + "图".repeat(6000) + "'",
      "SELECT 1\0",
    ])
      expect(isQuery(s)).toBe(false);
    expect(isQuery(" SELECT 1; ")).toBe(true);
    expect(isQuery("SELECT read_count, query FROM search")).toBe(true);
    expect(
      isQuery("WITH a AS (SELECT 'update' AS step) SELECT step FROM a;"),
    ).toBe(true);
    expect(isQuery('select sum(x) AS "delete" from sales')).toBe(true);
    expect(isQuery("SELECT 'it''s a -- note'")).toBe(true);
  });
  it("fails closed on unknown filters and export targets", () => {
    expect(filterOptions([{ id: "channel", default: {} }]).complete).toBe(
      false,
    );
    expect(filterOptions([{ id: "constructor", default: "x" }]).complete).toBe(
      false,
    );
    expect(filterOptions([{ id: "channel", default: 0 }]).defaults).toEqual({
      channel: 0,
    });
    for (const s of ["../x.html", "a:b.html", ".a.html", "a.js", "c\\d.html"])
      expect(reportName(s)).toBe(false);
    expect(
      reportRequest(b, { channel: "Store" }, "a.html").request.body,
    ).toMatchObject({
      mode: "snapshot",
      allow_pii: false,
      with_lineage: false,
      active_global_filters: { channel: "Store" },
    });
  });
  it("rejects ambiguous sheets and out-of-project sources", () => {
    expect(
      projectSources(["../a.csv", "a.tsv", "b.xlsx", "c.bihx", "/d.csv"]),
    ).toEqual(["a.tsv", "b.xlsx"]);
    const v = {
      filename: "b.xlsx",
      tables: [{ sheet_name: "Jan", table_name: "jan" }],
    };
    expect(importOptions("b.xlsx", v)[0].params).toEqual({ sheet_name: "Jan" });
    expect(() => importOptions("other.xlsx", v)).toThrow();
    expect(() => importOptions("b.xlsx", { ...v, tables: [{}] })).toThrow();
  });
});
