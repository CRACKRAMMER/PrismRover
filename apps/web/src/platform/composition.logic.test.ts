import { expect, it } from "vitest";
import { parseBoard } from "../../../../extensions/bi/board.logic";
import {
  picksFor,
  sources,
  preview,
  request,
  staged,
} from "../../../../extensions/bi/composition.logic";
const path = "sales.bihx";
const target = { path, revision: "v1", documentId: "sales" };
const b = parseBoard(
  { ...target, dirty: false, widgets: [{ id: "sales" }, { id: "orders" }] },
  path,
);
const source = { path: "other.bihx", revision: "r2", documentId: "other" };
const pick = { source, widgetId: "total", targetId: "sales" };
it("restores only version pins, never another target, query, result, or duplicate replacement", () => {
  expect(
    sources(b, [
      path,
      "../bad.bihx",
      "./bad.bihx",
      "rows.csv",
      "v.bihx",
      "v.bihx",
    ]),
  ).toEqual(["v.bihx"]);
  expect(picksFor(b, [{ ...pick, sql: "x", rows: [1] }])).toEqual([pick]);
  for (const picks of [
    [pick, pick],
    [{ ...pick, targetId: "missing" }],
    [{ ...pick, source: target }],
    [
      pick,
      { ...pick, targetId: "orders", source: { ...source, revision: "r3" } },
    ],
  ]) {
    expect(picksFor(b, picks)).toEqual([]);
    expect(() => request(b, picks)).toThrow();
  }
  expect(() => request({ ...b, dirty: true }, [pick])).toThrow();
});
it("rejects misordered evidence and treats partial writes as incomplete", () => {
  const report = {
    proof: "a".repeat(64),
    ready: false,
    items: [{ pick, issue: "missing_field" }],
    destination: target,
  };
  expect(preview(b, [pick], report).ready).toBe(false);
  expect(() => preview(b, [pick], { ...report, ready: true })).toThrow();
  expect(() =>
    preview(b, [pick], { ...report, destination: source }),
  ).toThrow();
  expect(() => preview(b, [{ ...pick, targetId: "orders" }], report)).toThrow();
  const result = {
    destination: { ...target, revision: "v2" },
    staged: ["sales"],
    phase: "verified",
    complete: true,
  };
  expect(staged(b, [pick], result).verified).toBe(true);
  expect(staged(b, [pick], { ...result, staged: [] }).verified).toBe(false);
  expect(staged(b, [pick], { ...result, destination: target }).verified).toBe(
    false,
  );
  expect(() => staged(b, [pick], { ...result, staged: ["orders"] })).toThrow();
});
