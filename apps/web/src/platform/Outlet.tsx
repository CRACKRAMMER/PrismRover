import {
  Component,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { Editor, Location, State } from "@prism-rover/extension-api";
import { host, frame, workbench, runCommand } from "./runtime";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { fileDrafts, scopeOf, useDocuments, type DocumentTab } from "@/store/documents";

class Boundary extends Component<{ children: ReactNode; id: string }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <small role="alert">{this.props.id} · Extension unavailable</small>
    ) : (
      this.props.children
    );
  }
}
export function Outlet({
  at,
  editor,
  event,
  children,
}: {
  at: Location;
  editor?: Editor;
  event?: unknown;
  children?: ReactNode;
}) {
  useSyncExternalStore(host.subscribe, host.snapshot);
  store((s) =>
    JSON.stringify([
      s.activeNodeId,
      s.activeWorktreeId,
      s.activeThreadId,
      s.threads.find(t=>t.id===s.activeThreadId)?.roleId,
      s.locale,
      s.access,
    ]),
  );
  useDocuments((s) => s.active);
  store((s) => s.worktrees.find((w) => w.id === s.activeWorktreeId));
  const f = frame();
  if (editor) f.path = editor.path;
  const views = host.contributions(at, f).filter(v =>
    at !== "reference" || (typeof event === "object" && event && "key" in event &&
      typeof event.key === "string" && event.key.startsWith(host.owner(v.id) + ".")));

  if (!views.length) return children ?? null;
  return (
    <>
      {views.map((v) => (
        <Boundary
          id={v.id}
          key={JSON.stringify([
            v.id,
            f.workspace?.hostId,
            f.workspace?.id,
            editor?.path,
          ])}
        >
          <v.component
            api={{ ...workbench(host.owner(v.id)), ...f }}
            editor={editor}
            event={event}
          />
        </Boundary>
      ))}
    </>
  );
}
export function ExtensionEvents() {
  useEffect(() => {
    function press(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.repeat ||
        e.isComposing || e.keyCode === 229 || e.getModifierState?.("AltGraph") ||
        document.querySelector("dialog[open],[aria-modal=true],.composer-options,.runtime-menu,[role=menu]") ||
        (e.target instanceof Element && e.target.closest("input,textarea,[contenteditable=true],[role=textbox],select,.xterm,[data-pty-panel],[data-browser-preview],.cm-editor,.monaco-editor")) ||
        !(e.ctrlKey || e.metaKey)
      )
        return;
      const chord =
        "Mod+" +
        (e.shiftKey ? "Shift+" : "") +
        (e.altKey ? "Alt+" : "") +
        e.key.toUpperCase();
      const c = host.catalog().find((c) => c.shortcut === chord);
      if (c) {
        e.preventDefault();
        void runCommand(c.id);
      }
    }
    window.addEventListener("keydown", press);
    return () => window.removeEventListener("keydown", press);
  }, []);
  return null;
}
export function ExtensionDocument({
  tab,
  children,
}: {
  tab: DocumentTab;
  children: ReactNode;
}) {
  const [menu, show] = useState(false);
  const [ready, set] = useState(false);
  const saveHandler = useRef<Parameters<Editor["onSave"]>[0]>(undefined);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const changes = useRef(new Set<Parameters<Editor["onChange"]>[0]>());
  const patch = useDocuments((s) => s.patch);
  const transport = store((s) => s.transport);
  useEffect(() => {
    if (tab.local) return;
    host.fire("onFileType:" + tab.path.split(".").pop()?.toLowerCase());
    set(true);
    const notify = () => changes.current.forEach((f) => f());
    const bc =
      typeof BroadcastChannel !== "undefined"
        ? new BroadcastChannel("document:" + tab.id)
        : null;
    if (bc) bc.onmessage = notify;
    const unsub = transport.on("fs.changed", (data, meta) => {
      if (
        tab.scope === JSON.stringify([meta.nodeId, data.worktreeId]) &&
        data.paths.includes(tab.path)
      )
        notify();
    });
    const offDraft = transport.on("extension.documentChanged", (data, meta) => {
      if (tab.scope !== JSON.stringify([meta.nodeId, data.worktreeId]) || data.path !== tab.path)
        return;
      const { documentId, targetId, revision } = data;
      changes.current.forEach(f => f({ documentId, targetId, revision }));
    });
    return () => {
      offDraft();
      bc?.close();
      unsub();
    };
  }, [tab.id, tab.local, tab.path, tab.scope, transport]);
  // Each callback holds the exact draft it read. Late callbacks can never
  // erase newer edits, including edits from another window.
  let expected = store.getState().access === "control" ? fileDrafts.get(tab.id) : undefined;
  const draft = expected?.extension;
  const canChange = () => mounted.current && fileDrafts.get(tab.id) === expected &&
    scopeOf(store.getState()) === tab.scope && store.getState().access === "control" &&
    store.getState().transport === transport && useDocuments.getState().tabs.some(t => t.id === tab.id);
  const editor: Editor = {
    path: tab.path,
    refreshRequest: tab.refreshRequest,
    draft,
    dirty: !!draft,
    saving: !!tab.saving,
    change(value?: State) {
      if (!canChange()) throw Error("Document changed. Reopen to compare drafts.");
      if (value)
        fileDrafts.set(tab.id, { content: "", original: "", extension: value });
      else fileDrafts.delete(tab.id);
      expected = fileDrafts.get(tab.id);
      patch(tab.id, { dirty: !!value });
    },
    onSave(fn) {
      saveHandler.current = fn;
      return () => {
        if (saveHandler.current === fn) saveHandler.current = undefined;
      };
    },
    onChange(fn) {
      changes.current.add(fn);
      return () => {
        changes.current.delete(fn);
      };
    },
    async save(as) {
      if (
        !saveHandler.current ||
        !canChange() ||
        useDocuments.getState().tabs.find((t) => t.id === tab.id)?.saving
      )
        return;
      patch(tab.id, { saving: true });
      try {
        const before = fileDrafts.get(tab.id);
        await saveHandler.current(as);
        if (!as && canChange() && fileDrafts.get(tab.id) === before) editor.change();
        if (typeof BroadcastChannel !== "undefined") {
          const bc = new BroadcastChannel("document:" + tab.id);
          bc.postMessage("changed");
          bc.close();
        }
      } catch (e) {
        store.getState().showToast(String(e), "error");
      } finally {
        patch(tab.id, { saving: false });
      }
    },
  };
  const custom =
    ready &&
    host.contributions("editor", { ...frame(), path: tab.path }).length > 0;
  useEffect(() => {
    if (!custom) return;
    if (draft && !tab.dirty) patch(tab.id, { dirty: true });
    const save = (e: KeyboardEvent) => {
      if (
        !e.defaultPrevented && !e.isComposing && !e.repeat && e.keyCode !== 229 && !e.shiftKey && !e.altKey &&
        !document.querySelector("dialog[open],[aria-modal=true],.runtime-menu,[role=menu]") &&
        e.target instanceof Element && e.target.closest("[data-extension-doc]")?.getAttribute("data-extension-doc") === tab.id &&
        useDocuments.getState().active === tab.id &&
        (e.metaKey || e.ctrlKey) &&
        e.key.toLowerCase() === "s"
      ) {
        e.preventDefault();
        void editor.save();
      }
    };
    window.addEventListener("keydown", save);
    return () => window.removeEventListener("keydown", save);
  });
  if (tab.local) return children;
  if (!ready) return null;
  if (!custom) return children;
  return (
    <div
      data-extension-doc={tab.id}
      className="relative flex h-full min-h-0 flex-col"
      onContextMenu={(e) => {
        if (host.contributions("contextMenu", frame()).length) {
          e.preventDefault();
          show(true);
        }
      }}
      onClick={() => show(false)}
      onKeyDown={(e) => {
        if (e.key === "Escape") show(false);
      }}
    >
      {menu && (
        <div
          role="menu"
          className="absolute right-2 top-2 z-10 bg-[var(--bg-surface)] shadow-lg"
        >
          <Outlet at="contextMenu" editor={editor} />
        </div>
      )}
      <Outlet at="toolbar" editor={editor} />
      <Outlet at="editor" editor={editor} />
      <Outlet at="inspector" editor={editor} />
      <Outlet at="bottom" editor={editor} />
    </div>
  );
}
