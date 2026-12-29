// Write one draft at a time. Never evict a different user's unsaved file to
// make room. The in-memory copy remains usable if storage is unavailable.
// Cross-tab `storage` listener prevents stale memory caches from overwriting
// changes saved in another tab/window (t3code regression #35010).
export class LocalDrafts<T extends object> extends Map<string, T> {
  private prefix: string;
  private volatile = new Set<string>();
  private listeners = new Set<(key: string, value: T | undefined) => void>();

  constructor(
    private scope: string,
    private valid: (value: Partial<T>) => boolean,
  ) {
    super();
    this.prefix = "prism.rover.v1." + this.scope + ".";
    if (
      typeof window !== "undefined" &&
      typeof window.addEventListener === "function"
    ) {
      window.addEventListener("storage", this.onStorage);
    }
  }

  private onStorage = (event: StorageEvent) => {
    if (event.key === null) {
      // A different window cannot see drafts that only exist in this one.
      for (const key of super.keys()) {
        if (!this.volatile.has(key)) super.delete(key);
      }
      for (const fn of this.listeners) fn("*", undefined);
      return;
    }
    if (!event.key.startsWith(this.prefix)) return;
    const key = event.key.slice(this.prefix.length);
    if (this.volatile.has(key)) {
      if (super.has(key) || event.newValue !== null) return;
      // The failed local deletion is now confirmed by the other window.
      this.volatile.delete(key);
    }
    if (event.newValue === null) {
      super.delete(key);
      for (const fn of this.listeners) fn(key, undefined);
      return;
    }
    try {
      const data = JSON.parse(event.newValue);
      if (data && typeof data === "object" && this.valid(data)) {
        super.set(key, data as T);
        for (const fn of this.listeners) fn(key, data as T);
      }
    } catch {
      /* ignore corrupt cross-tab payload */
    }
  };

  subscribe(listener: (key: string, value: T | undefined) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Applies an external storage update (also used directly in unit tests). */
  applyExternalStorageChange(
    storageKey: string | null,
    newValue: string | null,
  ) {
    this.onStorage({ key: storageKey, newValue } as StorageEvent);
  }

  private id(key: string) {
    return this.prefix + key;
  }

  // Inspect identifiers first. Never deserialize other workspaces' contents
  // merely to build a recovery index for the current chat.
  storedKeys(): string[] {
    const keys = new Set(super.keys());
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key?.startsWith(this.prefix)) continue;
        const name = key.slice(this.prefix.length);
        if (!this.volatile.has(name)) keys.add(name);
      }
    } catch {
      /* use the in-memory drafts */
    }
    return [...keys];
  }

  // An unsupported future format is still a real draft. In particular,
  // a missing parsed value must never be used as proof the slot is free.
  occupied(key: string): boolean {
    if (this.volatile.has(key)) return super.has(key);
    try {
      return localStorage.getItem(this.id(key)) != null;
    } catch {
      return super.has(key);
    }
  }

  /** Re-read after acquiring a cross-window writer lock. A queued
   * storage event may not have invalidated this window's cache yet. */
  readLatest(key: string) {
    if (this.volatile.has(key)) return super.get(key);
    let raw: string | null;
    try {
      raw = localStorage.getItem(this.id(key));
    } catch {
      return super.get(key);
    }
    if (raw) {
      // Selection bookmarks are scoped to an immutable editor document.
      // Preserve that identity only when the durable bytes still match.
      const cached = super.get(key);
      if (cached && JSON.stringify(cached) === raw) return cached;
      try {
        const value = JSON.parse(raw);
        if (value && typeof value === "object" && this.valid(value)) {
          super.set(key, value);
          return value as T;
        }
      } catch {
        // A readable but invalid value supersedes any older cache entry.
      }
    }
    super.delete(key);
  }

  override get(key: string) {
    if (super.has(key) || this.volatile.has(key)) return super.get(key);
    try {
      const raw = localStorage.getItem(this.id(key));
      if (!raw) return;
      const data = JSON.parse(raw);
      if (data && typeof data === "object" && this.valid(data)) {
        super.set(key, data);
        return data as T;
      }
    } catch {
      return;
    }
  }

  /** Stash exchanges have no safe memory-only fallback. Commit both the
   * composer and its shelf in one localStorage write before updating React. */
  tryPersist(key: string, value: T): boolean {
    try {
      localStorage.setItem(this.id(key), JSON.stringify(value));
      this.volatile.delete(key);
      super.set(key, value);
      return true;
    } catch {
      this.warn();
      return false;
    }
  }

  override set(key: string, value: T) {
    super.set(key, value);
    try {
      localStorage.setItem(this.id(key), JSON.stringify(value));
      this.volatile.delete(key);
    } catch {
      this.volatile.add(key);
      this.warn();
    }
    return this;
  }

  override delete(key: string) {
    try {
      localStorage.removeItem(this.id(key));
      this.volatile.delete(key);
    } catch {
      this.volatile.add(key);
      this.warn();
    }
    return super.delete(key);
  }

  private warn() {
    if (typeof window !== "undefined")
      window.dispatchEvent(new Event("rover-storage-full"));
  }
}

export const preferred = new LocalDrafts<{
  agent: string;
  selection: { model?: string; profileId?: string; reasoningEffort?: string };
}>("preferences", (v) => typeof v.agent === "string" && !!v.selection);

export const preferenceKey = (host: string | null, repo?: string) =>
  JSON.stringify([host, repo]);

export function remember(
  host: string | null,
  repo: string | undefined,
  agent: string,
  model?: string,
  profileId?: string,
  reasoningEffort?: string,
) {
  if (host && repo)
    preferred.set(preferenceKey(host, repo), {
      agent,
      selection: { model, profileId, reasoningEffort },
    });
}
