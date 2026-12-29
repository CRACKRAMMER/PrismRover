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

it("protects an unsaved memory draft against another window's save, deletion and clear", () => {
  let full = true;
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    setItem(key: string, value: string) {
      if (full) throw Error("quota");
      data.set(key, value);
    },
    getItem: data.get.bind(data),
    removeItem: data.delete.bind(data),
  });
  const drafts = new LocalDrafts<{ text: string }>(
    "test",
    (v) => typeof v.text === "string",
  );
  drafts.set("draft", { text: "unsaved" });
  const key = "prism.rover.v1.test.draft";
  const remote = JSON.stringify({ text: "remote" });
  for (const [k, v] of [
    [key, remote],
    [key, null],
    [null, null],
  ] as const) {
    drafts.applyExternalStorageChange(k, v);
    expect(drafts.get("draft")?.text).toBe("unsaved");
    expect(drafts.readLatest("draft")?.text).toBe("unsaved");
  }
  full = false;
  drafts.set("draft", { text: "written" });
  drafts.applyExternalStorageChange(key, remote);
  expect(drafts.get("draft")?.text).toBe("remote");
});
it("a local deletion does not resurrect an old unsent prompt when disk access fails", () => {
  const drafts = new LocalDrafts<{ text: string }>("test", () => true);
  const key = "prism.rover.v1.test.draft";
  vi.stubGlobal("localStorage", {
    getItem: () => JSON.stringify({ text: "stale" }),
    removeItem: () => {
      throw Error("denied");
    },
    length: 1,
    key: () => key,
  });
  expect(drafts.get("draft")?.text).toBe("stale");
  expect(drafts.delete("draft")).toBe(true);
  expect(drafts.get("draft")).toBeUndefined();
  expect(drafts.readLatest("draft")).toBeUndefined();
  drafts.applyExternalStorageChange(key, JSON.stringify({ text: "stale" }));
  expect(drafts.get("draft")).toBeUndefined();
  expect(drafts.storedKeys()).not.toContain("draft");
});

it("preserves the editor bookmark only while the stored document is unchanged", () => {
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    setItem: saved.set.bind(saved),
    getItem: saved.get.bind(saved),
  });
  const drafts = new LocalDrafts<{ doc: { text: string } }>(
    "bookmark",
    () => true,
  );
  const doc = { text: "selected" };
  drafts.set("a", { doc });
  expect(drafts.readLatest("a")?.doc).toBe(doc);
  saved.set(
    [...saved.keys()][0],
    JSON.stringify({ doc: { text: "replaced" } }),
  );
  expect(drafts.readLatest("a")?.doc).not.toBe(doc);
  expect(drafts.get("a")?.doc.text).toBe("replaced");
});

it("a corrupt replacement cannot resurrect the cached contents of a previous form version", () => {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: data.get.bind(data),
    setItem: data.set.bind(data),
  });
  const forms = new LocalDrafts<{text:string}>("forms", v=>typeof v.text === "string");
  const key="prism.rover.v1.forms.my-form";
  for(const raw of ["{broken","",JSON.stringify({newId:2})]){
    forms.set("my-form",{text:"only in the old version"});
    data.set(key,raw);
    expect(forms.readLatest("my-form")).toBeUndefined();
    expect(forms.get("my-form")).toBeUndefined();
    expect(data.get(key)).toBe(raw);
  }
});
