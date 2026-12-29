import { useLayoutEffect, useState, type RefObject } from "react";

const NONE: readonly string[] = [];

// Browser selections live on DOM text nodes. Recycling a selected turn clears
// the selection even if React later renders a node with the same key.
export function useTimelineSelection(
  viewport: RefObject<HTMLDivElement | null>,
  active: boolean,
  threadId: string,
): readonly string[] {
  const [keys, setKeys] = useState(NONE);
  useLayoutEffect(() => {
    const view = viewport.current;
    setKeys(NONE);
    if (!active || !view) return;
    const doc = view.ownerDocument;
    let held: readonly string[] = NONE;
    const sync = () => {
      const selection = doc.getSelection();
      const next: string[] = [];
      if (
        selection &&
        !selection.isCollapsed &&
        selection.rangeCount > 0 &&
        selection.containsNode(view, true)
      ) {
        const range = selection.getRangeAt(0);
        for (const turn of view.querySelectorAll<HTMLElement>(
          "[data-turn-key]",
        )) {
          if (turn.dataset.turnKey && range.intersectsNode(turn))
            next.push(turn.dataset.turnKey);
        }
      }
      if (
        held.length === next.length &&
        next.every((key, i) => key === held[i])
      )
        return;
      held = next;
      setKeys(next);
    };
    sync();
    doc.addEventListener("selectionchange", sync);
    return () => doc.removeEventListener("selectionchange", sync);
  }, [viewport, active, threadId]);
  return keys;
}
