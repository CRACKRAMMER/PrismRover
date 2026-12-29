import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCitedFileHref } from "./workspacePathResolver";
import {
  createSoftwareKeyboardTracker,
  type KeyboardWindowLike,
} from "./softwareKeyboard";
import { LocalDrafts } from "@/store/persistent";

describe("resolveCitedFileHref", () => {
  const roots = [
    { id: "wt_main", path: "/home/dev/repo", isPrimary: true },
    { id: "wt_linked", path: "/home/dev/shared-lib", isLinkedFolder: true },
    { id: "wt_other", path: "/home/dev/repo-wt-feat" },
  ];

  it("resolves leading ./, #L lines, :line:col suffixes, and file:// URLs", () => {
    expect(resolveCitedFileHref("./src/app.ts:42:5", roots)).toEqual({
      relativePath: "src/app.ts",
      line: 42,
    });
    expect(resolveCitedFileHref("src/app.ts#L18-L25", roots)).toEqual({
      relativePath: "src/app.ts",
      line: 18,
    });
    expect(
      resolveCitedFileHref("file:///home/dev/repo/src/main.rs#L99", roots),
    ).toEqual({
      relativePath: "src/main.rs",
      line: 99,
      folderId: undefined,
      worktreeId: undefined,
    });
  });

  it("resolves linked folders and sibling worktrees while rejecting traversal", () => {
    expect(
      resolveCitedFileHref("/home/dev/shared-lib/index.ts:7", roots),
    ).toEqual({
      relativePath: "index.ts",
      line: 7,
      folderId: "wt_linked",
      worktreeId: undefined,
    });
    expect(
      resolveCitedFileHref("/home/dev/repo-wt-feat/README.md", roots),
    ).toEqual({
      relativePath: "README.md",
      line: undefined,
      folderId: undefined,
      worktreeId: "wt_other",
    });
    expect(resolveCitedFileHref("../etc/passwd", roots)).toBeNull();
    expect(resolveCitedFileHref("https://example.com/a.ts", roots)).toBeNull();
  });
});

describe("createSoftwareKeyboardTracker", () => {
  it("tracks viewport shrink when software keyboard opens on mobile", () => {
    const listeners: Array<() => void> = [];
    const viewport = {
      width: 390,
      height: 844,
      scale: 1,
      addEventListener: (_t: string, fn: () => void) => {
        listeners.push(fn);
      },
      removeEventListener: (_t: string, fn: () => void) => {
        const idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      },
    };
    const fakeWin: KeyboardWindowLike = {
      innerHeight: 844,
      visualViewport: viewport,
    };
    const tracker = createSoftwareKeyboardTracker(fakeWin, false);
    const unsub = tracker.subscribe(() => {});
    expect(tracker.isOpen()).toBe(false);

    viewport.height = 500;
    for (const fn of listeners) fn();
    expect(tracker.isOpen()).toBe(true);

    viewport.height = 844;
    for (const fn of listeners) fn();
    expect(tracker.isOpen()).toBe(false);
    unsub();
  });
});

describe("LocalDrafts cross-tab storage sync", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("updates and removes cached entries when another tab mutates localStorage", () => {
    vi.stubGlobal("localStorage", {setItem() {}});
    const store = new LocalDrafts<{ text: string }>(
      "unit-sync",
      (v) => typeof v.text === "string",
    );
    store.set("draft-1", { text: "v1" });
    expect(store.get("draft-1")?.text).toBe("v1");

    const seen: Array<[string, string | undefined]> = [];
    const unsub = store.subscribe((k, val) => seen.push([k, val?.text]));

    store.applyExternalStorageChange(
      "prism.rover.v1.unit-sync.draft-1",
      JSON.stringify({ text: "v2-from-other-tab" }),
    );
    expect(store.get("draft-1")?.text).toBe("v2-from-other-tab");

    store.applyExternalStorageChange("prism.rover.v1.unit-sync.draft-1", null);
    expect(store.get("draft-1")).toBeUndefined();
    expect(seen).toEqual([
      ["draft-1", "v2-from-other-tab"],
      ["draft-1", undefined],
    ]);
    unsub();
  });
});
