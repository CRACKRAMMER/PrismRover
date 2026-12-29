import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { belongsToFile, DocumentDrafts } from "./documentDrafts";

const id = JSON.stringify(["host", "checkout", "README.md"]);
const peer = JSON.stringify(["another", "checkout", "README.md"]);
const draft = (content: string) => ({
  content,
  original: "on disk",
  revision: "v1",
});
const storage = () => {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    key: (i: number) => Array.from(values.keys())[i] ?? null,
    setItem: values.set.bind(values),
    removeItem: values.delete.bind(values),
    getItem: (key: string) => values.get(key) ?? null,
  };
};
beforeEach(() => {
  vi.stubGlobal("localStorage", storage());
  vi.stubGlobal("sessionStorage", storage());
});
afterEach(() => vi.unstubAllGlobals());

it("cloned window preferences cannot inherit a live lease and each draft can be restored later", async () => {
  const held = new Set<string>();
  const claim = async (key: string) => {
    if (held.has(key)) return null;
    held.add(key);
    return {
      release: () => {
        held.delete(key);
      },
    };
  };
  const a = new DocumentDrafts(claim),
    b = new DocumentDrafts(claim);
  await Promise.all([a.open(id), a.open(id), b.open(id)]);
  a.set(id, draft("A"));
  b.set(id, draft("B"));
  expect(held.size).toBe(2);
  const other = b.key(id);
  expect(other).not.toBe(id);
  expect(belongsToFile(id, other)).toBe(true);
  expect(belongsToFile(peer, other)).toBe(false);
  expect(a.others(id)).toEqual([other]);
  expect(await a.select(id, other, () => true)).toBe(false);
  b.close(id);
  expect(await a.select(id, other, () => false)).toBe(false);
  expect(held.size).toBe(1);
  expect(await a.select(id, other, () => true)).toBe(true);
  expect(a.get(id)).toEqual(draft("B"));
  a.delete(id);
  expect(await a.select(id, id, () => true)).toBe(true);
  expect(a.get(id)).toEqual(draft("A"));
  a.close(id);
  expect(held.size).toBe(0);
});

it("without Web Locks, edits fork on a newer snapshot even before the storage event arrives", async () => {
  const a = new DocumentDrafts(async () => ({})),
    b = new DocumentDrafts(async () => ({}));
  await a.open(id);
  await b.open(id);
  a.set(id, draft("A"));
  b.set(id, draft("B"));
  expect(b.key(id)).not.toBe(id);
  expect(a.get(id)).toEqual(draft("A"));
  a.delete(id);
  b.close(id);
  await b.open(id);
  expect(b.get(id)).toEqual(draft("B"));
  expect(await b.select(id, peer, () => true)).toBe(false);
});

it("closing while a lease is pending does not revive a tab or consume its lock", async () => {
  const release = vi.fn();
  const a = new DocumentDrafts(async () => ({ release }));
  const opening = a.open(id);
  a.close(id);
  await opening;
  expect(release).toHaveBeenCalledTimes(1);
  expect(a.tryPersist(id, draft("copy"))).toBe(true);
  expect(a.tryPersist(id, draft("replace"))).toBe(false);
  expect(a.get(id)).toEqual(draft("copy"));
});

it("a storage write failure does not revert a newer in-memory draft on reopen", async () => {
  const a = new DocumentDrafts(async () => ({ release: () => {} }));
  await a.open(id);
  a.set(id, draft("first"));
  vi.stubGlobal("localStorage", {
    ...localStorage,
    setItem() {
      throw Error("full");
    },
  });
  a.set(id, draft("second"));
  a.close(id);
  await a.open(id);
  expect(a.get(id)).toEqual(draft("second"));
});

for (const locks of [true, false]) {
  it(
    "keeps unknown draft bytes intact on handover, edit and clear · locks " +
      locks,
    async () => {
      const key = "prism.rover.v1.files." + id;
      const future = JSON.stringify({
        future: 2,
        blocks: ["These are irreplaceable"],
      });
      localStorage.setItem(key, future);
      const held = new Set<string>();
      const a = new DocumentDrafts(async (key) => {
        if (!locks) return {};
        held.add(key);
        return {
          release() {
            held.delete(key);
          },
        };
      });
      expect(a.tryPersist(id, draft("restored"))).toBe(false);
      await a.open(id);
      expect(a.get(id)).toBeUndefined();
      a.set(id, draft("new note"));
      expect(a.get(id)).toEqual(draft("new note"));
      if (locks) expect([...held]).toEqual([a.key(id)]);
      expect(a.key(id)).not.toBe(id);
      expect(localStorage.getItem(key)).toBe(future);
      a.delete(id);
      a.close(id);
      expect(held.size).toBe(0);
      await a.open(id);
      a.delete(id);
      expect(localStorage.getItem(key)).toBe(future);
      a.close(id);
    },
  );
}
