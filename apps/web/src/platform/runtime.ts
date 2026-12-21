import type { ContextAttachment } from "@prism-rover/protocol";
import { ExtensionHost } from "@prism-rover/extension-host";
import type { Frame, Workbench } from "@prism-rover/extension-api";
import { platform } from "./index";
import { product, workspaceOf } from "./workspaces";
import modules from "./extensions";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { scopeOf, useDocuments } from "@/store/documents";
import { LocalDrafts } from "@/store/persistent";

export const host = new ExtensionHost(
  platform.isMobileOS ? "mobile" : "desktop",
);
export const loadErrors: string[] = [];
for (const mod of modules)
  if (product.extensions.includes(mod.manifest.id)) {
    try {
      host.register(mod);
    } catch (error) {
      loadErrors.push(String(error));
    }
  }
host.fire("onStartup");
if (import.meta.hot) import.meta.hot.dispose(() => host.dispose());

export function frame(): Frame {
  const s = store.getState(),
    docs = useDocuments.getState();
  const w = s.worktrees.find((w) => w.id === s.activeWorktreeId);
  const node = s.nodes.find((n) => n.id === s.activeNodeId);
  return {
    workspace:
      w && workspaceOf(w, s.activeNodeId ?? "", node?.kind !== "local"),
    threadId: s.activeThreadId ?? undefined,
    path: docs.tabs.find(
      (t) =>
        t.scope === scopeOf(s) &&
        t.id === docs.active &&
        t.kind === "file" &&
        !t.local,
    )?.path,
    readOnly: s.access !== "control",
    surface: host.surface,
    language: s.locale,
  };
}
export function capture(workspaceId?: string, threadId?: string, attachments: ContextAttachment[] = []) {
  const f = frame();
  const references = attachments.filter(a => a.type === "extension").map(a => {
    if (!a.extension || !workspaceId || f.workspace?.id !== workspaceId)
      throw Error("Reference unavailable in this workspace");
    return a.extension;
  });
  if (f.workspace?.id !== workspaceId || !workspaceId) return;
  if (threadId && f.threadId !== threadId)
    throw Error("Active conversation changed");
  return host.capture({ ...f, threadId }, references);
}
const settings = new LocalDrafts<Record<string, unknown>>(
  "extensions",
  () => true,
);
export function workbench(owner: string): Workbench {
  const current = frame(),
    s = store.getState(),
    scope = scopeOf(s);
  const key = (k: string) =>
    JSON.stringify([product.productId, scope, owner, k]);
  function check() {
    if (
      scopeOf(store.getState()) !== scope ||
      store.getState().transport !== s.transport
    )
      throw Error("Workspace changed");
  }
  const api: Workbench = {
    ...current,
    state: {
      get: (k) => settings.get(key(k)),
      set: (k, v) => (v ? settings.set(key(k), v) : settings.delete(key(k))),
    },
    async call<T>(id: string, args = {}, signal?: AbortSignal) {
      check();
      if (!current.workspace || current.readOnly || !id.startsWith(owner + "."))
        throw Error("Access denied");
      signal?.throwIfAborted();
      const res = await s.transport.call(
        "extension.call",
        {
          worktreeId: current.workspace.id,
          threadId: current.threadId,
          tool: id,
          args,
        },
        { timeoutMs: 65000 },
      );
      signal?.throwIfAborted();
      check();
      return res as T;
    },
    open: (path) => {
      check();
      s.openFileInEditor(path);
    },
    browser: (url) => {
      check();
      s.openBrowser(url);
    },
    async importConversation(title,messages) {
      check();
      const parent=s.threads.find(t=>t.id===current.threadId);
      if(current.readOnly || !current.workspace || !parent || !(parent.roleId??parent.provider).startsWith(owner+".") || store.getState().activeThreadId!==parent.id) throw Error("请先选择当前工作区的助手会话");
      const {thread}=await s.transport.call("thread.create",{worktreeId:current.workspace.id,title,provider:parent.provider,roleId:parent.roleId,reasoningEffort:parent.reasoningEffort,profileId:parent.profileId,model:parent.model,policy:"auto",history:messages});
      check();
      await s.refreshAll();
      if(store.getState().activeThreadId===parent.id)await store.getState().selectThread(thread.id);
    },
    reference(key, label, value) {
      check();
      if (current.readOnly || !current.workspace || !key.startsWith(owner + ".") ||
          store.getState().activeThreadId !== s.activeThreadId)
        throw Error("Conversation changed or reference unavailable");
      const attachment: ContextAttachment = {
        type: "extension", label,
        extension: { key, workspaceId: current.workspace.id, value: structuredClone(value) },
      };
      const event = new CustomEvent("rover-compose", {
        cancelable: true, detail: { attachment },
      });
      if (window.dispatchEvent(event)) throw Error("No active composer");
    },
    compose(text, file) {
      check();
      if (
        current.readOnly ||
        store.getState().activeThreadId !== s.activeThreadId
      )
        throw Error("Conversation changed");
      const event = new CustomEvent("rover-compose", {
        cancelable: true,
        detail: { text, file },
      });
      if (window.dispatchEvent(event)) throw Error("No active composer");
    },
    async present(title, html, read) {
      check();
      const { present } = await import("./presentation");
      return present(title, html, async (query) => {
        check();
        return read(query);
      });
    },
    notify: (message, error) => s.showToast(message, error ? "error" : "info"),
    command: (id) => runCommand(id),
  };
  return api;
}
export async function discardExtension(
  path: string,
  draft: Record<string, unknown>,
) {
  const view = host.contributions("editor", { ...frame(), path })[0];
  if (!view) throw Error("Document provider unavailable");
  await view.discard?.(workbench(host.owner(view.id)), path, draft);
}
export async function runCommand(id: string) {
  try {
    await host.execute(id, workbench(host.owner(id)));
  } catch (e) {
    store.getState().showToast(String(e), "error");
  }
}
