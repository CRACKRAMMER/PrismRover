import { create } from "zustand";
import type { ContextAttachment } from "@prism-rover/protocol";
import { LocalDrafts } from "./persistent";

export const TERMINAL_DRAWER_MIN_HEIGHT = 180;
export const TERMINAL_DRAWER_DEFAULT_HEIGHT = 280;
export const TERMINAL_DRAWER_MAX_HEIGHT = 720;

const persisted = new LocalDrafts<{ open: boolean; heightPx: number }>(
  "terminal-drawer",
  (v) =>
    typeof v.open === "boolean" &&
    typeof v.heightPx === "number" &&
    Number.isFinite(v.heightPx),
);

export function clampTerminalDrawerHeight(
  px: number,
  viewportHeight?: number,
): number {
  const maxByViewport = viewportHeight
    ? Math.max(
        TERMINAL_DRAWER_MIN_HEIGHT,
        Math.min(TERMINAL_DRAWER_MAX_HEIGHT, Math.floor(viewportHeight * 0.68)),
      )
    : TERMINAL_DRAWER_MAX_HEIGHT;
  return Math.max(
    TERMINAL_DRAWER_MIN_HEIGHT,
    Math.min(maxByViewport, Math.round(px)),
  );
}

/** Strips ANSI CSI/OSC escape sequences so terminal excerpts read cleanly in chat prompts. */
export function stripAnsi(raw: string): string {
  return raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

export function buildTerminalAttachment(
  snippet: string,
  title?: string,
  sessionId?: string,
): ContextAttachment | null {
  const cleaned = stripAnsi(snippet).trim();
  if (!cleaned) return null;
  const lines = cleaned.split("\n");
  const clipped =
    lines.length > 80
      ? lines.slice(-80).join("\n")
      : cleaned.length > 6000
        ? cleaned.slice(-6000)
        : cleaned;
  const head = (title?.trim() || "Terminal").slice(0, 28);
  return {
    type: "terminal",
    label: `${head} (${lines.length}L)`,
    sourceId: sessionId,
    snippet: clipped,
    content: clipped,
  };
}

interface TerminalDrawerState {
  open: boolean;
  heightPx: number;
  pendingRunCommand: { id: number; command: string } | null;
  pendingComposerAttachment: { id: number; attachment: ContextAttachment } | null;
  setOpen: (open: boolean) => void;
  toggle: () => void;
  setHeightPx: (px: number, viewportHeight?: number) => void;
  resetHeight: () => void;
  openAndRunCommand: (command: string) => void;
  consumePendingRunCommand: (id: number) => void;
  queueComposerAttachment: (attachment: ContextAttachment) => void;
  consumeComposerAttachment: (id: number) => void;
}

const initial = persisted.get("desktop") ?? {
  open: false,
  heightPx: TERMINAL_DRAWER_DEFAULT_HEIGHT,
};

let seq = 1;

export const useTerminalDrawer = create<TerminalDrawerState>((set, get) => ({
  open: initial.open,
  heightPx: clampTerminalDrawerHeight(initial.heightPx),
  pendingRunCommand: null,
  pendingComposerAttachment: null,
  setOpen: (open) => {
    const heightPx = get().heightPx;
    persisted.set("desktop", { open, heightPx });
    set({ open });
  },
  toggle: () => {
    const next = !get().open;
    const heightPx = get().heightPx;
    persisted.set("desktop", { open: next, heightPx });
    set({ open: next });
  },
  setHeightPx: (px, viewportHeight) => {
    const heightPx = clampTerminalDrawerHeight(px, viewportHeight);
    persisted.set("desktop", { open: get().open, heightPx });
    set({ heightPx });
  },
  resetHeight: () => {
    persisted.set("desktop", {
      open: get().open,
      heightPx: TERMINAL_DRAWER_DEFAULT_HEIGHT,
    });
    set({ heightPx: TERMINAL_DRAWER_DEFAULT_HEIGHT });
  },
  openAndRunCommand: (command) => {
    const trimmed = command.trim();
    const heightPx = get().heightPx;
    persisted.set("desktop", { open: true, heightPx });
    set({
      open: true,
      pendingRunCommand: trimmed ? { id: ++seq, command: trimmed } : null,
    });
  },
  consumePendingRunCommand: (id) => {
    if (get().pendingRunCommand?.id === id) {
      set({ pendingRunCommand: null });
    }
  },
  queueComposerAttachment: (attachment) => {
    set({ pendingComposerAttachment: { id: ++seq, attachment } });
  },
  consumeComposerAttachment: (id) => {
    if (get().pendingComposerAttachment?.id === id) {
      set({ pendingComposerAttachment: null });
    }
  },
}));
