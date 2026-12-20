import { describe, it, expect } from "vitest";
import {
  address,
  decode,
  toBytes,
  preserveText,
  preflight,
  suggest,
  validCopy,
} from "../src/components/documents/formats";
import { useDocuments } from "../src/store/documents";

describe("workspace file boundary", () => {
  it("retains UTF-8 BOM, CRLF, leading zeros, delimiters and quotes", () => {
    const source = '\uFEFF001,"a,b"\r\n002,"x"\r\n';
    const original = new TextEncoder().encode(source);
    expect(toBytes(decode(original))).toEqual(original);
    expect(preserveText('001,"a,b"\n002,"y"\n', source)).toEqual(
      source.replace("x", "y"),
    );
  });
  it("round trips binary bytes and rejects oversized escaped payloads", () => {
    const original = new Uint8Array([0, 255, 0, 70, 128]);
    expect(toBytes(decode(original))).toEqual(original);
    expect(
      preflight({
        encoding: "utf-8",
        content: "\u0001".repeat(3 * 1024 * 1024),
        worktreeId: "w",
        path: "a.txt",
      }),
    ).toBe(false);
  });
  it("suggests the next sibling while preserving extension", () => {
    expect(
      suggest(
        "表格.v2.xlsx",
        ["表格.v2-副本.xlsx", "表格.v2-副本-2.xlsx"],
        true,
      ),
    ).toBe("表格.v2-副本-3.xlsx");
    expect(suggest(".gitignore", [], false)).toBe(".gitignore-copy");
    for (const bad of [
      "report.xlsx",
      "REPORT.XLSX",
      "foo.csv",
      "../test.xlsx",
      "dir\\file.xlsx",
      "",
    ]) {
      expect(validCopy(bad, "report.xlsx")).toBe(false);
    }
  });
  it("refuses unrelated schemes or app resources", () => {
    for (const raw of [
      "javascript:alert(1)",
      "data:text/html,test",
      "file:///tmp/a",
      "tauri://localhost",
      "http://example.org",
      "https://x:y@example.org",
      "https://tauri.localhost",
    ]) {
      expect(() => address(raw)).toThrow();
    }
    expect(address("localhost:4173/a")).toBe("http://localhost:4173/a");
    expect(address("example.org")).toBe("https://example.org/");
  });
  it("deduplicates tabs and prevents closing a pending save", () => {
    const docs = useDocuments.getState;
    const tab = {
      kind: "file",
      scope: "hostA",
      id: "a",
      path: "README.md",
    } as const;
    docs().open(tab);
    docs().patch("a", { dirty: true, saving: true });
    docs().open({ ...tab, line: 42 });
    docs().close("a");
    expect(docs().tabs).toEqual([
      { ...tab, line: 42, dirty: true, saving: true },
    ]);
    docs().patch("a", { saving: false });
    docs().close("a");
    expect(docs().active).toBeNull();
  });
});

import {
  resolveReference,
  mediaType,
} from "../src/components/documents/formats";
it("resolves workspace links without leaving the tree", () => {
  expect(resolveReference("docs/a.md", "../index%20file.md#intro")).toBe(
    "index file.md",
  );
  for (const link of [
    "../b",
    "%2Fusr/test",
    "file:///a",
    "//example.com",
    "..%5cb",
    "a%00b",
  ])
    expect(() => resolveReference("README.md", link)).toThrow();
  expect(mediaType("wav")).toBe("audio/wav");
  expect(mediaType("mp4")).toBe("video/mp4");
  expect(mediaType("html")).toBeUndefined();
});
