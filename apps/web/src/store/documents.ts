import { create } from "zustand";
import { LocalDrafts } from "./persistent";

export type Edits =
  | {
      kind: "image";
      data: import("@crackrammer/prism-design-image-editor").ImageDraft;
    }
  | {
      kind: "sheet";
      data: import("@crackrammer/prism-design-spreadsheet").SpreadsheetDraft;
    };
export type Draft = {
  extension?: Record<string,unknown>;
  edits?: Edits;
  content: string;
  original: string;
  revision?: string;
};
export const fileDrafts = new LocalDrafts<Draft>(
  "files",
  (v) => typeof v.content === "string" && typeof v.original === "string",
);
export type DocumentTab = {
  id: string;
  scope: string;
  path: string;
  kind: "file" | "browser" | "plan" | "port";
  folderId?: string;
  threadId?: string;
  turn?: number;
  portId?: string;
  line?: number;
  url?: string;
  local?: File;
  dirty?: boolean;
  saving?: boolean;
};
export const scopeOf = (s: {
  activeNodeId: string | null;
  activeWorktreeId: string | null;
}) => JSON.stringify([s.activeNodeId, s.activeWorktreeId]);
export const useDocuments = create<{
  tabs: DocumentTab[];
  active: string | null;
  focus: (id?: string) => void;
  open: (tab: DocumentTab) => void;
  patch: (id: string, changes: Partial<DocumentTab>) => void;
  close: (id: string) => void;
}>((set) => ({
  tabs: [],
  active: null,
  focus: (id) => set({ active: id ?? null }),
  open: (tab) =>
    set((s) => ({
      tabs: s.tabs.some((t) => t.id === tab.id)
        ? s.tabs.map((t) => (t.id === tab.id ? { ...t, line: tab.line } : t))
        : [...s.tabs, tab],
      active: tab.id,
    })),
  patch: (id, changes) =>
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === id ? { ...t, ...changes } : t)),
    })),
  close: (id) =>
    set((s) => {
      const tab = s.tabs.find((t) => t.id === id);
      if (!tab || tab.saving) return s;
      const tabs = s.tabs.filter((t) => t !== tab);
      return {
        tabs,
        active:
          s.active === id
            ? (tabs.filter((t) => t.scope === tab.scope).at(-1)?.id ?? null)
            : s.active,
      };
    }),
}));
let seq = 0;
export const nextTabId = () => String(++seq);
