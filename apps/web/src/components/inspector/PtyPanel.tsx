import { useKeyActions } from "@/shortcuts/actions";
import { adjacent } from "@/shortcuts/navigation.logic";
import { useShortcutHint } from "@/shortcuts/bindings";
import { TerminalFind } from "../pty/TerminalFind";
import {TerminalActions} from "../pty/TerminalActions";
import {useTerminalViews,terminalKey} from "@/store/terminalViews";
import { Action } from "@/components/ui/Controls";
import { Splitter } from "@crackrammer/prism-design-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AtSign,
  ClipboardPaste,
  Columns2,
  Plus,
  Rows2,
  Search,
  Terminal,
  X,
} from "lucide-react";
import {
  buildTerminalAttachment,
  useTerminalDrawer,
} from "@/store/terminalDrawer";
import {
  TerminalView,
  type TerminalHandle,
} from "@/components/pty/LazyTerminal";
import { platform } from "@/platform";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

export function terminalSequence(key: string, ctrl: boolean, alt: boolean) {
  if (/^\x1b\[[ABCD]$/.test(key) && (ctrl || alt))
    return "\x1b[1;" + (1 + Number(ctrl) * 4 + Number(alt) * 2) + key.at(-1);
  if (ctrl && /^[a-z@\[\\\]\^_ ]$/i.test(key))
    key = String.fromCharCode(key.toUpperCase().charCodeAt(0) & 31);
  return (alt ? "\x1b" : "") + key;
}

function VirtualKeyBar({
  onKey,
  onPaste,
}: {
  onKey: (seq: string) => void;
  onPaste: () => void;
}) {
  const t = useT();
  const [ctrlSticky, setCtrlSticky] = useState(false);
  const [altSticky, setAltSticky] = useState(false);

  const sendChar = (normal: string) => {
    onKey(terminalSequence(normal, ctrlSticky, altSticky));
    setCtrlSticky(false);
    setAltSticky(false);
  };

  const keys: Array<{
    label: string;
    action: () => void;
    active?: boolean;
    danger?: boolean;
  }> = [
    { label: "Esc", action: () => sendChar("\x1b") },
    { label: "Tab", action: () => sendChar("\t") },
    {
      label: "Ctrl",
      action: () => setCtrlSticky((v) => !v),
      active: ctrlSticky,
    },
    { label: "Alt", action: () => setAltSticky((v) => !v), active: altSticky },
    { label: "↑", action: () => sendChar("\x1b[A") },
    { label: "↓", action: () => sendChar("\x1b[B") },
    { label: "←", action: () => sendChar("\x1b[D") },
    { label: "→", action: () => sendChar("\x1b[C") },
    { label: "Ctrl+C", action: () => sendChar("\x03"), danger: true },
    { label: "Ctrl+D", action: () => sendChar("\x04") },
    { label: "Ctrl+Z", action: () => sendChar("\x1a") },
    ...(ctrlSticky || altSticky
      ? Array.from("abcdefghijklmnopqrstuvwxyz", (label) => ({
          label,
          action: () => sendChar(label),
        }))
      : []),
    { label: "/", action: () => sendChar("/") },
    { label: "|", action: () => sendChar("|") },
    { label: "~", action: () => sendChar("~") },
  ];

  return (
    <div
      className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-t border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-2 py-1.5"
      aria-label="Android virtual terminal keys"
    >
      {keys.map((k) => (
        <Action
          key={k.label}
          type="button"
          aria-pressed={k.active}
          onMouseDown={(e) => e.preventDefault()}
          onClick={k.action}
          className={`font-mono-num shrink-0 rounded-md border px-2.5 py-1.5 text-[11.5px] font-medium active:scale-95 ${
            k.active
              ? "border-[var(--accent-sky)] bg-[var(--accent-sky)]/15 text-[var(--accent-sky)]"
              : k.danger
                ? "border-[var(--accent-rose)]/35 bg-[var(--bg-surface)] text-[var(--accent-rose)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)]"
          }`}
        >
          {k.label}
        </Action>
      ))}
      <Action
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={onPaste}
        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] active:scale-95"
      >
        <ClipboardPaste className="h-3.5 w-3.5 text-[var(--accent-sky)]" />
        <span>{t("pty.paste")}</span>
      </Action>
    </div>
  );
}

export function PtyPanel({
  folderId,
  showVirtualKeys = false,
}: {
  folderId?: string;
  showVirtualKeys?: boolean;
}) {
  const t = useT();
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const worktreeId = useWorkbenchStore((s) => folderId ?? s.activeWorktreeId);
  const node = useWorkbenchStore(s=>s.activeNodeId);
  const prefs = useTerminalViews(s=>s.prefs);
  const all = useWorkbenchStore((s) => s.ptySessions).filter(
    (p) => !p.internalMirror && (!p.worktreeId || p.worktreeId === worktreeId),
  );
  const ptySessions=all.filter(p=>prefs[terminalKey(node,p.id)]!=="hidden");
  const hidden=all.filter(p=>prefs[terminalKey(node,p.id)]==="hidden"&&p.status==="running");
  const activePtyId = useWorkbenchStore((s) => s.activePtyId);
  const setActivePtyId = useWorkbenchStore((s) => s.setActivePtyId);
  const createPty = useWorkbenchStore((s) => s.createPty);
  const closePtyTab = useWorkbenchStore((s) => s.closePtyTab);
  const showToast = useWorkbenchStore((s) => s.showToast);

  const primary = useRef<TerminalHandle | null>(null);
  const secondary = useRef<TerminalHandle | null>(null);
  const [slot,setSlot]=useState<HTMLDivElement|null>(null);
  const [focused, focus] = useState<string>();
  const onHandle = useCallback((h: TerminalHandle | null) => {
    primary.current = h;
  }, []);
  const onSecondary = useCallback((h: TerminalHandle | null) => {
    secondary.current = h;
  }, []);

  const [splitDir, setSplitDir] = useState<"none" | "horizontal" | "vertical">(
    "none",
  );
  const [secondaryPtyId, setSecondaryPtyId] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchKey = useShortcutHint("find");
  const creating = useRef(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const activeSession =
    ptySessions.find((p) => p.id === activePtyId) ?? ptySessions[0];
  const secondarySession =
    splitDir !== "none"
      ? (ptySessions.find(
          (p) => p.id === secondaryPtyId && p.id !== activeSession?.id,
        ) ??
        ptySessions.find((p) => p.id !== activeSession?.id) ??
        null)
      : null;

  // Keep the same physical Splitter slot when collapsing either half. A
  // reparented TerminalView would detach the lease and replay all output.
  const reversed=!!activeSession && activeSession.id===secondaryPtyId;
  const firstPane=reversed ? secondarySession : activeSession;
  const lastPane=reversed ? activeSession : secondarySession;
  const focusedSession=secondarySession && focused===secondarySession.id ? secondarySession : activeSession;
  const handleRef=lastPane && lastPane.id===focusedSession?.id ? secondary : primary;
  const transport = useWorkbenchStore(s => s.transport);
  const owner = useTerminalViews(s => s.owners.find(o =>
    o.transport === transport && o.sessionId === focusedSession?.id));
  const canSend = !!owner && owner.viewId === handleRef.current?.viewId && focusedSession?.status === "running" && !viewOnly;
  const currentPane = useRef(handleRef);
  currentPane.current = handleRef;
  const selectPane = (id:string) => {
    focus(id);
    // Selecting an already visible session must preserve both control leases.
    const visible = id===lastPane?.id ? secondary : id===firstPane?.id ? primary : null;
    if (!visible) setActivePtyId(id);
    else if (!platform.isMobileOS) visible.current?.focus();
  };
  const openShell = async () => {
    if(creating.current || viewOnly)return;
    creating.current=true;
    try { await createPty({worktreeId:worktreeId??undefined}); }
    catch(error){showToast(String(error),"error");}
    finally {creating.current=false;}
  };

  const handleSplit = async (dir: "horizontal" | "vertical") => {
    if (splitDir === dir) {
      if (focusedSession) setActivePtyId(focusedSession.id);
      setSplitDir("none");
      return;
    }
    const other = secondarySession ?? ptySessions.find((p) => p.id !== activeSession?.id);
    if (other) {
      if(!reversed) setSecondaryPtyId(other.id);
      setSplitDir(dir);
      return;
    }
    if (creating.current || viewOnly) return;
    creating.current=true;
    try {
      const created = await createPty({ worktreeId: worktreeId ?? undefined, keepSelection:true });
      const current = useWorkbenchStore.getState();
      if (!containerRef.current || current.transport !== transport || current.activePtyId !== activePtyId) return;
      focus(created.id);
      if (!reversed) setSecondaryPtyId(created.id);
      setSplitDir(dir);
    } catch (e) {
      showToast(String(e), "error");
    } finally {creating.current=false;}
  };

  useKeyActions(({action,target})=>{
    if(!target || !containerRef.current?.contains(target))return false;
    if(action==="find"){
      setSearchOpen(true);
      containerRef.current.querySelector<HTMLInputElement>(".term-find input")?.select();
      return true;
    }
    if(target.closest(".term-find, input:not(.xterm-helper-textarea), textarea:not(.xterm-helper-textarea)"))return false;
    switch(action){
      case "terminal.split":
      case "terminal.vertical":
        if(!activeSession || viewOnly) return false;
        void handleSplit(action==="terminal.split"?"horizontal":"vertical");return true;
      case "terminal.close":
        if (!focusedSession) return false;
        closePtyTab(focusedSession.id);
        return true;
      case "terminal.new":
        if (viewOnly) return false;
        void openShell();return true;
      case "terminal.next":
      case "terminal.previous": {
        const next=adjacent(ptySessions.map(s=>s.id),focusedSession?.id??null,action==="terminal.next"?1:-1);
        if (!next) return false;
        selectPane(next);return true;
      }
      default:return false;
    }
  });
  useEffect(()=>{if(!focusedSession)setSearchOpen(false)},[focusedSession?.id]);

  const handleKey = (seq: string) => {
    if (!canSend) return;
    handleRef.current?.sendInput(seq);
    // A hardware-style key should not bring up the IME and resize both panes.
    if (!platform.isMobileOS) handleRef.current?.focus();
  };

  const handlePaste = async () => {
    try {
      const target = handleRef.current;
      const txt = await platform.clipboard.readText();
      if (txt && target === currentPane.current.current && owner && useTerminalViews.getState().owners.includes(owner)) {
        target?.sendInput(txt);
      }
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : "Clipboard unavailable",
        "error",
      );
    }
  };

  const renderPane = (session: NonNullable<typeof activeSession>, index: 0 | 1) => {
    const current = session.id === focusedSession?.id;
    return (
      <div
        key={session.id}
        role="group"
        aria-label={session.title}
        aria-current={current}
        onFocusCapture={() => focus(session.id)}
        onPointerDownCapture={() => focus(session.id)}
        className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
      >
        {secondarySession && <div className={current ?
          "flex shrink-0 items-center gap-1.5 bg-[var(--accent-sky)]/10 px-2 py-1 text-[11px] font-medium text-[var(--accent-sky)]" :
          "flex shrink-0 items-center gap-1.5 bg-[var(--bg-sidebar)] px-2 py-1 text-[11px] text-[var(--text-muted)]"}>
          <Terminal aria-hidden size={12} className="shrink-0" />
          <span className="truncate">{session.title}</span>
          {current && <span className="ml-auto shrink-0">{zh ? "已选中" : "Selected"}</span>}
        </div>}
        <div className="min-h-0 flex-1">
          <TerminalView
            actionsSlot={secondarySession ? undefined : slot}
            sessionId={session.id}
            ended={session.status === "exited"}
            onHandle={index === 0 ? onHandle : onSecondary}
          />
        </div>
      </div>
    );
  };

  return (
    <div
      data-pty-panel="" ref={containerRef}
      className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]"
    >
      {/* Tab Bar */}
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-2 py-1">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {ptySessions.map((s) => {
            const active = focusedSession?.id === s.id;
            return (
              <div
                key={s.id}
                className={`flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] transition-colors ${
                  active
                    ? "border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)]"
                    : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Action
                  type="button"
                  aria-pressed={active}
                  onClick={() => selectPane(s.id)}
                  className="flex items-center gap-1.5"
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      s.status === "running"
                        ? "bg-[var(--accent-emerald)]"
                        : "bg-[var(--text-muted)]"
                    }`}
                  />
                  <Terminal className="h-3 w-3 text-[var(--text-muted)]" />
                  <span className="font-mono-num max-w-[140px] truncate">
                    {s.title}
                  </span>
                  {s.status === "exited" && (
                    <small className={s.exitCode === 0 ? "text-[var(--text-muted)]" : "text-[var(--accent-rose)]"}>
                      {zh ? "退出码" : "Exit"} {s.exitCode ?? "?"}
                    </small>
                  )}
                </Action>
                <Action
                  type="button"
                  title={s.status === "exited" ? (zh ? "关闭终端日志" : "Close terminal log") : t("pty.closeTab")}
                  aria-label={s.status === "exited" ? (zh ? "关闭终端日志" : "Close terminal log") : t("pty.closeTab")}
                  onClick={()=>closePtyTab(s.id)}
                  className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" />
                </Action>
              </div>
            );
          })}

          {!viewOnly&&!!activeSession&&<Action
            type="button"
            onClick={() => void openShell()}
            className="prism-focus inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Plus className="h-3 w-3" />
            <span>{t("pty.newTab")}</span>
          </Action>}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {!viewOnly && activeSession && (
            <>
              <Action
                type="button"
                title={
                  zh
                    ? "将终端输出引用至输入框"
                    : "Attach terminal output to prompt"
                }
                onClick={() => {
                  const sel = handleRef.current?.getSelection() ?? "";
                  const raw =
                    sel || (handleRef.current?.getRecentOutput(35) ?? "");
                  const att = buildTerminalAttachment(
                    raw,
                    focusedSession?.title,
                    focusedSession?.id,
                  );
                  if (!att) {
                    showToast(
                      zh
                        ? "当前终端暂无可引用的输出内容"
                        : "No terminal output to attach",
                      "info",
                    );
                    return;
                  }
                  const {activeNodeId,activeThreadId}=useWorkbenchStore.getState();
                  if(!activeThreadId||!useTerminalDrawer.getState().queueComposerAttachment(att,JSON.stringify([activeNodeId,activeThreadId]))){
                    showToast(zh?"请先选择可用的对话。":"Select an available conversation first.","info");
                    return;
                  }
                  if (window.innerWidth < 768)
                    useWorkbenchStore.getState().setMobileTab("chat");
                  showToast(
                    zh
                      ? "已引用终端输出至输入框"
                      : "Attached terminal output to prompt",
                    "success",
                  );
                }}
                className="flex h-6 w-6 items-center justify-center rounded border border-transparent text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-sky)]"
              >
                <AtSign className="h-3.5 w-3.5" />
              </Action>
              <Action
                type="button"
                title={zh ? "左右分屏终端" : "Split terminal horizontally"}
                aria-pressed={splitDir === "horizontal"}
                onClick={() => void handleSplit("horizontal")}
                className={`flex h-6 w-6 items-center justify-center rounded border ${
                  splitDir === "horizontal"
                    ? "border-[var(--accent-sky)] bg-[var(--accent-sky)]/15 text-[var(--accent-sky)]"
                    : "border-transparent text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Columns2 className="h-3.5 w-3.5" />
              </Action>
              <Action
                type="button"
                title={zh ? "上下分屏终端" : "Split terminal vertically"}
                aria-pressed={splitDir === "vertical"}
                onClick={() => void handleSplit("vertical")}
                className={`flex h-6 w-6 items-center justify-center rounded border ${
                  splitDir === "vertical"
                    ? "border-[var(--accent-sky)] bg-[var(--accent-sky)]/15 text-[var(--accent-sky)]"
                    : "border-transparent text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Rows2 className="h-3.5 w-3.5" />
              </Action>
            </>
          )}
          <Action
            type="button"
            title={(zh?"搜索终端近期输出":"Search recent output")+(searchKey?" ("+searchKey+")":"")}
            aria-pressed={searchOpen}
            onClick={() => setSearchOpen((v) => !v)}
            className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Search className="h-3.5 w-3.5" />
          </Action>
        </div>
      </div>
      <TerminalActions slot={setSlot} target={focusedSession??undefined} hidden={hidden} worktreeId={worktreeId}/>

      {searchOpen && focusedSession && (
        <TerminalFind key={JSON.stringify([node,focusedSession.id])} zh={zh} handle={handleRef}
          onClose={()=>{setSearchOpen(false);if (!platform.isMobileOS) handleRef.current?.focus();}}/>
      )}

      {/* Terminal viewport (Single or PrismDesign Splitter Dual-Pane) */}
      <div className="min-h-0 flex-1">
        {activeSession ? (
          <Splitter
            orientation={splitDir==="vertical"?"vertical":"horizontal"}
            defaultValue={50}
            disabled={!secondarySession}
            className="pty-split h-full w-full"
            data-single={!secondarySession ? (firstPane ? "first":"second") : undefined}
          >
            {firstPane ? renderPane(firstPane, 0) : null}
            {lastPane ? renderPane(lastPane, 1) : null}
          </Splitter>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-[12px] text-[var(--text-muted)]">
            <p>{hidden.length?(zh?"从后台列表重新打开终端":"Reopen a shell from Background"):viewOnly?(zh?"暂无可观察的终端":"No running terminals to watch"):t("pty.empty")}</p>
            {!viewOnly&&<Action
              type="button"
              hidden={viewOnly}
              disabled={viewOnly}
              onClick={() => void openShell()}
              className="prism-focus inline-flex items-center gap-1 rounded-md bg-[var(--btn-primary-bg)] px-3 py-1 text-[11.5px] font-semibold text-[var(--btn-primary-fg)]"
            >
              <Plus className="h-3.5 w-3.5" />
              {t("pty.newTab")}
            </Action>}
          </div>
        )}
      </div>

      {showVirtualKeys && canSend && (
        <VirtualKeyBar
          key={owner.viewId + "/" + owner.controlEpoch}
          onKey={handleKey}
          onPaste={() => void handlePaste()}
        />
      )}
    </div>
  );
}
