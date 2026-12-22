import { describe, expect, it, beforeEach, vi } from "vitest";

vi.hoisted(() => {
  if (typeof globalThis.window === "undefined") {
    (globalThis as unknown as Record<string, unknown>).window = {
      location: { origin: "http://localhost:5173", protocol: "http:", host: "localhost:5173" },
      matchMedia: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }),
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  }
});

import {
  normalizeSearchFiles,
  useWorkbenchStore,
} from "./useWorkbenchStore";
import { useDocuments } from "./documents";

describe("normalizeSearchFiles", () => {
  it("normalizes object items, legacy string paths, and drops malformed values safely", () => {
    const out = normalizeSearchFiles([
      { path: "src/main.rs", size: 1024 },
      "README.md",
      { path: "" },
      null,
      undefined,
      42,
      { foo: "bar" },
      "  apps/web/src/App.tsx  ",
    ]);
    expect(out).toEqual([
      { path: "src/main.rs", size: 1024 },
      { path: "README.md" },
      { path: "apps/web/src/App.tsx" },
    ]);
    expect(normalizeSearchFiles(null)).toEqual([]);
  });
});

describe("explicit closable inspector tabs", () => {
  beforeEach(() => {
    useDocuments.setState({ tabs: [], active: null });
    useWorkbenchStore.setState({
      inspectorOpen: false,
      inspectorTab: "diff",
      openInspectorTabs: [],
      activeNodeId: "node_1",
      activeWorktreeId: "wt_1",
    });
  });

  it("starts with zero open tabs, opens explicitly, and auto-collapses when last tab closes", () => {
    const s = useWorkbenchStore.getState();
    expect(s.openInspectorTabs).toEqual([]);
    expect(s.inspectorOpen).toBe(false);

    s.openToolTab("diff");
    expect(useWorkbenchStore.getState().inspectorOpen).toBe(true);
    expect(useWorkbenchStore.getState().openInspectorTabs).toEqual(["diff"]);

    useWorkbenchStore.getState().openToolTab("racing");
    expect(useWorkbenchStore.getState().openInspectorTabs).toEqual([
      "diff",
      "racing",
    ]);
    expect(useWorkbenchStore.getState().inspectorTab).toBe("racing");

    useWorkbenchStore.getState().closeToolTab("racing");
    expect(useWorkbenchStore.getState().openInspectorTabs).toEqual(["diff"]);
    expect(useWorkbenchStore.getState().inspectorTab).toBe("diff");
    expect(useWorkbenchStore.getState().inspectorOpen).toBe(true);

    useWorkbenchStore.getState().closeToolTab("diff");
    expect(useWorkbenchStore.getState().openInspectorTabs).toEqual([]);
    expect(useWorkbenchStore.getState().inspectorOpen).toBe(false);
  });
});
