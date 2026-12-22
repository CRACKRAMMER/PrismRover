import { create } from "zustand";
import type { ContextAttachment } from "@prism-rover/protocol";
import type { JSONContent } from "@tiptap/core";
import { LocalDrafts } from "./persistent";

export const MAX_PROMPT_STASH_ENTRIES = 20;

export interface PromptStashEntry {
  id: string;
  scopeKey: string;
  createdAt: string;
  text: string;
  doc?: JSONContent;
  attachments: ContextAttachment[];
  mode: "plan" | "execute";
  grillMe?: boolean;
  preview: string;
}

const storage = new LocalDrafts<{ entries: PromptStashEntry[] }>(
  "prompt-stash",
  (v) => Array.isArray(v.entries),
);

function loadEntries(): PromptStashEntry[] {
  return storage.get("all")?.entries ?? [];
}

function saveEntries(entries: PromptStashEntry[]) {
  storage.set("all", { entries });
}

function makePreview(text: string, attachments: ContextAttachment[]): string {
  const clean = text.replace(/\[\[ref:[a-z0-9]+\]\]/g, "").trim();
  if (clean) return clean.replace(/\s+/g, " ").slice(0, 120);
  if (attachments.length > 0) {
    return attachments
      .slice(0, 3)
      .map((a) => a.label)
      .join(", ");
  }
  return "";
}

interface PromptStashState {
  entries: PromptStashEntry[];
  stash: (input: {
    scopeKey: string;
    text: string;
    doc?: JSONContent;
    attachments: ContextAttachment[];
    mode: "plan" | "execute";
    grillMe?: boolean;
  }) => PromptStashEntry | null;
  pop: (id: string) => PromptStashEntry | null;
  remove: (id: string) => void;
  clearScope: (scopeKey: string) => void;
}

export const usePromptStash = create<PromptStashState>((set, get) => ({
  entries: loadEntries(),
  stash: (input) => {
    const preview = makePreview(input.text, input.attachments);
    if (!preview) return null;
    const entry: PromptStashEntry = {
      id: `stash_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      scopeKey: input.scopeKey,
      createdAt: new Date().toISOString(),
      text: input.text,
      doc: input.doc,
      attachments: input.attachments,
      mode: input.mode,
      grillMe: input.grillMe,
      preview,
    };
    const next = [entry, ...get().entries].slice(0, MAX_PROMPT_STASH_ENTRIES);
    saveEntries(next);
    set({ entries: next });
    return entry;
  },
  pop: (id) => {
    const found = get().entries.find((e) => e.id === id) ?? null;
    if (!found) return null;
    const next = get().entries.filter((e) => e.id !== id);
    saveEntries(next);
    set({ entries: next });
    return found;
  },
  remove: (id) => {
    const next = get().entries.filter((e) => e.id !== id);
    saveEntries(next);
    set({ entries: next });
  },
  clearScope: (scopeKey) => {
    const next = get().entries.filter((e) => e.scopeKey !== scopeKey);
    saveEntries(next);
    set({ entries: next });
  },
}));
