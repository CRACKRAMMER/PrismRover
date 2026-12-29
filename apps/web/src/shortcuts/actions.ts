import { useLayoutEffect, useRef } from "react";
import type { ActionId } from "./registry.logic";

type Command = { action: ActionId | 'continuity.open'; slot?: number; target: HTMLElement | null };
type Handler = (event: Command) => boolean | undefined;
const local = new Set<Handler>();
/** Only mounted views may claim an action. A handler returning false lets
 * other surfaces (or the focused native control) handle the keystroke. */
export function useKeyActions(fn: Handler) {
  const current = useRef(fn);
  useLayoutEffect(() => {
    current.current = fn;
  });
  useLayoutEffect(() => {
    const handler: Handler = (e) => current.current(e);
    local.add(handler);
    return () => {
      local.delete(handler);
    };
  }, []);
}
export function dispatchViewAction(
  action: Command["action"],
  slot?: number,
  target: HTMLElement | null = null,
) {
  for (const fn of Array.from(local).reverse()) {
    if (fn({ action, slot, target })) return true;
  }
  return false;
}
