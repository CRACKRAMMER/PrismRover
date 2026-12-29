import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { FilePenLine, Redo2, Save, Trash2, Undo2 } from "lucide-react";
import { LocalDrafts } from "@/store/persistent";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { Action } from "@/components/ui/Controls";
import {
  designPrefix,
  initial,
  revise,
  travel,
  type DesignKind,
  type History,
} from "./editorHistory.logic";
import { useEditorSurface } from "./orchestration";
import "./design-draft.css";

type Entry = { label: string; changed: number; value: object };
type Item = Entry & { id: string; saved: boolean };
const disk = new LocalDrafts<Entry>(
  "designs-v1",
  (x) =>
    typeof x.label === "string" &&
    typeof x.changed === "number" &&
    !!x.value &&
    typeof x.value === "object",
);
// Edits survive a trip back to chat, without persisting an unsaved prompt.
// A fresh connection never inherits an unsaved edit or its authority.
const scratch = new WeakMap<object, Map<string, Entry>>();
type Open<T> = { connection: object; id: string; history: History<T>; saved?: T; touched: boolean };

export function useDesignDraft<T extends object>(
  kind: DesignKind,
  allowed: boolean,
  accepts: (v: object) => v is T,
  label: (draft: T) => string,
  scope?: string,
) {
  const zh = store((s) => s.locale === "zh");
  const connection = store((s) => s.transport);
  const host = store((s) => s.activeNodeId);
  const local = store((s) => s.canManageAgents);
  const prefix = designPrefix(scope ? JSON.stringify([host, scope]) : (host ?? ""), kind);
  const memory = useMemo(() => {
    const cache = scratch.get(connection) ?? new Map<string, Entry>();
    scratch.set(connection, cache);
    return cache;
  }, [connection]);
  const [storedEdit, show] = useState<Open<T>>();
  const editing =
    storedEdit?.connection === connection && storedEdit.id.startsWith(prefix)
      ? storedEdit
      : undefined;
  const [error, report] = useState("");
  const [revision, refresh] = useState(0);
  const key = editing?.id;
  const value = editing?.history.value;
  const dirty = !!editing?.touched && editing.saved !== value;
  const remember = (id: string, v: T) =>
    memory.set(id, { value: v, changed: Date.now(), label: label(v) });
  useLayoutEffect(() => {
    if (!allowed) {
      show(undefined);
      for (const id of memory.keys()) if (id.startsWith(prefix)) memory.delete(id);
    } else if (key && value) {
      if (dirty) remember(key, value);
      else memory.delete(key);
    }
  }, [allowed, key, value, memory, prefix, dirty]);
  useEditorSurface(!scope && editing && allowed ? kind : null);
  useEffect(
    () =>
      disk.subscribe((key) => {
        if (key === "*" || key.startsWith(prefix)) refresh((x) => x + 1);
      }),
    [prefix],
  );
  const items = useMemo(() => {
    if (!allowed || editing) return [];
    const ids = new Set([...memory.keys(), ...(local && host ? disk.storedKeys() : [])]);
    const list: Item[] = [];
    for (const id of ids) {
      if (!id.startsWith(prefix)) continue;
      const temp = memory.get(id);
      const data = temp ?? (local ? disk.readLatest(id) : undefined);
      if (data && accepts(data.value)) list.push({ ...data, id, saved: !temp });
    }
    return list.sort((a, b) => b.changed - a.changed);
  }, [prefix, revision, memory, editing, local, host, allowed, accepts]);

  const open = (v: T, id = prefix + crypto.randomUUID()) => {
    if (!allowed || !id.startsWith(prefix)) return;
    const stored = local ? disk.readLatest(id)?.value : undefined;
    report("");
    show({
      connection,
      id,
      history: initial(v),
      saved: stored && accepts(stored) ? stored : undefined,
      touched: memory.has(id),
    });
  };
  function list() {
    report("");
    show(undefined);
  }
  function remove(id: string) {
    if (!allowed || !id.startsWith(prefix)) return;
    if (!memory.delete(id) && local) disk.delete(id);
    refresh((x) => x + 1);
  }
  // Only discard the exact snapshot the editor began with. Every save writes
  // a new immutable slot so simultaneous edits in other windows are kept.
  function finish() {
    if (!editing) return;
    memory.delete(editing.id);
    if (local && editing.saved) disk.delete(editing.id);
    list();
  }
  function save() {
    if (!value || !allowed || connection !== store.getState().transport) return;
    if (local && host) {
      if (
        !disk.tryPersist(prefix + crypto.randomUUID(), {
          label: label(value),
          changed: Date.now(),
          value,
        })
      ) {
        report(
          zh
            ? "设备存储不足。编辑内容仍在本窗口中。"
            : "Storage unavailable. Your edits are still in this window.",
        );
        return;
      }
      finish();
    } else {
      if (key) remember(key, value);
      list();
    }
  }
  const step = (direction: "previous" | "next") =>
    show(
      (old) =>
        old && {
          ...old,
          history: travel(old.history, direction),
          touched: true,
        },
    );
  return {
    value: allowed ? value : undefined,
    items,
    open,
    finish,
    list,
    local: local && !!host,
    // Attach metadata from an asynchronous read only to the exact snapshot
    // it belongs to. This must not mark a clean editor dirty or undo a keystroke.
    annotate: (expected: T, metadata: Partial<T>) =>
      show((old) =>
        old?.history.value === expected
          ? { ...old, history: { ...old.history, value: { ...expected, ...metadata } } }
          : old,
      ),
    update: (next: T) =>
      show((old) => old && { ...old, touched: true, history: revise(old.history, next) }),
    patch: (next: Partial<T>) =>
      show(
        (old) =>
          old && {
            ...old,
            touched: true,
            history: revise(old.history, { ...old.history.value, ...next }),
          },
      ),
    ui: {
      zh,
      error,
      remove,
      save,
      list,
      resume: (row: Item) => {
        if (accepts(row.value)) open(row.value, row.id);
      },
      undo: editing?.history.previous.length ? () => step("previous") : undefined,
      redo: editing?.history.next.length ? () => step("next") : undefined,
    },
  };
}
export type DesignControls = ReturnType<typeof useDesignDraft>["ui"];

export function DraftLibrary({
  items,
  ui,
  disabled = false,
}: {
  items: Item[];
  ui: DesignControls;
  disabled?: boolean;
}) {
  const [deleting, select] = useState("");
  const { zh } = ui;
  if (!items.length) return null;
  return (
    <div className="design-library" data-testid="design-drafts">
      <h3>{zh ? "草稿" : "Drafts"}</h3>
      {items.map((row) => (
        <div key={row.id}>
          <FilePenLine size={16} />
          <button type="button" disabled={disabled} onClick={() => ui.resume(row)}>
            <strong>{row.label || (zh ? "未命名草稿" : "Untitled draft")}</strong>
            <small>
              {row.saved ? (zh ? "此设备" : "This device") : zh ? "仅此窗口" : "This window"} ·{" "}
              {new Date(row.changed).toLocaleString(zh ? "zh-CN" : "en")}
            </small>
          </button>
          {deleting === row.id ? (
            <>
              <Action disabled={disabled} variant="text" onClick={() => select("")}>
                {zh ? "取消" : "Cancel"}
              </Action>
              <Action
                disabled={disabled}
                variant="outlined"
                onClick={() => {
                  ui.remove(row.id);
                  select("");
                }}
              >
                {zh ? "确认移除" : "Remove draft"}
              </Action>
            </>
          ) : (
            <Action
              variant="text"
              disabled={disabled}
              aria-label={zh ? "移除草稿" : "Remove draft"}
              onClick={() => select(row.id)}
            >
              <Trash2 size={15} />
            </Action>
          )}
        </div>
      ))}
    </div>
  );
}
export function DesignHeader({
  title,
  hint,
  ui,
  busy,
}: {
  title: string;
  hint: string;
  ui: DesignControls;
  busy: boolean;
}) {
  const { zh } = ui;
  return (
    <header className="design-header">
      <h1>{title}</h1>
      <div>
        <Action
          type="button"
          aria-label={zh ? "撤销" : "Undo"}
          variant="text"
          disabled={busy || !ui.undo}
          onClick={ui.undo}
        >
          <Undo2 size={15} />
        </Action>
        <Action
          type="button"
          aria-label={zh ? "重做" : "Redo"}
          variant="text"
          disabled={busy || !ui.redo}
          onClick={ui.redo}
        >
          <Redo2 size={15} />
        </Action>
        <Action type="button" disabled={busy} variant="text" onClick={ui.list}>
          {zh ? "返回列表" : "Back to list"}
        </Action>
      </div>
      <p>{hint}</p>
    </header>
  );
}
export function DraftSave({
  ui,
  busy,
  local,
}: {
  ui: DesignControls;
  busy: boolean;
  local: boolean;
}) {
  const { zh } = ui;
  return (
    <>
      {ui.error && <small role="alert">{ui.error}</small>}
      <Action type="button" disabled={busy} variant="text" onClick={ui.save}>
        <Save size={15} />
        {local ? (zh ? "保存草稿" : "Save draft") : zh ? "保留在此窗口" : "Keep in window"}
      </Action>
    </>
  );
}
