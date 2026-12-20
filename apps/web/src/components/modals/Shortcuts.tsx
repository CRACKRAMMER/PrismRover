import { create } from "zustand";
import { useState } from "react";
import { LocalDrafts } from "@/store/persistent";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { Action, Field } from "../ui/Controls";
const defaults = {
  at: "@",
  project: "$",
  agent: "/",
  workbench: "!",
  upload: "Ctrl+U",
};
const prefs = new LocalDrafts<typeof defaults>("shortcuts", (v) =>
  Object.keys(defaults).every(
    (k) => typeof v[k as keyof typeof defaults] === "string",
  ),
);
const prefix = store.getState().workbenchPrefix;
function initialKeys() {
  const saved = prefs.get("keys-v2");
  if (saved) return saved;
  const legacy = prefs.get("keys");
  if (!legacy)
    return {
      ...defaults,
      project: prefix === "$" ? "%" : "$",
      workbench: prefix,
    };
  // Reassign only the former default. Keep custom bindings, including a
  // deliberately reconfigured # saved in the new settings.
  if (legacy.project !== "#") return legacy;
  const project = ["$", "%", "&", "~"].find(
    (key) => !Object.values(legacy).includes(key),
  )!;
  return { ...legacy, project };
}
export const useKeys = create(initialKeys);
export function keyCombo(e: KeyboardEvent) {
  return [
    e.ctrlKey || e.metaKey ? "Ctrl" : "",
    e.altKey ? "Alt" : "",
    e.shiftKey ? "Shift" : "",
    e.key.toUpperCase(),
  ]
    .filter(Boolean)
    .join("+");
}
export function Shortcuts() {
  const zh = store((s) => s.locale === "zh"),
    saved = useKeys();
  const [keys, edit] = useState(saved);
  const valid =
    new Set(Object.values(keys)).size === 5 &&
    [keys.at, keys.project, keys.agent, keys.workbench].every((k) =>
      /^[^\s\p{L}\p{N}`\\]$/u.test(k),
    );
  function save() {
    prefs.set("keys-v2", keys);
    useKeys.setState(keys);
    store.getState().setWorkbenchPrefix(keys.workbench);
    store
      .getState()
      .showToast(zh ? "快捷键已更新" : "Shortcuts saved", "success");
  }
  return (
    <div className="desk-pane shortcut-settings">
      {(Object.keys(defaults) as Array<keyof typeof defaults>).map((k, i) => (
        <label key={k}>
          {
            (zh
              ? [
                  "工作区文件",
                  "跨项目对话",
                  "助手指令",
                  "工作台指令",
                  "选择文件",
                ]
              : [
                  "Workspace files",
                  "Project conversation",
                  "Agent commands",
                  "Workbench commands",
                  "Choose files",
                ])[i]
          }
          <Field
            value={keys[k]}
            readOnly={k === "upload"}
            maxLength={1}
            onFocus={(e) => e.target.select()}
            onKeyDown={(e) => {
              if (
                k === "upload" &&
                (e.ctrlKey || e.metaKey || e.altKey) &&
                /^[a-z0-9]$/i.test(e.key)
              ) {
                e.preventDefault();
                edit({ ...keys, upload: keyCombo(e.nativeEvent) });
              }
            }}
            onChange={(e) => edit({ ...keys, [k]: e.target.value })}
          />
        </label>
      ))}
      {!valid && (
        <p role="alert">
          {zh
            ? "前缀必须是不同的单个符号"
            : "Use distinct punctuation for each prefix."}
        </p>
      )}
      <div>
        <Action onClick={() => edit(defaults)}>
          {zh ? "恢复默认" : "Restore defaults"}
        </Action>
        <Action disabled={!valid} className="desk-primary" onClick={save}>
          {zh ? "保存" : "Save"}
        </Action>
      </div>
    </div>
  );
}
