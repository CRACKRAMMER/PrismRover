import { expect, it } from "vitest";
import {
  bindingFor,
  chord,
  conflictingRules,
  resolveShortcut,
  validChord,
  type KeyContext,
  type KeyEvent,
} from "./keymap.logic";
import { shortcuts } from "./registry.logic";

function press(key: string, mods = ""): KeyEvent {
  return {
    key,
    ctrlKey: mods.includes("c"),
    metaKey: mods.includes("m"),
    altKey: mods.includes("a"),
    shiftKey: mods.includes("s"),
  };
}
it("round-trips every applicable default and alias by ID, including shifted punctuation and Mac differences", () => {
  expect(shortcuts.filter((s) => s.id.startsWith("K"))).toHaveLength(102);
  for (const mac of [false, true]) {
    expect([...conflictingRules({}, mac)]).toEqual([]);
    for (const rule of shortcuts) {
      if ((mac && rule.platform === "pc") || (!mac && rule.platform === "mac"))
        continue;
      const mods = rule.chord
        .replace("Mod+", mac ? "m" : "c")
        .replace("Ctrl+", "c")
        .replace("Alt+", "a")
        .replace("Shift+", "s");
      const key = mods.replace(/^[mcas]+/, "");
      const ctx: KeyContext = {
        mac,
        usage: rule.scope === "usage",
        composer: rule.scope === "composer",
        preview: rule.scope === "preview",
        terminal: rule.scope === "terminal",
        model: rule.scope === "model",
        running: ["send.alternate", "stop"].includes(rule.action),
        initial: rule.action === "send.background",
        panel: true,
      };
      const hit = resolveShortcut(
        press(key, mods.slice(0, mods.length - key.length)),
        ctx,
      );
      expect(hit?.id, rule.id + " " + key + " mac " + mac).toBe(rule.id);
    }
  }
});
it("ignores modifiers, composition, dialogs and text editor combinations owned by other controls", () => {
  const clear = press("b", "c");
  for (const e of [
    { repeat: true },
    { keyCode: 229 },
    { isComposing: true },
    { defaultPrevented: true },
  ]) {
    expect(resolveShortcut({ ...clear, ...e }, {})).toBeUndefined();
  }
  for (const ctx of [
    { blocked: true },
    { editable: true },
    { composer: true },
    { terminal: true },
    { model: true },
  ]) {
    expect(resolveShortcut(clear, ctx)).toBeUndefined();
  }
  expect(
    resolveShortcut(press("u", "c"), { composer: true, upload: "Ctrl+U" }),
  ).toBeUndefined();
  expect(
    resolveShortcut(press("u", "c"), { composer: true, upload: "Ctrl+Alt+U" })
      ?.id,
  ).toBe("K034");
  expect(resolveShortcut(press("Tab", "c"), { mobile: true })).toBeUndefined();
  expect(
    resolveShortcut(press("Enter", "c"), {
      composer: true,
      empty: true,
      running: true,
    })?.id,
  ).toBe("K047");
  expect(
    resolveShortcut(press("Enter", "c"), {
      composer: true,
      editable: true,
      running: true,
    })?.id,
  ).toBe("K042");
  expect(
    resolveShortcut(press("Enter", "ca"), { composer: true, empty: true }),
  ).toBeUndefined();
  expect(
    resolveShortcut(press("Enter", "c"), { editable: true }),
  ).toBeUndefined();
  expect(
    resolveShortcut(press("Escape"), { composer: true, running: true }),
  ).toBeUndefined();
  expect(
    resolveShortcut(press("Escape"), {
      composer: true,
      empty: true,
      running: true,
    })?.id,
  ).toBe("K039");
  expect(chord({ ...press("!", "cs"), code: "Digit1" })).toBe("Mod+Shift+1");
  expect(chord({ ...press("≤", "mas"), code: "Comma" }, true)).toBe(
    "Mod+Alt+Shift+,",
  );
});
it("supports explicit disable and detects overlapping custom bindings", () => {
  const original = shortcuts[0];
  expect(bindingFor(original, { K001: "" })).toBe("");
  expect(bindingFor(original, { K001: "Mod+Q" })).toBe(original.chord);
  expect([...conflictingRules({ K001: "Mod+K" }, false)]).toEqual([
    "K001",
    "K031",
  ]);
  expect([...conflictingRules({ K001: "Mod+Alt+7" }, false)]).toEqual([]);
  expect(resolveShortcut(press("7", "ca"), {}, { K001: "Mod+Alt+7" })?.id).toBe(
    "K001",
  );
  expect(
    resolveShortcut(press("k", "c"), {}, { K001: "Mod+K", K002: "Mod+K" }),
  ).toBeUndefined();
  for (const k of [
    "Ctrl",
    "A",
    "Shift+2",
    "Alt+F4",
    "Mod+Q",
    "Mod+Z",
    "__proto__",
  ])
    expect(validChord(k)).toBe(false);
});

it("keeps OS window bindings opt-in, distinct from pin, restore, upload, terminal and command bindings", async () => {
  const { windowShortcutAllowed, windowShortcutConflict, newBinding, windowUploadConflict } = await import("./keymap.logic");
  const pin = shortcuts.find(r=>r.id==="K074")!;
  for (const mac of [true,false]) {
    expect(bindingFor(pin, {})).toBe("Mod+Shift+P");
    expect(windowShortcutConflict("Mod+Shift+P",{},mac)).toBe(pin);
    expect(windowShortcutAllowed("Mod+Shift+P",{},mac,"Ctrl+U")).toBe(false);
    const window = "Mod+Alt+Shift+P";
    expect(windowShortcutAllowed(window,{},mac,"Ctrl+U")).toBe(true);
    expect(windowShortcutAllowed("Mod+Alt+Shift+T",{},mac,"Ctrl+U")).toBe(false);
    expect(windowShortcutAllowed(window,{K001:window},mac,"Ctrl+U")).toBe(false);
    expect(windowShortcutAllowed(window,{},mac,"Ctrl+Alt+Shift+P")).toBe(false);
    expect(windowUploadConflict({window},"Ctrl+Alt+Shift+P")).toBe(true);
    expect(newBinding({window}, pin, window, mac, "Ctrl+U").error).toBe("window");
    expect(newBinding({window:"Mod+Alt+Shift+T", K037:""}, shortcuts.find(r=>r.id==="K037")!, undefined, mac,"Ctrl+U").error).toBe("window");
  }
});

