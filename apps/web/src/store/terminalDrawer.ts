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
export { cleanLog as stripAnsi } from "@/components/pty/terminalLog.logic";
import { cleanLog } from "@/components/pty/terminalLog.logic";

export function buildTerminalAttachment(
  snippet: string,
  title?: string,
  sessionId?: string,
): ContextAttachment | null {
  const cleaned = cleanLog(snippet).trim();
  if (!cleaned) return null;
  const lines = cleaned.split("\n");
  const clipped = lines.slice(-80).join("\n").slice(-6000);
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

type RunOrigin={activeNodeId:string|null;activeWorktreeId:string|null;activeThreadId:string|null};
interface TerminalDrawerState {
  open: boolean;
  heightPx: number;
  pendingRunCommand: ({ id: number; command: string } & RunOrigin) | null;
  pendingComposerAttachment: { id: number; attachment: ContextAttachment; scopeKey:string } | null;
  setOpen: (open: boolean) => void;
  toggle: () => void;
  setHeightPx: (px: number, viewportHeight?: number) => void;
  resetHeight: () => void;
  openAndRunCommand: (command: string, origin:RunOrigin) => void;
  consumePendingRunCommand: (id: number) => void;
  queueComposerAttachment: (attachment: ContextAttachment,scopeKey:string) => boolean;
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
  openAndRunCommand: (command,{activeNodeId,activeThreadId,activeWorktreeId}) => {
    const trimmed = command.trim();
    syncRightTerminalTab("open");
    set({
      open: true,
      pendingRunCommand: trimmed ? { id: ++seq, command: trimmed,activeNodeId,activeThreadId,activeWorktreeId } : null,
    });
  },
  consumePendingRunCommand: (id) => {
    if (get().pendingRunCommand?.id === id) {
      set({ pendingRunCommand: null });
    }
  },
  queueComposerAttachment: (attachment,scopeKey) => {
    if(!scopeKey||get().pendingComposerAttachment)return false;
    set({ pendingComposerAttachment: { id: ++seq, attachment,scopeKey } });
    return true;
  },
  consumeComposerAttachment: (id) => {
    if (get().pendingComposerAttachment?.id === id) {
      set({ pendingComposerAttachment: null });
    }
  },
}));
