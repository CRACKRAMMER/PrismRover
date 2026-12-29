import { create } from "zustand";
import { LocalDrafts } from "@/store/persistent";
import {
  bindingFor,
  formatChord,
  platformAllows,
  type Bindings,
} from "./keymap.logic";
import { shortcuts, type ActionId } from "./registry.logic";

export const isMac =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const saved = new LocalDrafts<Bindings>(
  "keyboard",
  (v) =>
    !Array.isArray(v) &&
    Object.values(v).every((x) => typeof x === "string" && x.length < 64),
);
export const useKeybindings = create(() => saved.get("v1") ?? ({} as Bindings));
saved.subscribe((id, next) => {
  if (id === "v1" || id === "*") useKeybindings.setState(next ?? {}, true);
});
export function saveBindings(next: Bindings) {
  saved.set("v1", next);
  useKeybindings.setState(next, true);
}
export function keyboardHint(action: ActionId, bindings: Bindings) {
  const rule = shortcuts.find(
    (r) =>
      r.action === action &&
      platformAllows(r, { mac: isMac }) &&
      !!bindingFor(r, bindings),
  );
  return rule ? formatChord(bindingFor(rule, bindings), isMac) : "";
}
export function useShortcutHint(action: ActionId) {
  return useKeybindings((bindings) => keyboardHint(action, bindings));
}
