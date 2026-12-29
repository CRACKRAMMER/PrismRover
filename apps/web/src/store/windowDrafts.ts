import { LocalDrafts } from "./persistent";
import { draftOwner } from "./draftKeys.logic";

function branch(id: string, marker: string) {
  const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  return JSON.stringify([marker, id, token]);
}

export function ownsDraft(marker: string, id: string, key: string) {
  return key === id || draftOwner(marker, key) === id;
}

// Web Locks guard the *draft*, never the repository. The daemon still
// checks expectedRevision on disk. A cloned tab may inherit sessionStorage
// but cannot inherit the live writer's lock.
export type Lease = { release?: () => void };
// Releasing a Web Lock completes asynchronously. A same-window reopen in
// the intervening microtask must not be mistaken for a different writer.
const releasing = new Map<string, Promise<void>>();
export async function claim(key: string): Promise<Lease | null> {
  let locks: LockManager;
  try {
    if (typeof navigator === "undefined" || !navigator.locks) return {};
    locks = navigator.locks;
  } catch {
    // A sandboxed WebView may expose navigator but deny its locks getter.
    return {};
  }
  const previous = releasing.get(key);
  if (previous) await previous;
  return new Promise<Lease | null>((resolve) => {
    const finished: Promise<void> = Promise.resolve()
      .then(() =>
        locks.request(key, { ifAvailable: true }, (lock) => {
          if (!lock) {
            resolve(null);
            return;
          }
          return new Promise<void>((unlock) => {
            resolve({
              release() {
                releasing.set(key, finished);
                unlock();
              },
            });
          });
        }),
      )
      .catch(() => {
        resolve({});
      })
      .finally(() => {
        if (releasing.get(key) === finished) releasing.delete(key);
      });
  });
}

export class UnknownDraftFormat extends Error {}
type Slot<T> = Lease & { key: string; draft?: T; competing?: string };
export class WindowDrafts<T extends object> {
  private users = new Map<string, number>();

  // A late submission receipt can outlive its composer. Keep the local draft
  // leased until both the editor and its pending submissions have left.
  retain(scope: string) {
    this.users.set(scope, (this.users.get(scope) ?? 0) + 1);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const left = (this.users.get(scope) ?? 1) - 1;
      if (left) this.users.set(scope, left);
      else {
        this.users.delete(scope);
        this.close(scope);
      }
    };
  }
  private slots = new Map<string, Slot<T>>();
  private opening = new Map<string, Promise<void>>();
  private closedWhileOpening = new Set<string>();
  private listeners = new Set<() => void>();

  constructor(
    protected data: LocalDrafts<T>,
    private marker: string,
    private preference: (id: string) => string,
    private acquire: (key: string) => Promise<Lease | null>,
    private unknown: "new-copy" | "block" = "new-copy",
  ) {
    this.data.subscribe((key) => {
      // Fallback for old webviews without Web Locks. Keep the editor's own
      // snapshot even if another writer changed the same key.
      for (const [id, slot] of this.slots) {
        if (!slot.release && (key === "*" || slot.key === key))
          this.forkOnChange(id, slot);
      }
      this.notify();
    });
  }
  private notify() {
    for (const fn of this.listeners) fn();
  }
  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private prefer(id: string, key: string) {
    try {
      if (key === id) sessionStorage.removeItem(this.preference(id));
      else sessionStorage.setItem(this.preference(id), key);
    } catch {
      /* still resumable from the draft picker */
    }
  }

  private forkOnChange(id: string, slot: Slot<T>) {
    if (slot.release) return;
    const latest = this.data.readLatest(slot.key);
    if (
      latest
        ? JSON.stringify(latest) === JSON.stringify(slot.draft)
        : !slot.draft && !this.data.occupied(slot.key)
    )
      return;
    slot.key = branch(id, this.marker);
    this.prefer(id, slot.key);
    if (slot.draft) this.data.set(slot.key, slot.draft);
  }

  // One lease per open tab, including inactive editors. Handle unmounts
  // during acquisition and StrictMode's repeated effect setup.
  open(id: string): Promise<void> {
    this.closedWhileOpening.delete(id);
    const pending = this.opening.get(id);
    if (pending) return pending;
    if (this.slots.has(id)) return Promise.resolve();
    let key = id;
    try {
      const candidate = sessionStorage.getItem(this.preference(id));
      if (
        candidate &&
        ownsDraft(this.marker, id, candidate) &&
        this.data.readLatest(candidate)
      )
        key = candidate;
    } catch {
      /* no session storage */
    }
    const run = async () => {
      let lease = await this.acquire(key);
      // Do not overwrite an unknown format. For an editable recovery copy
      // reserve its own key before handing the editor to the caller.
      const draft = lease ? this.data.readLatest(key) : undefined;
      if (lease && !draft && this.data.occupied(key)) {
        lease.release?.();
        if (this.unknown === "block") throw new UnknownDraftFormat();
        lease = null;
      }
      const competing = !lease ? key : undefined;
      if (!lease) {
        key = branch(id, this.marker);
        lease = await this.acquire(key);
      }
      if (this.closedWhileOpening.has(id)) {
        lease?.release?.();
        return;
      }
      if (!lease) throw Error("Cannot reserve a draft");
      this.slots.set(id, {
        ...lease,
        key,
        competing,
        draft,
      });
      this.prefer(id, key);
    };
    const task = run().finally(() => {
      this.opening.delete(id);
      this.closedWhileOpening.delete(id);
    });
    this.opening.set(id, task);
    return task;
  }
  close(id: string) {
    if (this.opening.has(id)) this.closedWhileOpening.add(id);
    const slot = this.slots.get(id);
    slot?.release?.();
    this.slots.delete(id);
  }
  key(id: string) {
    return this.slots.get(id)?.key ?? id;
  }
  others(id: string) {
    return this.data
      .storedKeys()
      .filter((k) => k !== this.key(id) && ownsDraft(this.marker, id, k))
      .sort();
  }

  // Only switch to another *idle* draft. The previous slot is retained.
  async select(id: string, key: string, allowed: () => boolean) {
    const before = this.slots.get(id);
    if (!before || before.key === key || !ownsDraft(this.marker, id, key))
      return false;
    const snapshot = before.draft;
    const lease = await this.acquire(key);
    if (!lease) return false;
    const draft = this.data.readLatest(key);
    if (
      !draft ||
      this.slots.get(id) !== before ||
      before.draft !== snapshot ||
      !allowed()
    ) {
      lease.release?.();
      return false;
    }
    before.release?.();
    this.slots.set(id, { ...lease, key, draft });
    this.prefer(id, key);
    return true;
  }

  get(id: string) {
    const slot = this.slots.get(id);
    return slot ? slot.draft : this.data.get(id);
  }
  has(id: string) {
    return !!this.get(id) || !!this.others(id).length;
  }
  protected tryNew(id: string, value: T) {
    return (
      !this.slots.has(id) &&
      !this.data.occupied(id) &&
      !this.has(id) &&
      this.data.tryPersist(id, value)
    );
  }

  // Commit both the shelf and composer before invalidating either view.
  protected tryReplace(id: string, value: T) {
    const slot = this.slots.get(id);
    if (!slot) return false;
    this.forkOnChange(id, slot);
    if (!this.data.tryPersist(slot.key, value)) return false;
    slot.competing = undefined;
    slot.draft = value;
    return true;
  }

  protected purge(id: string) {
    this.close(id);
    for (const key of this.data.storedKeys()) {
      if (ownsDraft(this.marker, id, key)) this.data.delete(key);
    }
    this.prefer(id, id);
  }

  protected competing(id: string) {
    const slot = this.slots.get(id);
    const key = slot?.competing;
    if (!key || slot.draft || !ownsDraft(this.marker, id, key)) return;
    return this.data.readLatest(key);
  }

  protected peek(id: string, key: string) {
    return ownsDraft(this.marker, id, key) ? this.data.get(key) : undefined;
  }
  set(id: string, value: T) {
    const slot = this.slots.get(id);
    if (!slot) return;
    this.forkOnChange(id, slot);
    slot.competing = undefined;
    slot.draft = value;
    this.data.set(slot.key, value);
  }
  delete(id: string) {
    const slot = this.slots.get(id);
    if (!slot) return;
    this.forkOnChange(id, slot);
    slot.competing = undefined;
    slot.draft = undefined;
    this.data.delete(slot.key);
  }
}
