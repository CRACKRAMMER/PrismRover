import { create } from "zustand";
import type { ContextAttachment } from "@prism-rover/protocol";

export const TERMINAL_DRAWER_MIN_HEIGHT = 180;
export const TERMINAL_DRAWER_DEFAULT_HEIGHT = 280;
export const TERMINAL_DRAWER_MAX_HEIGHT = 720;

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

function syncRightTerminalTab(action: "open" | "close" | "toggle") {
  if (typeof window === "undefined") return;
  void import("./useWorkbenchStore").then(({ useWorkbenchStore }) => {
    const s = useWorkbenchStore.getState();
    if (window.innerWidth < 768) {
      if (action !== "close") s.setMobileTab("pty");
      return;
    }
    if (action === "open") s.setInspectorTab("pty");
    else if (action === "toggle") s.toggleInspectorTab("pty");
    else if (s.inspectorTab === "pty") s.closeToolTab("pty");
  });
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

let seq = 1;

export const useTerminalDrawer = create<TerminalDrawerState>((set, get) => ({
  open: false,
  heightPx: TERMINAL_DRAWER_DEFAULT_HEIGHT,
  pendingRunCommand: null,
  pendingComposerAttachment: null,
  setOpen: (open) => {
    set({ open });
    syncRightTerminalTab(open ? "open" : "close");
  },
  toggle: () => {
    set((s) => ({ open: !s.open }));
    syncRightTerminalTab("toggle");
  },
  setHeightPx: (px, viewportHeight) => {
    set({ heightPx: clampTerminalDrawerHeight(px, viewportHeight) });
  },
  resetHeight: () => {
    set({ heightPx: TERMINAL_DRAWER_DEFAULT_HEIGHT });
  },
  openAndRunCommand: (command) => {
    const trimmed = command.trim();
    syncRightTerminalTab("open");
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
