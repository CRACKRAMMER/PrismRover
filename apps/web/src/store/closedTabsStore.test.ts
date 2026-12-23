import { beforeEach, describe, expect, it } from "vitest";
import { useClosedTabsStore } from "./closedTabsStore";

describe("closedTabsStore", () => {
  beforeEach(() => {
    useClosedTabsStore.setState({ byScope: {} });
  });

  it("pushes, deduplicates, and pops tool and document tabs LIFO per scope", () => {
    const store = useClosedTabsStore.getState();
    store.pushClosed("s1", { kind: "tool", tabId: "diff", closedAt: 1 });
    store.pushClosed("s1", {
      kind: "doc",
      tab: { id: "file:a", scope: "s1", kind: "file", path: "src/a.ts", line: 12 },
      closedAt: 2,
    });
    store.pushClosed("s2", { kind: "tool", tabId: "pty", closedAt: 3 });

    // Re-closing "diff" moves it to the top of s1 without duplicating
    store.pushClosed("s1", { kind: "tool", tabId: "diff", closedAt: 4 });
    expect(useClosedTabsStore.getState().byScope.s1).toHaveLength(2);
    expect(store.peekClosed("s1")).toMatchObject({ kind: "tool", tabId: "diff" });

    expect(store.popClosed("s1")).toMatchObject({ kind: "tool", tabId: "diff" });
    expect(store.popClosed("s1")).toMatchObject({
      kind: "doc",
      tab: { id: "file:a", path: "src/a.ts", line: 12 },
    });
    expect(store.popClosed("s1")).toBeUndefined();

    // s2 unaffected
    expect(store.popClosed("s2")).toMatchObject({ kind: "tool", tabId: "pty" });
  });

  it("caps closed tab stack to 15 entries per scope", () => {
    const store = useClosedTabsStore.getState();
    for (let i = 0; i < 20; i++) {
      store.pushClosed("cap", { kind: "tool", tabId: `t${i}`, closedAt: i });
    }
    expect(useClosedTabsStore.getState().byScope.cap).toHaveLength(15);
    expect(store.popClosed("cap")).toMatchObject({ kind: "tool", tabId: "t19" });
  });
});
