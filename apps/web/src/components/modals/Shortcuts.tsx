import { useSettingsEditor } from "./useSettingsEditor";
import { ShortcutEditor } from "./ShortcutEditor";
import { useKeybindings, isMac } from "@/shortcuts/bindings";
import { uploadConflicts, validChord, windowUploadConflict } from "@/shortcuts/keymap.logic";
import { create } from "zustand";
import { useState } from "react";
import { LocalDrafts } from "@/store/persistent";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { Action, Field } from "../ui/Controls";
import {
  defaultPrefixes as defaults,
  migratePrefixes,
  validPrefixes,
  type TriggerKeys,
} from "../canvas/promptInput.logic";

const prefs = new LocalDrafts<TriggerKeys & {upload: string}>("shortcuts", (v) =>
  [v.at, v.workbench, v.agent, v.project, v.upload].every((entry) => typeof entry === "string"),
);
function initialKeys() {
  const v3 = prefs.get("keys-v3");
  const v2 = prefs.get("keys-v2");
  const legacy = prefs.get("keys");
  const saved = v3 ?? v2 ?? (legacy?.project === "#" ? {...legacy, project:legacy.at} : legacy);
  return migratePrefixes(saved, store.getState().workbenchPrefix);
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
  const bindings = useKeybindings();
  const conflict = uploadConflicts(bindings, isMac, keys.upload);
  const togglesWindow = windowUploadConflict(bindings, keys.upload);
  const valid = validPrefixes(keys) && !togglesWindow && !conflict && validChord(keys.upload.replace(/^Ctrl\+/, "Mod+"));
  function save() {
    if (!valid) return false;
    if (!prefs.tryPersist("keys-v3",keys)) return false;
    useKeys.setState(keys);
    store.getState().setWorkbenchPrefix(keys.workbench);
    store
      .getState()
      .showToast(zh ? "快捷键已更新" : "Shortcuts saved", "success");
  }
  useSettingsEditor((Object.keys(defaults) as Array<keyof typeof defaults>).some(k=>keys[k]!==saved[k]),
    {label:zh ? "快捷键与前缀" : "Shortcuts & prefixes",save:valid ? save : undefined});
  return (
    <div className="desk-pane shortcut-settings">
      <h2>{zh ? "输入前缀" : "Input prefixes"}</h2>
      {(Object.keys(defaults) as Array<keyof typeof defaults>).map((k, i) => (
        <label key={k}>
          {
            (zh
              ? [
                  "文件与对象",
                  "会话引用",
                  "助手指令",
                  "调用技能",
                  "展开技能正文",
                  "查询合并请求",
                  "工作台指令",
                  "选择文件",
                ]
              : [
                  "Files and references",
                  "Conversation",
                  "Agent commands",
                  "Use skill",
                  "Expand skill",
                  "Pull request",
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
      <p>{zh
        ? "文件与会话可以共用同一个前缀，其他前缀须互不相同。"
        : "Files and chats can share a menu. Keep the other shortcuts distinct."}</p>
      {!valid && (
        <p role="alert">
          {togglesWindow ? (zh?"与全局唤窗快捷键冲突":"Conflicts with the global window shortcut") : conflict ? (zh?"与「"+conflict.zh+"」冲突":"Already used by "+conflict.en) : zh
            ? "请检查前缀和保留快捷键"
            : "Check the prefixes and reserved shortcuts."}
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
      <ShortcutEditor zh={zh} upload={saved.upload}/>
    </div>
  );
}
