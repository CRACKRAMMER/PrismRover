import { create } from "zustand";

export interface ClosedDocTabSnapshot {
  id: string;
  scope: string;
  kind: "file" | "browser" | "plan" | "port";
  path: string;
  line?: number;
  folderId?: string;
  url?: string;
  threadId?: string;
  turn?: number;
  portId?: string;
}

export type ClosedRightTab =
  | { kind: "tool"; tabId: string; closedAt: number }
  | { kind: "doc"; tab: ClosedDocTabSnapshot; closedAt: number };

const MAX_CLOSED_PER_SCOPE = 15;

export function entryKey(entry: ClosedRightTab): string {
  return entry.kind === "tool" ? `tool:${entry.tabId}` : `doc:${entry.tab.id}`;
}

export interface ClosedTabsState {
  byScope: Record<string, ClosedRightTab[]>;
  pushClosed: (scope: string, entry: ClosedRightTab) => void;
  popClosed: (scope: string) => ClosedRightTab | undefined;
  peekClosed: (scope: string) => ClosedRightTab | undefined;
  clearScope: (scope: string) => void;
}

export const useClosedTabsStore = create<ClosedTabsState>((set, get) => ({
  byScope: {},
  pushClosed: (scope, entry) => {
    set((s) => {
      const prev = s.byScope[scope] ?? [];
      const key = entryKey(entry);
      const deduped = prev.filter((item) => entryKey(item) !== key);
      const next = [...deduped, entry].slice(-MAX_CLOSED_PER_SCOPE);
      return { byScope: { ...s.byScope, [scope]: next } };
    });
  },
  popClosed: (scope) => {
    const stack = get().byScope[scope];
    if (!stack || stack.length === 0) return undefined;
    const last = stack[stack.length - 1];
    set((s) => ({
      byScope: { ...s.byScope, [scope]: stack.slice(0, -1) },
    }));
    return last;
  },
  peekClosed: (scope) => {
    const stack = get().byScope[scope];
    return stack && stack.length > 0 ? stack[stack.length - 1] : undefined;
  },
  clearScope: (scope) => {
    set((s) => {
      if (!(scope in s.byScope)) return s;
      const next = { ...s.byScope };
      delete next[scope];
      return { byScope: next };
    });
  },
}));
