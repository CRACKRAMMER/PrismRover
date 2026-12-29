import { createContext, useContext, useEffectEvent, useLayoutEffect } from "react";
import type { AutomationsTab } from "@/store/navigation.logic";

import type { DesignKind } from "./editorHistory.logic";

export type EditorTab = Exclude<AutomationsTab, "runs">;
export type EditIntent = {
  tab: EditorTab;
  variant?: "schedule";
  open: () => void;
  anchor?: { type: "job" | "trigger" | "clock"; id: string };
};
export const OrchestrationContext = createContext<EditIntent | null>(null);

// Opening an editor is never a request to run or persist. Deliver an intent
// only to the top-level editor for that kind, once the lazy page has mounted.
export function useCreateIntent(
  tab: EditorTab,
  available: boolean,
  create: () => void,
  variant?: EditIntent["variant"],
) {
  const intent = useContext(OrchestrationContext);
  const run = useEffectEvent(create);
  useLayoutEffect(() => {
    if (!intent || intent.tab !== tab || intent.variant !== variant || intent.anchor) return;
    intent.open();
    if (available) run();
  }, [intent, tab, variant, available]);
}

export const EditorSurface = createContext<((active: DesignKind | null) => void) | null>(null);

export function useEditorSurface(kind: DesignKind | null) {
  const set = useContext(EditorSurface);
  useLayoutEffect(() => {
    if (!set || !kind) return;
    set(kind);
    return () => set(null);
  }, [set, kind]);
}
