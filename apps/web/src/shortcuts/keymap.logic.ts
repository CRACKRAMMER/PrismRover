import { shortcuts, type HotkeyRule, type BindingId } from "./registry.logic";

export type Bindings = Partial<Record<BindingId | "window", string>>;
export type KeyEvent = Pick<
  KeyboardEvent,
  "key" | "ctrlKey" | "altKey" | "metaKey" | "shiftKey"
> &
  Partial<
    Pick<
      KeyboardEvent,
      "code" | "keyCode" | "isComposing" | "defaultPrevented" | "repeat"
    >
  >;
export type KeyContext = {
  mac?: boolean;
  mobile?: boolean;
  terminal?: boolean;
  editable?: boolean;
  patchFind?: boolean;
  composer?: boolean;
  empty?: boolean;
  running?: boolean;
  initial?: boolean;
  panel?: boolean;
  preview?: boolean;
  model?: boolean;
  usage?: boolean;
  blocked?: boolean;
  upload?: string;
};
const named: Record<string, string> = {
  BracketLeft: "[",
  BracketRight: "]",
  Comma: ",",
  Period: ".",
  Minus: "-",
  Backquote: "\u0060",
};
const aliases: Record<string, string> = {
  "{": "[",
  "}": "]",
  "<": ",",
  ">": ".",
  _: "-",
  "~": "\u0060",
};
export function keyName(e: KeyEvent) {
  if (e.code === "Equal" || e.key === "+" || e.code === "NumpadAdd")
    return e.shiftKey || e.key === "+" || e.code === "NumpadAdd" ? "+" : "=";
  if (e.code?.startsWith("Digit")) return e.code.slice(5);
  const punct =
    e.code && Object.hasOwn(named, e.code) ? named[e.code] : undefined;
  if (punct) return punct;
  if (e.key.length === 1 && /^[a-z]$/i.test(e.key)) return e.key.toUpperCase();
  if (e.code?.match(/^Key[A-Z]$/) && e.altKey) return e.code.slice(3);
  return Object.hasOwn(aliases, e.key) ? aliases[e.key] : e.key;
}

export function chord(e: KeyEvent, mac = false) {
  const key = keyName(e);
  if (
    !key ||
    [
      "Unidentified",
      "Dead",
      "Process",
      "Control",
      "Meta",
      "Alt",
      "Shift",
      "AltGraph",
    ].includes(key)
  )
    return "";
  return [
    e.metaKey && (mac ? "Mod" : "Meta"),
    e.ctrlKey && (mac ? "Ctrl" : "Mod"),
    e.altKey && "Alt",
    e.shiftKey && key !== "+" && "Shift",
    key,
  ]
    .filter(Boolean)
    .join("+");
}
function actual(binding: string, mac: boolean) {
  return mac ? binding : binding.replace(/^Ctrl\+/, "Mod+");
}
export function formatChord(binding: string, mac = false) {
  const keys = actual(binding, mac)
    .replace("ArrowUp", "↑")
    .replace("ArrowDown", "↓");
  return mac
    ? keys
        .replace("Mod+", "⌘")
        .replace("Ctrl+", "⌃")
        .replace("Shift+", "⇧")
        .replace("Alt+", "⌥")
    : keys.replace("Mod+", "Ctrl+");
}
export function validChord(s: string) {
  if (!s) return true; // explicit disable
  if (
    [
      "Mod+Q",
      "Alt+F4",
      "Mod+Shift+Q",
      "Mod+C",
      "Mod+V",
      "Mod+X",
      "Mod+A",
      "Mod+Z",
    ].includes(s)
  )
    return false;
  return (
    /^(?:(?:Ctrl|Mod)\+)?(?:Alt\+)?(?:Shift\+)?(?:[A-Z0-9\[\],.+=\u0060-]|Arrow(?:Up|Down|Left|Right)|Tab|Enter|F(?:[1-9]|1[0-2]))$/.test(
      s,
    ) &&
    (/^(?:Ctrl|Mod|Alt)\+/.test(s) || /^(?:Shift\+)?F\d+$/.test(s))
  );
}
export function bindingFor(rule: HotkeyRule, bindings: Bindings) {
  const custom = bindings[rule.id];
  return custom !== undefined && validChord(custom) ? custom : rule.chord;
}
export function platformAllows(rule: HotkeyRule, ctx: KeyContext) {
  return (
    !rule.platform ||
    (!ctx.mobile &&
      (rule.platform === "desktop" || (rule.platform === "mac") === !!ctx.mac))
  );
}
export function available(rule: HotkeyRule, c: KeyContext) {
  if (c.blocked || !platformAllows(rule, c)) return false;
  const { action: a, scope } = rule;
  if (c.model || scope === "model")
    return !!c.model && (scope === "model" || a === "model" || a === "effort");
  if (c.terminal || scope === "terminal")
    return (
      !!c.terminal &&
      (scope === "terminal" || scope === "global" || a === "find")
    );
  if (scope === "preview") return !!c.preview;
  if (c.editable && !c.composer && scope !== "global")
    return !!c.patchFind && a === "find";
  if (scope === "usage") return !!c.usage && !c.editable;
  if (c.composer && (a === "sidebar" || a === "chat.done" || a === "chat.undo"))
    return false;
  if (scope === "composer" && !c.composer && a !== "stash") return false;
  switch (a) {
    case "send.background":
      return !!c.initial && !c.empty;
    case "send.new":
      return !c.initial && !c.empty;
    case "send.alternate":
      return !!c.running && !c.initial && !c.empty;
    case "send.next":
      return !c.running && !c.initial && !c.empty;
    case "queue.steer":
      return (
        !c.initial &&
        (rule.id === "K040" || !!c.mac || !c.composer || !!c.empty)
      );
    case "queue.edit":
      return !c.initial;
    case "stash":
      return rule.id !== "R03" || !!c.composer;
    case "find":
    case "effort.up":
    case "effort.down":
      return !c.preview;
    case "panel.add":
    case "panel.close":
    case "panel.enlarge":
      return !!c.panel;
    case "stop":
      return !!c.running && (!c.composer || !!c.empty) && !c.preview;
    default:
      return true;
  }
}

export function resolveShortcut(
  e: KeyEvent,
  c: KeyContext,
  bindings: Bindings = {},
): HotkeyRule | undefined {
  if (
    e.defaultPrevented ||
    e.repeat ||
    e.isComposing ||
    e.keyCode === 229 ||
    c.blocked
  )
    return;
  if (
    !e.altKey &&
    !e.metaKey &&
    !e.ctrlKey &&
    !c.usage &&
    !["F6", "Escape"].includes(e.key) &&
    !/^F\d+$/.test(e.key)
  )
    return;
  const key = chord(e, c.mac);
  if (
    !key ||
    (c.composer &&
      !c.model &&
      c.upload &&
      key === c.upload.replace(/^Ctrl\+/, "Mod+"))
  )
    return;
  const matches = shortcuts.filter(
    (r) => actual(bindingFor(r, bindings), !!c.mac) === key && available(r, c),
  );
  // Imported preferences can conflict. Explicit assignments win over defaults.
  const custom = matches.filter((r) => bindings[r.id] !== undefined);
  return custom.length === 1
    ? custom[0]
    : custom.length
      ? undefined
      : matches[0];
}

// Test valid focus contexts, not merely matching labels. Model, terminal and
// preview share keys intentionally. A composition can be new, running or idle.
function contexts(mac: boolean) {
  const all: KeyContext[] = [
    {},
    { usage: true },
    { model: true },
    { preview: true },
    { terminal: true },
  ];
  for (const empty of [false, true])
    for (const state of [{}, { running: true }, { initial: true }])
      all.push({ composer: true, editable: true, empty, ...state });
  return all.map((c) => ({ mac, panel: true, ...c }));
}
export function conflictingRules(bindings: Bindings, mac: boolean) {
  const conflicts = new Set<BindingId>();
  const cases = contexts(mac);
  for (const [i, a] of shortcuts.entries()) {
    const key = actual(bindingFor(a, bindings), mac);
    if (!key) continue;
    for (let j = i + 1; j < shortcuts.length; j++) {
      const b = shortcuts[j];
      if (
        key === actual(bindingFor(b, bindings), mac) &&
        cases.some((c) => available(a, c) && available(b, c))
      ) {
        conflicts.add(a.id);
        conflicts.add(b.id);
      }
    }
  }
  return conflicts;
}

export function uploadConflicts(
  bindings: Bindings,
  mac: boolean,
  original: string,
) {
  const key = original.replace(/^Ctrl\+/, "Mod+");
  // Ctrl+U keeps its historical upload action in the composer. Usage is
  // available elsewhere. A remap must not introduce another shadowed action.
  const contextsForUpload = contexts(mac).filter((c) => c.composer);
  return shortcuts.find(
    (r) =>
      !(key === "Mod+U" && r.id === "K034") &&
      actual(bindingFor(r, bindings), mac) === key &&
      contextsForUpload.some((c) => available(r, c)),
  );
}
export function windowUploadConflict(bindings: Bindings, upload: string) {
  return (
    !!bindings.window && bindings.window === upload.replace(/^Ctrl\+/, "Mod+")
  );
}

// OS registrations win even when a modal, terminal, or another app has
// focus. Don't share them with ANY in-app scope, including reset defaults.
export function windowShortcutConflict(
  key: string,
  bindings: Bindings,
  mac: boolean,
) {
  return shortcuts.find(
    (r) =>
      platformAllows(r, { mac }) &&
      actual(bindingFor(r, bindings), mac) === key,
  );
}

export function windowShortcutAllowed(
  key: string,
  bindings: Bindings,
  mac: boolean,
  upload: string,
) {
  return (
    /^Mod\+Alt\+Shift\+[A-Z]$/.test(key) &&
    !windowUploadConflict({ window: key }, upload) &&
    !windowShortcutConflict(key, bindings, mac)
  );
}

export function newBinding(
  current: Bindings,
  rule: HotkeyRule,
  assign: string | undefined,
  mac: boolean,
  upload: string,
) {
  const next = { ...current };
  if (assign === undefined || assign === rule.chord) delete next[rule.id];
  else if (!validChord(assign) || !validChord(actual(assign, mac)))
    return { error: "reserved" as const };
  else next[rule.id] = assign;
  const key = actual(bindingFor(rule, next), mac);
  if (key && next.window === key) return { error: "window" as const };
  if (uploadConflicts(next, mac, upload)?.id === rule.id)
    return { error: "upload" as const };
  const cases = contexts(mac);
  const conflict =
    key &&
    shortcuts.find(
      (r) =>
        r.id !== rule.id &&
        actual(bindingFor(r, next), mac) === key &&
        cases.some((c) => available(rule, c) && available(r, c)),
    );
  if (conflict) return { error: "conflict" as const, conflict };
  return { next };
}
