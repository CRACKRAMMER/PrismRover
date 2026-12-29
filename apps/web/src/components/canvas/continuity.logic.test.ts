import { describe, it, expect } from "vitest";
import {
  draftSnapshot,
  renderDraft,
  sameAccess,
  reading,
  sharedFileDraft,
  unsafeSheetCells,
  cellLabel,
} from "./continuity.logic";
import type { DocumentTab } from "@/store/documents";
describe("continuation privacy", () => {
  it("shares changed cells in document order and never includes unrelated source bytes", () => {
    const edits = [
      ["0:1:1", "Q1"],
      ["2:3:27", "-12.5"],
    ];
    const draft = {
      content: "",
      original: "PRIVATE",
      revision: "r1",
      edits: { kind: "sheet" as const, data: edits as [string, string][] },
    };
    const snap = sharedFileDraft("book.xlsx", draft)!;
    expect(snap).toEqual({
      kind: "sheet",
      path: "book.xlsx",
      baseRevision: "r1",
      cells: edits,
    });
    expect(unsafeSheetCells(snap)).toBe(false);
    expect(cellLabel(edits[0][0], true)).toBe("表 1 · B2");
    expect(cellLabel(edits[1][0], false)).toBe("Sheet 3 · AB4");
    expect(sharedFileDraft("bad.md", draft)).toBeUndefined();
    expect(
      sharedFileDraft("book.xlsx", { ...draft, extension: {} }),
    ).toBeUndefined();
    expect(
      sharedFileDraft("book.xlsx", { ...draft, revision: undefined }),
    ).toBeUndefined();
  });
  it("keeps delimited formulas in preview only even after whitespace", () => {
    const snap = (value: string) =>
      unsafeSheetCells({
        kind: "sheet",
        path: "list.TSV",
        baseRevision: "r0",
        cells: [["0:0:1", value]],
      });
    for (const value of ["  =5", "+C4", "@SUM(23)", "-(3+2)", "\t＝3"])
      expect(snap(value)).toBe(true);
    for (const value of ["", "-42", "+2.5", "item"])
      expect(snap(value)).toBe(false);
  });
  it("retains duplicate attachment positions without labels, text, rich editor JSON or identifiers", () => {
    const snapshot = draftSnapshot({
      mode: "plan",
      text: "first[[ref:private_1]]🪐[[ref:private_1]]last",
      doc: { text: "private" },
      attachments: [
        {
          type: "grant",
          refId: "private_1",
          content: "private",
          label: "private",
        },
        { type: "image", label: "private" },
      ],
    })!;
    expect(JSON.stringify(snapshot)).not.toContain("private");
    expect(renderDraft(snapshot, false)).toBe(
      "first[Reattach here]🪐[Reattach here]last[Reattach here]",
    );
    expect(
      draftSnapshot({ mode: "plan", text: "[[ref:partial", attachments: [] }),
    ).toBeUndefined();
  });
  it("requires an exact grant, including scope after a host database reset", () => {
    const a = { epoch: 2, scopeId: "old", threadId: "t" };
    expect(sameAccess(a, { ...a })).toBe(true);
    expect(sameAccess(a, { ...a, scopeId: "new" })).toBe(false);
    expect(sameAccess(a, { ...a, epoch: 3 })).toBe(false);
    expect(sameAccess(a, { ...a, threadId: "other" })).toBe(false);
  });
  it("only carries supported tab references in scope, omits browser sessions and device files", () => {
    const file: DocumentTab = {
      kind: "file",
      id: "id",
      path: "test",
      scope: "a",
    };
    const tabs = reading(
      [
        file,
        file,
        { ...file, folderId: "dir", path: "private" },
        { ...file, scope: "b", path: "private" },
        { ...file, kind: "browser", url: "private" },
        { ...file, kind: "plan", threadId: "t", turn: 4 },
        { ...file, kind: "plan", threadId: "else", turn: 5 },
      ],
      ["files", "pty", "diff", "ports"],
      "a",
      "t",
      6,
    );
    expect(tabs).toEqual({
      kind: "reading",
      eventId: 6,
      tabs: [
        { kind: "files" },
        { kind: "terminal" },
        { kind: "changes" },
        { kind: "file", path: "test" },
        { kind: "plan", turn: 4 },
      ],
    });
  });
});
