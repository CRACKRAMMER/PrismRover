import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  StarterDrafts,
  starterKey,
  keepScratch,
  scratchText,
} from "./starterDrafts";
import { ThreadDrafts } from "./threadDrafts";
import type { Lease } from "./windowDrafts";

const scope = JSON.stringify(["host", "thread"]);
const sibling = JSON.stringify(["other", "thread"]);
const storage = () => {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    key: (i: number) => Array.from(data.keys())[i] ?? null,
    setItem: data.set.bind(data),
    getItem: data.get.bind(data),
    removeItem: data.delete.bind(data),
  };
};
const prompt = (text: string) => ({
  text,
  attachments: [],
  mode: "execute" as const,
});
const createLock = () => {
  const held = new Set<string>();
  return async (key: string): Promise<Lease | null> => {
    if (held.has(key)) return null;
    held.add(key);
    return { release: () => held.delete(key) };
  };
};
beforeEach(() => {
  vi.stubGlobal("localStorage", storage());
  vi.stubGlobal("sessionStorage", storage());
});
afterEach(() => vi.unstubAllGlobals());

describe("chat drafts in multiple windows", () => {
  it("preserves a local editor when a WebView denies Web Locks access", async () => {
    vi.stubGlobal("navigator", {
      get locks() {
        throw Error("blocked");
      },
    });
    const drafts = new ThreadDrafts();
    await drafts.open(scope);
    drafts.set(scope, prompt("protected"));
    expect(drafts.get(scope)?.text).toBe("protected");
    drafts.close(scope);
    vi.stubGlobal("navigator", {
      locks: {
        request() {
          throw Error("blocked");
        },
      },
    });
    await drafts.open(scope);
    expect(drafts.get(scope)?.text).toBe("protected");
    drafts.close(scope);
  });

  it("does not acquire a competing lock when the editor remounts while opening", async () => {
    const lock = vi.fn(createLock());
    const drafts = new ThreadDrafts(lock);
    const first = drafts.open(scope);
    drafts.close(scope);
    const second = drafts.open(scope);
    await Promise.all([first, second]);
    expect(lock).toHaveBeenCalledTimes(1);
    expect(drafts.key(scope)).toBe(scope);
    drafts.close(scope);
  });

  it("offers unsent text separately, never an in-flight message or a reference from a competing window", async () => {
    const lock = createLock();
    const first = new ThreadDrafts(lock);
    const second = new ThreadDrafts(lock);
    await first.open(scope);
    for (const draft of [
      { ...prompt("pending"), submission: { id: "a", receiver: "one" } },
      prompt("read [[ref:a]]"),
      prompt("ask [[to:b]]"),
      { ...prompt("choose"), fanOut: [] },
      { ...prompt("pending"), editing: { id: "123" } },
      { ...prompt("plan"), mode: "plan" as const },
    ]) {
      first.set(scope, draft);
      await second.open(scope);
      expect(second.preview(scope)).toBeUndefined();
      second.close(scope);
    }
    first.set(scope, prompt("regular"));
    await second.open(scope);
    expect(second.preview(scope)?.text).toBe("regular");
    expect(second.get(scope)).toBeUndefined();
    second.set(scope, prompt("new text"));
    expect(second.preview(scope)).toBeUndefined();
    expect(first.get(scope)?.text).toBe("regular");
    first.close(scope);
    second.close(scope);
  });

  it("holds the same draft across navigation until an outstanding request finishes", async () => {
    const lock = createLock();
    const a = new ThreadDrafts(lock);
    const b = new ThreadDrafts(lock);
    const editor = a.retain(scope);
    await a.open(scope);
    a.set(scope, prompt("pending"));
    const settled = a.retain(scope);
    editor();
    await b.open(scope);
    expect(b.key(scope)).not.toBe(scope);
    expect(await b.select(scope, scope, () => true)).toBe(false);
    expect(a.tryPersist(scope, prompt("received"))).toBe(true);
    settled();
    expect(await b.select(scope, scope, () => true)).toBe(true);
    expect(b.get(scope)?.text).toBe("received");
    b.close(scope);
  });

  it("purge removes the entire matching shelf, keeping another host intact", async () => {
    const lock = createLock();
    const a = new ThreadDrafts(lock);
    const b = new ThreadDrafts(lock);
    await a.open(sibling);
    a.set(sibling, prompt("unrelated"));
    await a.open(scope);
    a.set(scope, prompt("A"));
    await b.open(scope);
    b.set(scope, prompt("B"));
    const other = b.key(scope);
    expect(other).not.toBe(scope);
    b.close(scope);
    expect(a.otherWindows(scope)).toMatchObject([{ label: "B" }]);
    expect(a.otherWindows(sibling)).toEqual([]);
    expect(await a.select(sibling, other, () => true)).toBe(false);
    a.removeAll(scope);
    expect(a.get(scope)).toBeUndefined();
    expect(a.otherWindows(scope)).toEqual([]);
    expect(a.get(sibling)?.text).toBe("unrelated");
    expect(localStorage.length).toBe(1);
    a.close(sibling);
  });

  it("forks before overwriting an external edit even without a Web Locks service", async () => {
    const a = new ThreadDrafts(async () => ({}));
    const b = new ThreadDrafts(async () => ({}));
    await a.open(scope);
    await b.open(scope);
    a.set(scope, prompt("A"));
    expect(b.tryPersist(scope, prompt("B"))).toBe(true);
    expect(b.key(scope)).not.toBe(scope);
    expect(a.get(scope)?.text).toBe("A");
    expect(b.get(scope)?.text).toBe("B");
    a.close(scope);
    b.close(scope);
  });
});

describe("starter drafts", () => {
  it("keeps two simultaneous projects and windows isolated until selection", async () => {
    const acquire = createLock();
    const a = new StarterDrafts(acquire),
      b = new StarterDrafts(acquire);
    await a.open(scope);
    a.set(scope, { text: "first", plan: true });
    await b.open(scope);
    expect(b.get(scope)).toBeUndefined();
    b.set(scope, { text: "second", plan: false });
    expect(a.otherWindows(scope)).toMatchObject([{ label: "second" }]);
    expect(a.otherWindows(sibling)).toEqual([]);
    const [slot] = a.otherWindows(scope);
    expect(await a.select(scope, slot.key, () => true)).toBe(false);
    b.close(scope);
    expect(await a.select(scope, slot.key, () => true)).toBe(true);
    expect(a.get(scope)?.text).toBe("second");
    expect(a.otherWindows(scope)).toMatchObject([{ label: "first" }]);
    a.close(scope);
  });
  it("rejects a stale transfer and retains the source if the destination is occupied or disk is full", async () => {
    const target = starterKey("Host", "wt");
    const drafts = new StarterDrafts(createLock());
    const leave = drafts.retain(target);
    keepScratch("Host", "preserve");
    await drafts.open(target);
    drafts.set(target, { text: "previous", plan: false });
    const assign = (active = true) =>
      drafts.assign("Host", "wt", "repo", "preserve", () => active);
    expect(await assign()).toBe("occupied");
    expect(drafts.get(target)?.text).toBe("previous");
    drafts.delete(target);
    expect(await assign(false)).toBe("stale");
    expect(scratchText("Host")).toBe("preserve");
    expect(scratchText("Other")).toBe("");
    vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => {
      throw Error("full");
    });
    expect(await assign()).toBe("failed");
    expect(scratchText("Host")).toBe("preserve");
    expect(await assign()).toBe("ok");
    expect(drafts.get(target)?.text).toBe("preserve");
    expect(scratchText("Host")).toBe("");
    leave();
  });
});
