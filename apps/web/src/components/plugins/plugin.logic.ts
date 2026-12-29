import { apiVersion } from "@prism-rover/extension-api";
import type {
  PluginPanel,
  PluginItem,
  PluginOpened,
} from "@prism-rover/protocol";
import { draftOwner } from "@/store/draftKeys.logic";
export const formMarker = "window-plugin-v1";
export type Values = Record<string, string>;
export type PluginTab = {
  id: string;
  digest: string;
  command: string;
  temporary: boolean;
};
export const pluginKey = (
  scope: string,
  thread: string | undefined,
  entry: PluginTab,
) =>
  JSON.stringify([
    "plugin",
    scope,
    thread,
    entry.id,
    entry.command,
    entry.digest,
  ]);
export function renderTemplate(panel: PluginPanel, values: Values) {
  if (!panel.template) return "";
  const data = new Map<string, string>();
  for (const f of panel.fields) {
    const value = values[f.id];
    if (
      typeof value !== "string" ||
      !value.trim() ||
      value.length > 2048 ||
      (f.kind === "choice" && !f.options.includes(value))
    )
      return "";
    data.set(f.id, value.trim());
  }
  let length = 0;
  const result = panel.template.replace(/\{\{([a-z0-9-]+)\}\}/g, (_, id) => {
    const value = data.get(id);
    length += value?.length ?? Infinity;
    return length > 8192 ? "" : value!;
  });
  return length <= 8192 && result.length <= 8192 ? result : "";
}
export function suggested(item: PluginItem, path?: string) {
  const ext = path?.split(".").at(-1)?.toLowerCase();
  return (
    !item.enabled &&
    item.project !== false &&
    !!ext &&
    !!path?.includes(".") &&
    item.summary.manifest.activationEvents.includes("file:" + ext)
  );
}
// A lease response is a wire value. Fail closed on stale/incompatible hosts
// before an unknown capability can turn into a visible transfer action.
export function compatibleView(view: PluginOpened): boolean {
  const { panel, permissions } = view;
  return (
    view.apiVersion === apiVersion &&
    typeof view.lease === "string" &&
    !!view.lease.trim() &&
    (view.kind === "declarative" || view.kind === "isolated") &&
    Array.isArray(permissions) &&
    permissions.every(
      (p) => p?.id === "draft.insert" || p?.id === "workflow.template",
    ) &&
    typeof panel?.title === "string" &&
    typeof panel.description === "string" &&
    (panel.template === null || typeof panel.template === "string") &&
    Array.isArray(panel.fields) &&
    panel.fields.every(
      (f) =>
        typeof f?.id === "string" &&
        typeof f.label === "string" &&
        (f.kind === "text" || f.kind === "multiline" || f.kind === "choice") &&
        Array.isArray(f.options) &&
        f.options.every((opt) => typeof opt === "string"),
    )
  );
}

export function validRenewal(input: unknown): boolean {
  return (
    !!input &&
    typeof input === "object" &&
    "renewed" in input &&
    input.renewed === true &&
    Object.keys(input).length === 1
  );
}

export function currentReceipt(
  input: unknown,
  instance: string,
  seq: number,
): boolean {
  if (!input || typeof input !== "object") return false;
  const v = input as Record<string, unknown>;
  return (
    Object.keys(v).length === 4 &&
    v.api === apiVersion &&
    v.instance === instance &&
    v.type === "rendered" &&
    v.seq === seq &&
    Number.isSafeInteger(seq) &&
    seq > 0
  );
}

export function storedForm(key: string, scope: string, thread: string | null) {
  if (key.length > 4096) return;
  const owner = draftOwner(formMarker, key) ?? key;
  if (!owner.startsWith('["plugin",')) return;
  try {
    const value: unknown = JSON.parse(owner);
    if (!Array.isArray(value) || value.length !== 6) return;
    const [kind, workspace, chat, id, command, digest] = value;
    if (
      kind !== "plugin" ||
      workspace !== scope ||
      chat !== thread ||
      typeof id !== "string" ||
      !/^[a-z][a-z0-9-]{0,39}\.[a-z][a-z0-9-]{0,39}$/.test(id) ||
      typeof command !== "string" ||
      !command.startsWith(id + ".") ||
      !/^[a-z][a-z0-9-]{0,39}$/.test(command.slice(id.length + 1)) ||
      typeof digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(digest)
    )
      return;
    return { key, id, command, digest };
  } catch {
    return;
  }
}

// Several pickers may open on the same render. Share only pending reads. Even a
// completed response from the same workspace cannot stand in for a fresh read.
export function pendingCatalogReads<T>() {
  let pending = new WeakMap<object, Map<string, Promise<T>>>();
  return {
    invalidate() {
      pending = new WeakMap();
    },
    read(
      transport: object,
      host: string,
      tree: string | null,
      load: () => Promise<T>,
    ) {
      const key = JSON.stringify([host, tree]);
      const entries = pending.get(transport) ?? new Map<string, Promise<T>>();
      const active = entries.get(key);
      if (active) return active;
      pending.set(transport, entries);
      const current = load();
      entries.set(key, current);
      // Reopening the command palette later must get a fresh snapshot even
      // when a previous window is still waiting on its older reply.
      queueMicrotask(() => entries.delete(key));
      return current;
    },
  };
}

export function samePluginScope(a: PluginScope, b: PluginScope) {
  return (
    a.transport === b.transport &&
    !!a.activeNodeId &&
    a.activeNodeId === b.activeNodeId &&
    a.activeWorktreeId === b.activeWorktreeId &&
    a.access === "control" &&
    b.access === "control"
  );
}
type PluginScope = {
  transport: object;
  activeNodeId: string | null;
  activeWorktreeId: string | null;
  access: string;
};
