import { useState, type KeyboardEvent } from "react";
import { RotateCcw, X, Keyboard, Search } from "lucide-react";
import {
  shortcuts,
  type HotkeyRule,
  type KeyScope,
  type BindingId,
} from "@/shortcuts/registry.logic";
import {
  bindingFor,
  formatChord,
  platformAllows,
  newBinding,
  chord,
  windowShortcutAllowed,
  windowShortcutConflict,
  windowUploadConflict,
} from "@/shortcuts/keymap.logic";
import { isMac, useKeybindings, saveBindings } from "@/shortcuts/bindings";
import { canToggleWindow, useWindowShortcut } from "@/shortcuts/windowShortcut";
import { platform } from "@/platform";
import { Action, Field } from "../ui/Controls";

const groups: Record<KeyScope, [string, string]> = {
  global: ["全局", "Global"],
  workbench: ["工作台", "Workbench"],
  navigation: ["导航", "Navigation"],
  preview: ["浏览器", "Preview"],
  model: ["模型菜单", "Model menu"],
  composer: ["输入框", "Composer"],
  terminal: ["终端", "Terminal"],
  usage: ["用量", "Usage"],
};

export function ShortcutEditor({
  zh,
  upload,
}: {
  zh: boolean;
  upload: string;
}) {
  const bindings = useKeybindings();
  const [query, setQuery] = useState("");
  const [recording, record] = useState<BindingId | "window">();
  const [onlyChanged, changed] = useState(false);
  const [error, explain] = useState("");
  const filter = query.trim().toLowerCase();
  const windowStatus = useWindowShortcut((s) => s.status);
  const windowTitle = zh ? "全局唤窗" : "Toggle window globally";
  const windowKey = bindings.window || "";
  const windowHint = formatChord("Mod+Alt+Shift+P", isMac);
  const showWindow =
    canToggleWindow &&
    (!onlyChanged || !!windowKey) &&
    (!filter ||
      [windowTitle, "window shortcut", formatChord(windowKey, isMac)].some(
        (s) => s.toLowerCase().includes(filter),
      ));
  const isChanged = (r: HotkeyRule) => bindings[r.id] !== undefined;
  const title = (r: HotkeyRule) => (zh ? r.zh : r.en);
  const scope = (r: HotkeyRule) => groups[r.scope][zh ? 0 : 1];
  const key = (r: HotkeyRule) => formatChord(bindingFor(r, bindings), isMac);
  const rows = shortcuts.filter(
    (r) =>
      platformAllows(r, { mac: isMac, mobile: platform.isMobileOS }) &&
      (!onlyChanged || isChanged(r)) &&
      (!filter ||
        [r.en, r.zh, scope(r), key(r), r.action].some((x) =>
          x.toLowerCase().includes(filter),
        )),
  );
  function assign(r: HotkeyRule, replacement?: string) {
    const result = newBinding(bindings, r, replacement, isMac, upload);
    record(undefined);
    if (result.next) {
      saveBindings(result.next);
      explain("");
    } else if (result.error === "window") {
      explain(
        zh
          ? "该组合已用于全局唤窗。"
          : "Already used to toggle the window globally.",
      );
    } else if (result.error === "reserved") {
      explain(
        zh
          ? "系统保留或不支持的组合。请用修饰键或功能键。"
          : "Reserved or unsupported. Include a modifier or use a function key.",
      );
    } else {
      const other = result.conflict
        ? title(result.conflict)
        : zh
          ? "选择文件"
          : "Choose files";
      explain(
        zh
          ? "与「" + other + "」冲突，请先更改或停用该快捷键。"
          : "Already used by “" +
              other +
              "”. Reassign or disable that shortcut first.",
      );
    }
  }
  function capture(
    e: KeyboardEvent,
    id: BindingId | "window",
    apply: (key: string) => void,
  ) {
    if (
      recording !== id ||
      (e.key === "Tab" && !e.altKey && !e.ctrlKey && !e.metaKey)
    )
      return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") {
      record(undefined);
      return;
    }
    if (
      e.nativeEvent.isComposing ||
      e.keyCode === 229 ||
      e.repeat ||
      e.getModifierState("AltGraph")
    )
      return;
    const next = chord(e.nativeEvent, isMac);
    if (next) apply(next);
  }
  function assignWindow(key: string) {
    record(undefined);
    if (key && !windowShortcutAllowed(key, bindings, isMac, upload)) {
      const conflict = windowShortcutConflict(key, bindings, isMac);
      const other = conflict
        ? title(conflict)
        : windowUploadConflict({ window: key }, upload)
          ? zh
            ? "选择文件"
            : "Choose files"
          : "";
      if (other) {
        explain(
          zh ? "与「" + other + "」冲突。" : "Already used by “" + other + "”.",
        );
        return;
      }
      explain(
        zh
          ? "请使用未占用的 " + windowHint + " 组合，可替换最后一个字母。"
          : "Use an unused combination like " +
              windowHint +
              " with any final letter.",
      );
      return;
    }
    explain("");
    const next = { ...bindings };
    if (key) next.window = key;
    else delete next.window;
    saveBindings(next);
  }
  return (
    <section
      className="keyboard-settings"
      aria-label={zh ? "工作台快捷键" : "Workbench shortcuts"}
    >
      <h4>
        <Keyboard size={16} />
        {zh ? "工作台快捷键" : "Workbench shortcuts"}
      </h4>
      <p>
        {zh
          ? "点击按键后输入新组合，Esc 取消。仅在当前设备生效，修改自动保存。"
          : "Click a key and press a new combination. Esc cancels. Changes save on this device."}
      </p>
      <div className="keyboard-filter">
        <label>
          <Search size={15} />
          <Field
            type="search"
            value={query}
            aria-label={zh ? "搜索快捷键" : "Search shortcuts"}
            placeholder={zh ? "搜索命令或按键" : "Search actions or keys"}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <Action
          type="button"
          aria-pressed={onlyChanged}
          onClick={() => changed(!onlyChanged)}
        >
          {zh ? "已修改" : "Changed"}
        </Action>
      </div>
      {error && <p role="alert">{error}</p>}
      <ul className="keyboard-list">
        {showWindow && (
          <li data-binding="window">
            <span>
              {windowTitle}
              <small>
                {windowStatus === "conflict"
                  ? zh
                    ? "与其他快捷键冲突，请重新设置"
                    : "Conflicting binding. Choose another key."
                  : windowStatus === "failed"
                    ? zh
                      ? "系统未应用，请换一个组合或重试"
                      : "Unavailable. Change the combination or retry."
                    : windowStatus === "applying"
                      ? zh
                        ? "正在应用…"
                        : "Applying…"
                      : windowStatus === "active"
                        ? zh
                          ? "所有应用中生效"
                          : "Active in every app"
                        : (zh ? "跨应用生效，例如 " : "System-wide, e.g. ") +
                          windowHint}
              </small>
            </span>
            {windowStatus === "failed" && (
              <Action
                type="button"
                onClick={() =>
                  useWindowShortcut.setState((s) => ({ retry: s.retry + 1 }))
                }
              >
                {zh ? "重试" : "Retry"}
              </Action>
            )}
            <Action
              type="button"
              className="key-record"
              aria-label={windowTitle}
              aria-pressed={recording === "window"}
              onClick={() => {
                explain("");
                record(recording === "window" ? undefined : "window");
              }}
              onBlur={() => record(undefined)}
              onKeyDown={(e) =>
                capture(e, "window", (next) => assignWindow(next))
              }
            >
              {recording === "window"
                ? zh
                  ? "请按键…"
                  : "Press keys…"
                : formatChord(windowKey, isMac) || (zh ? "已停用" : "Disabled")}
            </Action>
            <Action
              type="button"
              disabled={!windowKey}
              title={zh ? "停用" : "Disable"}
              aria-label={zh ? "停用全局唤窗" : "Disable window shortcut"}
              onClick={() => assignWindow("")}
            >
              <X size={14} />
            </Action>
          </li>
        )}
        {rows.map((r) => (
          <li key={r.id} data-binding={r.id}>
            <span>
              {title(r)}
              <small>{scope(r)}</small>
            </span>
            <Action
              type="button"
              className="key-record"
              aria-label={(zh ? "设置快捷键 " : "Set shortcut ") + title(r)}
              aria-pressed={recording === r.id}
              onClick={() => {
                explain("");
                record(recording === r.id ? undefined : r.id);
              }}
              onBlur={() => record(undefined)}
              onKeyDown={(e) => capture(e, r.id, (next) => assign(r, next))}
            >
              {recording === r.id
                ? zh
                  ? "请按键…"
                  : "Press keys…"
                : key(r) || (zh ? "已停用" : "Disabled")}
            </Action>
            <Action
              type="button"
              disabled={!key(r)}
              title={zh ? "停用" : "Disable"}
              aria-label={(zh ? "停用快捷键 " : "Disable shortcut ") + title(r)}
              onClick={() => assign(r, "")}
            >
              <X size={14} />
            </Action>
            <Action
              type="button"
              disabled={!isChanged(r)}
              title={zh ? "恢复默认" : "Reset"}
              aria-label={(zh ? "恢复快捷键 " : "Reset shortcut ") + title(r)}
              onClick={() => assign(r)}
            >
              <RotateCcw size={14} />
            </Action>
          </li>
        ))}
        {!showWindow && !rows.length && (
          <li>{zh ? "没有符合条件的快捷键" : "No matching shortcuts"}</li>
        )}
      </ul>
    </section>
  );
}
