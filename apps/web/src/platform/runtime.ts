import type { ContextAttachment, ThreadEvent } from "@prism-rover/protocol";
import { ChartSharing } from "./ChartSharing";
import { ExtensionHost } from "@prism-rover/extension-host";
import type { Frame, Workbench } from "@prism-rover/extension-api";
import { platform } from "./index";
import { product, workspaceOf } from "./workspaces";
import modules from "./extensions";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { scopeOf, useDocuments } from "@/store/documents";
import { LocalDrafts } from "@/store/persistent";
import { claim } from "@/store/windowDrafts";
import { historyCursor } from "@/store/threadSnapshot.logic";

export type ConversationHistoryMessage = {
  role: "user" | "assistant";
  text: string;
};

export interface HostHistoryImportSupport {
  structuredHistoryImport: boolean;
}

const MAX_IMPORT_MESSAGES = 256;
const MAX_IMPORT_BYTES = 512 * 1024;

/**
 * Checks whether the current workspace/node explicitly advertises structured
 * conversation history import support (`thread.import`).
 *
 * Imported history uses thread.import. Never send it to thread.create,
 * which would silently discard the messages on earlier hosts.
 */
export function detectHostHistoryImportSupport(
  workspace?: { capabilities?: string[] },
  node?: { capabilities?: Record<string, unknown> },
): HostHistoryImportSupport {
  const wsCaps = workspace?.capabilities ?? [];
  const nodeCaps = node?.capabilities;
  const structuredHistoryImport =
    wsCaps.includes("structuredHistoryImport") ||
    wsCaps.includes("thread.import") ||
    nodeCaps?.structuredHistoryImport === true ||
    nodeCaps?.threadHistoryImport === true;
  return { structuredHistoryImport };
}

export function validateConversationHistory(
  messages: ConversationHistoryMessage[],
): void {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw Error("Cannot import conversation: history messages must be non-empty");
  }
  if (
    messages.length > MAX_IMPORT_MESSAGES ||
    messages[0]?.role !== "user" ||
    messages[messages.length - 1]?.role !== "assistant"
  ) {
    throw Error(
      `Invalid conversation history: expected a completed conversation of 1..${MAX_IMPORT_MESSAGES} messages starting with user and ending with assistant`,
    );
  }
  let totalBytes = 0;
  for (const m of messages) {
    if (
      !m ||
      (m.role !== "user" && m.role !== "assistant") ||
      typeof m.text !== "string" ||
      m.text.trim().length === 0
    ) {
      throw Error("Invalid conversation history message");
    }
    totalBytes += new TextEncoder().encode(m.text).byteLength;
    if (totalBytes > MAX_IMPORT_BYTES) {
      throw Error("Conversation history exceeds 512 KiB limit");
    }
  }
}

/**
 * Verifies that persisted host events match the exact imported message count,
 * role, text, and monotonic order before reporting import success.
 */
export function verifyImportedConversationEvents(
  expected: ConversationHistoryMessage[],
  events: ThreadEvent[],
): void {
  const messageEvents = events.filter(
    (ev) => ev.kind === "user_message" || ev.kind === "assistant_message",
  );
  if (messageEvents.length !== expected.length) {
    throw Error(
      `Conversation history import verification failed: expected ${expected.length} persisted message events, got ${messageEvents.length}`,
    );
  }
  let prevEventId: number | null = null;
  for (let i = 0; i < expected.length; i++) {
    const exp = expected[i];
    const actual = messageEvents[i];
    const expectedKind = exp.role === "user" ? "user_message" : "assistant_message";
    if (actual.kind !== expectedKind) {
      throw Error(
        `Conversation history import verification failed at index ${i}: expected ${expectedKind}, got ${actual.kind}`,
      );
    }
    const actualText =
      actual.payload && typeof actual.payload === "object"
        ? (actual.payload as Record<string, unknown>).text
        : undefined;
    if (actualText !== exp.text) {
      throw Error(
        `Conversation history import verification failed at index ${i}: message content mismatch`,
      );
    }
    if (typeof actual.eventId === "number" && actual.eventId > 0) {
      if (prevEventId !== null && actual.eventId <= prevEventId) {
        throw Error(
          `Conversation history import verification failed at index ${i}: non-monotonic eventId order (${actual.eventId} <= ${prevEventId})`,
        );
      }
      prevEventId = actual.eventId;
    }
  }
}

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
    roleId: s.activeThreadId ? s.threads.find(t=>t.id===s.activeThreadId)?.roleId ?? "" : undefined,
    path: docs.tabs.find(
      (t) =>
        t.scope === scopeOf(s) &&
        t.id === docs.active &&
        t.kind === "file" &&
        !t.local && !t.folderId && !t.continuationRevision,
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
      store.getState().transport !== s.transport ||
      store.getState().access !== s.access
    )
      throw Error("Workspace changed");
  }
  function canAccessState() {
    const active = store.getState();
    return !!current.workspace && !current.workspace.remote && !current.readOnly &&
      active.access === "control" && scopeOf(active) === scope &&
      active.transport === s.transport &&
      active.nodes.some(n => n.id === current.workspace?.hostId && n.kind === "local");
  }
  const api: Workbench = {
    ...current,
    ChartSharing: owner === "bi" && current.workspace && !current.workspace.remote && !current.readOnly
      ? ChartSharing : undefined,
    state: {
      keys() {
        if (!canAccessState()) return [];
        return settings.storedKeys().flatMap(raw => {
          try {
            const k = JSON.parse(raw);
            return Array.isArray(k) && typeof k[3] === "string" && key(k[3]) === raw ? [k[3]] : [];
          } catch { return []; }
        });
      },
      async claimWriter(k) {
        if (!canAccessState()) throw Error("Workspace changed");
        const lock = await claim("prism.rover.v1.extensions." + key(k));
        if (!canAccessState()) {
          lock?.release?.();
          throw Error("Workspace changed");
        }
        return lock;
      },
      // A storage event can be delayed until a background window wakes up.
      get: (k) => canAccessState() ? settings.readLatest(key(k)) : undefined,
      set(k, v) {
        if (!canAccessState()) throw Error("Workspace changed");
        if (v) settings.set(key(k), v);
        else settings.delete(key(k));
      },
    },
    async call<T>(id: string, args = {}, signal?: AbortSignal) {
      check();
      const { workspace } = current;
      if (!workspace || workspace.remote || current.readOnly || !id.startsWith(owner + "."))
        throw Error("Access denied");
      const checkThread = () => {
        check();
        if (store.getState().activeThreadId !== s.activeThreadId)
          throw Error("Conversation changed");
      };
      checkThread();
      signal?.throwIfAborted();
      const requestId = signal && Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2,"0")).join("");
      const nodeId = workspace.hostId;
      const abort = () => {
        if (requestId) void s.transport.call("extension.cancel", {requestId}, {nodeId, timeoutMs: 5000}).catch(()=>{});
      };
      signal?.addEventListener("abort", abort, {once:true});
      try {
        const res = await s.transport.call(
          "extension.call",
          { worktreeId: workspace.id, threadId: current.threadId, tool: id, args, requestId },
          { nodeId, timeoutMs: 370000 },
        );
        signal?.throwIfAborted();
        checkThread();
        return res as T;
      } finally {
        signal?.removeEventListener("abort", abort);
      }
    },
    open: (path, options) => {
      check();
      s.openFileInEditor(path);
      if (options?.refresh) {
        const tabs = useDocuments.getState();
        const target = tabs.tabs.find(t => t.id === tabs.active && t.kind === "file" &&
          t.scope === scopeOf(s) && t.path === path && !t.folderId && !t.local);
        if (target) tabs.patch(target.id, {refreshRequest: (target.refreshRequest ?? 0) + 1});
      }
    },
    browser: (url) => {
      check();
      s.openBrowser(url);
    },
    async importConversation(title, messages) {
      check();
      const parent = s.threads.find((t) => t.id === current.threadId);
      if (
        current.readOnly ||
        !current.workspace ||
        !parent ||
        !(parent.roleId ?? parent.provider).startsWith(owner + ".") ||
        store.getState().activeThreadId !== parent.id
      ) {
        throw Error("请先选择当前工作区的助手会话");
      }
      if (!Array.isArray(messages) || messages.length === 0) {
        throw Error("Cannot import conversation: history messages must be non-empty");
      }
      const activeNode = s.nodes.find((n) => n.id === s.activeNodeId) as
        | { capabilities?: Record<string, unknown> }
        | undefined;
      const support = detectHostHistoryImportSupport(current.workspace, activeNode);
      if (!support.structuredHistoryImport) {
        throw Error(
          "Host does not support structured conversation history import; refused to create an empty thread",
        );
      }
      validateConversationHistory(messages);
      const { thread } = await s.transport.call("thread.import", {
        worktreeId: current.workspace.id,
        repoId: current.workspace.projectId,
        title,
        provider: parent.provider,
        messages,
      });
      check();
      const events: ThreadEvent[] = [];
      const limit = Math.max(messages.length + 10, 64);
      let afterEventId: number | undefined = 0;
      while (afterEventId !== undefined) {
        check();
        const page = await s.transport.call("thread.events", {
          threadId: thread.id, afterEventId, limit,
        });
        events.push(...page.events);
        afterEventId = historyCursor(page, afterEventId, limit);
        if (events.length > limit) throw Error("Conversation changed during verification");
      }
      verifyImportedConversationEvents(messages, events);
      check();
      await s.refreshAll();
      if (store.getState().activeThreadId === parent.id) {
        await store.getState().selectThread(thread.id);
      }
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
  if (!view?.discard) throw Error("Document provider unavailable");
  await view.discard(workbench(host.owner(view.id)), path, draft);
}
export async function runCommand(id: string) {
  try {
    await host.execute(id, workbench(host.owner(id)));
  } catch (e) {
    store.getState().showToast(String(e), "error");
  }
}
