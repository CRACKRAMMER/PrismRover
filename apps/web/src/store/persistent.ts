// Write one draft at a time. Never evict a different user's unsaved file to
// make room. The in-memory copy remains usable if storage is unavailable.
// Cross-tab `storage` listener prevents stale memory caches from overwriting
// changes saved in another tab/window (t3code regression #35010).
export class LocalDrafts<T extends object> extends Map<string, T> {
  private prefix: string;
  private listeners = new Set<(key: string, value: T | undefined) => void>();

  constructor(
    private scope: string,
    private valid: (value: Partial<T>) => boolean,
  ) {
    super();
    this.prefix = "prism.rover.v1." + this.scope + ".";
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("storage", this.onStorage);
    }
  }

  private onStorage = (event: StorageEvent) => {
    if (event.key === null) {
      super.clear();
      for (const fn of this.listeners) fn("*", undefined);
      return;
    }
    if (!event.key.startsWith(this.prefix)) return;
    const key = event.key.slice(this.prefix.length);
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
  applyExternalStorageChange(storageKey: string | null, newValue: string | null) {
    this.onStorage({ key: storageKey, newValue } as StorageEvent);
  }

  private id(key: string) {
    return this.prefix + key;
  }

  override get(key: string) {
    if (super.has(key)) return super.get(key);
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

  override set(key: string, value: T) {
    super.set(key, value);
    try {
      localStorage.setItem(this.id(key), JSON.stringify(value));
    } catch {
      this.warn();
    }
    return this;
  }

  override delete(key: string) {
    try {
      localStorage.removeItem(this.id(key));
    } catch {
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
