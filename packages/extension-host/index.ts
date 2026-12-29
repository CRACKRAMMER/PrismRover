import {
  apiVersion,
  type Disposable,
  type Extension,
  type ExtensionContext,
  type Frame,
  type State,
  type View,
  type Workbench,
  type Surface,
} from "@prism-rover/extension-api";

import { checkedSelection, snapshot } from "./context.logic";

function compatible(version: string, range: string) {
  const valid = /^\d+\.\d+\.\d+$/;
  if (!valid.test(version)) return false;
  if (!range.startsWith("^")) return version === range;
  const min = range.slice(1);
  if (!valid.test(min)) return false;
  const [a, b, c] = version.split(".").map(Number),
    [x, y, z] = min.split(".").map(Number);
  return a === x && (b > y || (b === y && c >= z));
}
type RecordEntry = { ext: Extension; dispose?: Disposable; error?: string };
export class ExtensionHost {
  private entries = new Map<string, RecordEntry>();
  private commands = new Map<
    string,
    (api: Workbench) => void | Promise<void>
  >();
  private providers = new Map<string, (frame: Frame, references: readonly State[]) => State | undefined>();
  private views = new Map<string, View>();
  private listeners = new Set<() => void>();
  private version = 0;
  snapshot = () => this.version;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  private update() {
    this.version++;
    this.listeners.forEach((f) => f());
  }
  constructor(readonly surface: Surface) {}
  register(ext: Extension) {
    const m = ext.manifest;
    if (!/^[a-z][\w-]*(\.[a-z][\w-]*)*$/.test(m.id) || this.entries.has(m.id))
      throw Error("Invalid or duplicate extension " + m.id);
    if (
      !compatible(apiVersion, m.engines.rover) ||
      !compatible(m.version, m.version)
    )
      throw Error("Unsupported version " + m.id);
    if (
      [...this.entries.keys()].some(
        (k) => m.id.startsWith(k + ".") || k.startsWith(m.id + "."),
      )
    )
      throw Error("Overlapping namespaces");
    if (m.surfaces && !m.surfaces.includes(this.surface)) return;
    const seen = new Set<string>();
    for (const c of m.commands ?? []) {
      if (seen.has(c.id)) throw Error("Duplicate command " + c.id);
      seen.add(c.id);
      this.namespace(m.id, c.id);
      if (this.catalog().some((k) => k.id === c.id))
        throw Error("Duplicate command " + c.id);
    }
    const names = new Set<string>();
    for (const p of m.prompts ?? []) {
      if (
        !/^[a-z][a-z0-9-]{0,47}$/.test(p.name) ||
        p.name === "grill-me" ||
        !p.description.trim() ||
        !p.text.trim() ||
        p.text.length > 2048 ||
        !p.providers.length ||
        names.has(p.name)
      )
        throw Error("Invalid or duplicate prompt " + p.name);
      names.add(p.name);
      for (const provider of p.providers) this.namespace(m.id, provider);
    }
    this.entries.set(m.id, { ext });
    this.update();
  }
  private namespace(owner: string, id: string) {
    if (
      !id.startsWith(owner + ".") ||
      !/^([a-zA-Z][\w-]*\.)+[a-zA-Z][\w-]*$/.test(id)
    )
      throw Error("Invalid contribution " + id);
  }
  owner(id: string) {
    return (
      [...this.entries.keys()]
        .filter((k) => id.startsWith(k + "."))
        .sort((a, b) => b.length - a.length)[0] ?? ""
    );
  }
  catalog() {
    return [...this.entries.values()].flatMap(
      (r) => r.ext.manifest.commands ?? [],
    );
  }
  prompts(provider: string) {
    return [...this.entries.values()].flatMap((r) =>
      r.dispose
        ? (r.ext.manifest.prompts ?? []).filter((p) =>
            p.providers.includes(provider),
          )
        : [],
    );
  }
  diagnostics() {
    return [...this.entries].map(([id, r]) => ({
      id,
      active: !!r.dispose,
      error: r.error,
      version: r.ext.manifest.version,
    }));
  }
  activate(id: string, chain: string[] = []) {
    const entry = this.entries.get(id);
    if (!entry || chain.includes(id))
      throw Error("Missing or cyclic dependency " + id);
    if (entry.dispose) return;
    const stack: Disposable[] = [];
    const cleanup = (fn: Disposable) => {
      stack.push(fn);
      return fn;
    };
    const remove = () => {
      for (const fn of stack.splice(0).reverse())
        try {
          fn();
        } catch (e) {
          entry.error = String(e);
        }
    };
    const add = <T>(registry: Map<string, T>, key: string, value: T) => {
      this.namespace(id, key);
      if (registry.has(key)) throw Error("Duplicate contribution " + key);
      registry.set(key, value);
      return cleanup(() => {
        if (registry.get(key) === value) registry.delete(key);
      });
    };
    const view = (v: View) => {
      if (
        v.location === "editor" &&
        (!v.extensions?.length ||
          v.extensions.some(
            (s) =>
              !/^\.[a-z0-9-]+$/.test(s) ||
              [...this.views.values()].some((other) =>
                other.extensions?.includes(s),
              ),
          ))
      )
        throw Error("Invalid or duplicate editor");
      return add(this.views, v.id, v);
    };
    const ctx: ExtensionContext = {
      cleanup,
      commands: { register: (k, f) => add(this.commands, k, f) },
      context: { register: (k, f) => add(this.providers, k, f) },
      views: { register: view },
      documents: { registerEditor: (v) => view({ ...v, location: "editor" }) },
    };
    try {
      for (const [dep, range] of Object.entries(
        entry.ext.manifest.requires ?? {},
      )) {
        if (
          !compatible(this.entries.get(dep)?.ext.manifest.version ?? "", range)
        )
          throw Error("Dependency mismatch " + dep);
        this.activate(dep, [...chain, id]);
      }
      const dispose = entry.ext.activate(ctx);
      if (dispose) cleanup(dispose);
      entry.dispose = remove;
      entry.error = undefined;
    } catch (e) {
      remove();
      entry.error = String(e);
      throw e;
    } finally {
      this.update();
    }
  }
  fire(event: string) {
    for (const [id, r] of this.entries)
      if (
        !r.dispose &&
        !r.error &&
        r.ext.manifest.activationEvents.includes(event)
      ) {
        try {
          this.activate(id);
        } catch {
          /* available through diagnostics */
        }
      }
  }
  async execute(id: string, api: Workbench) {
    this.fire("onCommand:" + id);
    const run = this.commands.get(id);
    if (!run) throw Error("Command unavailable " + id);
    await run(api);
  }
  contributions(location: View["location"], frame: Frame) {
    return [...this.views.values()].filter((v) => {
      if (v.location !== location) return false;
      if (
        location === "editor" &&
        !v.extensions?.some((s) => frame.path?.toLowerCase().endsWith(s))
      )
        return false;
      try {
        return !v.when || v.when(frame);
      } catch {
        return false;
      }
    });
  }
  capture(frame: Frame, references: readonly { workspaceId: string; key: string; value: State }[] = []) {
    if (!references.length) return;
    const grouped = new Map<string, State[]>();
    for (const ref of references) {
      if (!frame.workspace || frame.readOnly || ref.workspaceId !== frame.workspace.id ||
          !this.providers.has(ref.key)) throw Error("Reference unavailable in this workspace");
      const items = grouped.get(ref.key) ?? [];
      const selected = snapshot(ref.value);
      if (!selected || typeof selected !== "object" || Array.isArray(selected)) {
        throw Error("Reference unavailable");
      }
      items.push(selected);
      grouped.set(ref.key, items);
    }
    if (!frame.workspace || frame.readOnly || !grouped.size) return;
    const values: Record<string, State> = {};
    // P1-28: Invoke ONLY explicitly referenced context providers; NEVER invoke unreferenced ambient providers.
    for (const [key, items] of grouped) {
      const provider = this.providers.get(key);
      if (!provider) throw Error("Reference unavailable in this workspace");
      // Keep a pristine comparison and do not lend another adapter the caller's
      // workspace, thread or mutable chip values.
      const data = provider(structuredClone(frame), structuredClone(items));
      values[key] = checkedSelection(data, items);
    }
    return snapshot({
      workspaceId: frame.workspace.id,
      threadId: frame.threadId,
      values,
    });
  }
  deactivate(id: string) {
    const r = this.entries.get(id);
    if (!r?.dispose) return;
    for (const [key, d] of this.entries)
      if (d.dispose && d.ext.manifest.requires?.[id]) this.deactivate(key);
    r.dispose();
    r.dispose = undefined;
    this.update();
  }
  unregister(id: string) {
    this.deactivate(id);
    this.entries.delete(id);
    this.update();
  }
  dispose() {
    for (const id of this.entries.keys()) this.unregister(id);
    this.listeners.clear();
  }
}
