// Write one draft at a time. Never evict a different user's unsaved file to
// make room. The in-memory copy remains usable if storage is unavailable.
export class LocalDrafts<T extends object> extends Map<string, T> {
  constructor(
    private scope: string,
    private valid: (value: Partial<T>) => boolean,
  ) {
    super();
  }
  private id(key: string) {
    return "prism.rover.v1." + this.scope + "." + key;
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
