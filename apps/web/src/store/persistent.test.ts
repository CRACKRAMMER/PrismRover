import { afterEach, expect, it, vi } from "vitest";
import { LocalDrafts, preferenceKey } from "./persistent";

afterEach(() => vi.unstubAllGlobals());
it("recovers an unsent draft after reload without leaking it to another host", () => {
  const store = new Map();
  vi.stubGlobal("localStorage", {
    setItem: store.set.bind(store),
    getItem: store.get.bind(store),
    removeItem: store.delete.bind(store),
  });
  const drafts = () =>
    new LocalDrafts<{ text: string }>(
      "test",
      (v) => typeof v.text === "string",
    );
  const a = preferenceKey("local", "repo");
  drafts().set(a, { text: "unsent" });
  expect(drafts().get(a)).toEqual({ text: "unsent" });
  expect(drafts().get(preferenceKey("remote", "repo"))).toBeUndefined();
  drafts().delete(a);
  expect(drafts().get(a)).toBeUndefined();
});
it("keeps edits in memory when storage is full", () => {
  vi.stubGlobal("localStorage", {
    setItem() {
      throw Error("full");
    },
  });
  const drafts = new LocalDrafts<{ text: string }>("test", () => true);
  drafts.set("file", { text: "work" });
  expect(drafts.get("file")?.text).toBe("work");
});
