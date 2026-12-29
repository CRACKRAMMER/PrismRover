import { create } from "zustand";
import { DocumentDrafts } from "./documentDrafts";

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
export const fileDrafts = new DocumentDrafts();
export type DocumentTab = {
  id: string;
  scope: string;
  path: string;
  kind: "file" | "browser" | "plan" | "port" | "delegation" | "plugin";
  plugin?:import("@/components/plugins/plugin.logic").PluginTab;
  continuationRevision?: number;
  refreshRequest?: number;
  ownerThreadId?: string;
  folderId?: string;
  threadId?: string;
  turn?: number;
  portId?: string;
  line?: number;
  url?: string;
  requestedUrl?: string;
  browserSessionId?: string;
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
        ? s.tabs.map((t) => {
            if (t.id !== tab.id) return t;
            if (tab.kind === "plan" || tab.kind === "delegation") return { ...t, path: tab.path };
            return tab.line===undefined ? t : { ...t, line: tab.line };
          })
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
      fileDrafts.close(id);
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
