import { useInterface } from "@/store/interfacePreferences";
import { modifierSend } from "@/components/canvas/promptInput.logic";
import { usageActive, canUseSettingsKey } from "@/store/navigation.logic";
import { openStarter } from "@/shortcuts/starter";
import {
  useWorkbenchStore as store,
  initialTransport,
} from "@/store/useWorkbenchStore";
import { useDocuments, scopeOf } from "@/store/documents";
import { useSidebarPrefs, sidebarUndo } from "@/store/sidebarPrefs";
import { toggleDone, undoSidebar } from "@/store/threadMarks";
import { activeGit, features } from "@/platform/workspaces";
import { platform } from "@/platform";
import { useKeys } from "@/components/modals/Shortcuts";
import { isDelegatedThread } from "@/components/canvas/needsYou.logic";
import { type ActionId } from "./registry.logic";
import { resolveShortcut, type KeyContext } from "./keymap.logic";
import { chatLocator } from "./reference.logic";
import { writeReference } from "./reference";
import { openNavigator } from "./navigator";
import { dispatchViewAction } from "./actions";
import { isMac, useKeybindings } from "./bindings";
import { adjacent, ChatHistory, type Location } from "./navigation.logic";

type Store = ReturnType<typeof store.getState>;
let history = new ChatHistory();
function observe(s: Store, prev?: Store) {
  if (
    prev &&
    (prev.activeNodeId !== s.activeNodeId || prev.transport !== s.transport)
  ) {
    history = new ChatHistory();
    sidebarUndo.clear();
  }
  if (prev && prev.access !== s.access) sidebarUndo.clear();
  if (
    !s.activeNodeId ||
    !s.activeWorktreeId ||
    s.roverOpen ||
    s.workspaceView !== "chat"
  )
    return;
  if (
    prev &&
    prev.activeThreadId === s.activeThreadId &&
    prev.activeWorktreeId === s.activeWorktreeId &&
    prev.activeNodeId === s.activeNodeId
  )
    return;
  history.visit({ worktree: s.activeWorktreeId, chat: s.activeThreadId });
}
function navigate(s: Store, action: ActionId) {
  const valid = (x: Location) =>
    s.worktrees.some((w) => w.id === x.worktree && w.status === "ready") &&
    (!x.chat ||
      s.threads.some(
        (t) =>
          t.id === x.chat &&
          t.worktreeId === x.worktree &&
          !isDelegatedThread(t),
      ));
  const target =
    action === "workspace.recent"
      ? history.lastOther(s.activeWorktreeId ?? "", valid)
      : history.go(action === "history.back" ? -1 : 1, valid);
  if (!target) return false;
  if (target.chat) void s.selectThread(target.chat);
  else void s.selectWorktree(target.worktree, true);
  return true;
}
const working = (s: Store) => s.threads.find((t) => t.id === s.activeThreadId);
function visibleThreads(s: Store) {
  const ids = new Set(
    s.threads
      .filter(
        (t) =>
          !isDelegatedThread(t) &&
          !t.sideChatParentId &&
          t.id !== "rover_main" &&
          (!t.lifecycle || t.lifecycle === "active"),
      )
      .map((t) => t.id),
  );
  const rows = [
    ...document.querySelectorAll<HTMLElement>(
      ".desktop-layout .side-thread-dnd[data-thread-id]",
    ),
  ];
  const result = Array.from(
    new Set(rows.map((el) => el.dataset.threadId!).filter((id) => ids.has(id))),
  );
  return rows.length || document.querySelector(".desktop-layout .rover-side")
    ? result
    : [...ids];
}
export function cycleChat(direction: 1 | -1, slot?: number) {
  const s = store.getState();
  const ids = visibleThreads(s);
  const target = slot
    ? ids[slot - 1]
    : adjacent(ids, s.activeThreadId, direction);
  if (!target) return false;
  if (s.workspaceView === "chat" && !s.roverOpen && s.activeThreadId === target)
    window.dispatchEvent(new Event("rover-focus-composer"));
  else void s.selectThread(target);
  return true;
}
export function startChat() {
  const s = store.getState();
  const tree =
    s.worktrees.find((w) => w.id === s.activeWorktreeId) ??
    s.worktrees.find((w) => w.isMain) ??
    s.worktrees[0];
  return tree ? openStarter(tree.id) : false;
}
function focusArea(dir: 1 | -1) {
  const areas = [
    [
      ".desktop-layout .rover-side",
      ".side-thread[aria-current], .side-search-kbd, input, button",
    ],
    [
      ".desktop-layout .prompt-box, .desktop-layout .thread-head",
      "[role=textbox], button",
    ],
    [
      ".desktop-layout .document-stage",
      "[aria-selected=true], .document-tabs button, button, input",
    ],
  ];
  const visible = areas.flatMap(([selector, field]) => {
    const roots = Array.from(document.querySelectorAll<HTMLElement>(selector));
    if (selector.includes("prompt-box")) roots.reverse();
    for (const root of roots) {
      if (root.closest("[inert]") || root.getBoundingClientRect().width < 12)
        continue;
      const target = Array.from(root.querySelectorAll<HTMLElement>(field)).find(
        (e) => e.getClientRects().length && !e.matches(":disabled"),
      );
      if (target) return [{ roots, target }];
    }
    return [];
  });
  if (visible.length < 2) return false;
  const i = visible.findIndex((v) =>
    v.roots.some((root) => root.contains(document.activeElement)),
  );
  visible[
    i === -1
      ? dir < 0
        ? visible.length - 1
        : 0
      : (i + visible.length + dir) % visible.length
  ].target.focus({ preventScroll: true });
  return true;
}
export function performAction(
  action: ActionId,
  slot?: number,
  target: HTMLElement | null = null,
): boolean {
  const s = store.getState();
  const wt = s.activeWorktreeId;
  const t = working(s);
  const mobile = innerWidth < 768;
  if (dispatchViewAction(action, slot, target)) return true;
  switch (action) {
    case "chat.unassigned":
    case "workspace":
    case "branch":
    case "file.open":
    case "project.search":
      return openNavigator(action);
    case "editor": {
      const item = target?.closest<HTMLButtonElement>(
        'button[data-file-entry="true"]',
      );
      if (!item || item.disabled) return false;
      item.click();
      return true;
    }
    case "sidebar":
      if (mobile || document.querySelector(".workspace-split[data-temporary]"))
        s.setMobileDrawerOpen(!s.mobileDrawerOpen);
      else s.setSidebarCollapsed(!s.sidebarCollapsed);
      return true;
    case "focus.next":
    case "focus.previous":
      return focusArea(action === "focus.next" ? 1 : -1);
    case "commands":
      s.setModal("cmdKOpen", true);
      return true;
    case "settings":
      s.openSettings();
      return true;
    case "theme":
    case "theme.edit":
      s.openSettings("appearance");
      return true;
    case "theme.cycle":
      s.setThemePreference(
        s.themePreference === "system"
          ? "light"
          : s.themePreference === "light"
            ? "dark"
            : "system",
      );
      return true;
    case "usage":
      s.openSettings("usage");
      return true;
    case "terminal":
      if (!features.terminal || !wt) return false;
      if (mobile) s.setMobileTab(s.mobileTab === "pty" ? "chat" : "pty");
      else s.toggleInspectorTab("pty");
      return true;
    case "panel":
      if (!wt || mobile) return false;
      s.setInspectorOpen(!s.inspectorOpen);
      return true;
    case "diff":
      if (!activeGit(s)) return false;
      s.toggleInspectorTab("diff");
      return true;
    case "browser": {
      if (!wt) return false;
      const docs = useDocuments.getState();
      const open = docs.tabs.some(
        (tab) =>
          tab.id === docs.active &&
          tab.scope === scopeOf(s) &&
          tab.kind === "browser",
      );
      if (open && s.inspectorOpen) s.setInspectorOpen(false);
      else s.openBrowser();
      return true;
    }
    case "panel.reopen":
      return s.reopenLastClosedTab();
    case "policy": {
      const choice = document.querySelector<HTMLButtonElement>(
        ".prompt-box .policy-trigger:enabled",
      );
      if (!choice || !choice.getClientRects().length) return false;
      choice.click();
      return true;
    }
    case "overview": {
      const button =
        document.querySelector<HTMLButtonElement>(".overview-trigger");
      if (!button || button.disabled) return false;
      button.click();
      return true;
    }
    case "hosts":
      s.setModal("nodeManagerOpen", true);
      return true;
    case "find":
      if (
        target?.closest(
          ".xterm, [data-pty-panel], .terminal-drawer, .patch-review",
        )
      )
        return false;
      if (!t || !document.querySelector(".thread-events, .empty-chat-pane"))
        return false;
      window.dispatchEvent(new Event("rover-find-in-thread"));
      return true;
    case "chat.copy":
      if (s.workspaceView !== "chat" || s.roverOpen || !t) return false;
      return writeReference(chatLocator(t.id), "chat");
    case "chat.done":
      if (!t || s.workspaceView !== "chat" || s.roverOpen) return false;
      return toggleDone(t);
    case "chat.undo":
      return undoSidebar();
    case "chat.pin":
      if (!t || isDelegatedThread(t) || t.id === "rover_main") return false;
      useSidebarPrefs.getState().togglePinThread(s.activeNodeId, t.id);
      return true;
    case "chat.next":
    case "chat.previous":
    case "chat.slot":
      return cycleChat(action === "chat.previous" ? -1 : 1, slot);
    case "chat.new":
      return startChat();
    case "chat.local": {
      const id = initialTransport.localId;
      if (!id || !s.nodes.some((n) => n.id === id)) return false;
      if (id === s.activeNodeId) return startChat();
      void s.selectNode(id).then(() => {
        if (store.getState().activeNodeId === id) startChat();
      });
      return true;
    }
    case "workspace.recent":
    case "history.back":
    case "history.forward":
      return navigate(s, action);
    default:
      return false;
  }
}

function keyContext(s: Store, el: HTMLElement | null): KeyContext {
  const model = !!document.querySelector(".runtime-picker");
  const composer = el?.closest(".prompt-box");
  const terminal = !!el?.closest(".xterm, [data-pty-panel], .terminal-drawer");
  const preview = !!el?.closest("[data-browser-preview]");
  const editable = !!el?.closest(
    "input,textarea,select,[contenteditable=true],[role=textbox],.cm-editor,.monaco-editor",
  );
  const status = working(s)?.status;
  // A focused recorder owns even globally bound accelerators. Dispatching
  // Mod+U here would unmount the editor before it can report a conflict.
  const blocked =
    !!el?.closest('.key-record[aria-pressed="true"]') ||
    !!document.querySelector(
      "dialog[open],[aria-modal=true]:not([hidden]),.composer-options,.project-reference",
    ) ||
    (!model &&
      !!document.querySelector(
        ".rover-root [role=menu]:not([hidden]),.runtime-menu",
      ));
  return {
    mac: isMac,
    mobile: platform.isMobileOS,
    terminal,
    preview,
    editable,
    patchFind: !!el?.closest(".patch-find"),
    blocked,
    model,
    composer: !!composer,
    initial: !!composer?.classList.contains("starter"),
    empty: !!composer?.querySelector(".rich-message[data-empty]"),
    running:
      !!s.activeThreadId &&
      s.workspaceView === "chat" &&
      (status === "working" || status === "blocked"),
    usage: usageActive(s),
    panel: s.inspectorOpen,
    upload: useKeys.getState().upload,
  };
}
export function installWorkbenchKeys() {
  observe(store.getState());
  const stop = store.subscribe(observe);
  let imeEnd = -Infinity;
  const compositionEnd = () => {
    imeEnd = performance.now();
  };
  document.addEventListener("compositionend", compositionEnd, true);
  const handler = (e: KeyboardEvent) => {
    if (e.key === "Enter" && performance.now() - imeEnd < 40) return;
    if (
      e.isComposing ||
      e.keyCode === 229 ||
      e.defaultPrevented ||
      e.repeat ||
      e.getModifierState?.("AltGraph")
    )
      return;
    const s = store.getState();
    if (
      !e.altKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      e.key !== "Escape" &&
      !/^F\d+$/.test(e.key) &&
      !usageActive(s)
    )
      return;
    const el = e.target instanceof HTMLElement ? e.target : null;
    const context = keyContext(s, el);
    if (context.blocked || (s.settingsOpen && e.key === "Escape")) return;
    if (
      e.key === "Escape" &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.shiftKey &&
      !e.metaKey
    ) {
      if (
        context.terminal ||
        context.preview ||
        el?.closest(".document-stage,.request-dock,.assistant-selection-bar") ||
        document.querySelector(
          ".assistant-selection-bar, .format-panel, .document-add-menu, .side-context-menu, .runtime-menu, .decision-dock, .thread-find, .patch-find, .btw-card, .document-stage.expanded",
        )
      )
        return;
      if (s.inspectorOpen && document.querySelector(".workspace-split[data-sheet]")) {
        s.setInspectorOpen(false);
        e.preventDefault();
        e.stopPropagation();
        return;
      }
    }
    if(context.composer && el?.closest(".rich-message") && modifierSend(e,isMac,useInterface.getState().sendKey))return;
    const rule = resolveShortcut(e, context, useKeybindings.getState());
    if (!rule || (s.settingsOpen && !canUseSettingsKey(rule.action, !!context.usage))) return;
    if (rule.action === "stash" && el?.closest(".document-stage")) return;
    if (performAction(rule.action, rule.slot, el)) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  window.addEventListener("keydown", handler, true);
  return () => {
    stop();
    window.removeEventListener("keydown", handler, true);
    document.removeEventListener("compositionend", compositionEnd, true);
  };
}
