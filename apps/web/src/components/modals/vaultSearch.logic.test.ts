import { expect, it } from "vitest";
import { excerptText, snippetParts } from "./vaultSearch.logic";
it("copies only search highlights without stripping literal brackets in titles and code", () => {
  expect(excerptText("[[Design]]", "[docs] 读[[笔记]] [[A+B]] [[")).toBe(
    "[[Design]]\n[docs] 读笔记 A+B [[",
  );
  expect(excerptText("Title only", "")).toBe("Title only");
  expect(snippetParts("[[<em>]][[two]]")).toEqual([
    { text: "<em>", matched: true },
    { text: "two", matched: true },
  ]);
});
