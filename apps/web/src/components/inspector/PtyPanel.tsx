import { Action, Field } from "@/components/ui/Controls";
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
  const ptySessions = useWorkbenchStore((s) => s.ptySessions).filter(
    (p) => !p.worktreeId || p.worktreeId === worktreeId,
  );
  const activePtyId = useWorkbenchStore((s) => s.activePtyId);
  const setActivePtyId = useWorkbenchStore((s) => s.setActivePtyId);
  const createPty = useWorkbenchStore((s) => s.createPty);
  const killPty = useWorkbenchStore((s) => s.killPty);
  const showToast = useWorkbenchStore((s) => s.showToast);

  const primary = useRef<TerminalHandle | null>(null);
  const secondary = useRef<TerminalHandle | null>(null);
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
  const [searchQuery, setSearchQuery] = useState("");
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

  const handleRef =
    secondarySession && focused === secondarySession.id ? secondary : primary;
  const currentPane = useRef(handleRef);
  currentPane.current = handleRef;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        if (containerRef.current?.contains(document.activeElement)) {
          e.preventDefault();
          setSearchOpen(true);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const handleSplit = async (dir: "horizontal" | "vertical") => {
    if (splitDir === dir) {
      setSplitDir("none");
      return;
    }
    const other = ptySessions.find((p) => p.id !== activeSession?.id);
    if (other) {
      setSecondaryPtyId(other.id);
      setSplitDir(dir);
      return;
    }
    if (viewOnly) return;
    try {
      const created = await createPty({ worktreeId: worktreeId ?? undefined });
      setSecondaryPtyId(created.id);
      setSplitDir(dir);
    } catch (e) {
      showToast(String(e), "error");
    }
  };

  const handleKey = (seq: string) => {
    handleRef.current?.sendInput(seq);
    handleRef.current?.focus();
  };

  const handlePaste = async () => {
    try {
      const target = handleRef.current;
      const txt = await platform.clipboard.readText();
      if (txt && target === currentPane.current.current) target?.sendInput(txt);
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : "Clipboard unavailable",
        "error",
      );
    }
  };

  return (
    <div
      ref={containerRef}
      className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]"
    >
      {/* Tab Bar */}
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-2 py-1">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {ptySessions.map((s) => {
            const active = activeSession?.id === s.id;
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
                  onClick={() => setActivePtyId(s.id)}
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
                    <small className="text-[var(--accent-rose)]">
                      {zh ? "退出码" : "Exit"} {s.exitCode ?? "?"}
                    </small>
                  )}
                </Action>
                <Action
                  type="button"
                  hidden={viewOnly}
                  title={t("pty.closeTab")}
                  onClick={() =>
                    void killPty(s.id).catch((e) =>
                      showToast(String(e), "error"),
                    )
                  }
                  className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" />
                </Action>
              </div>
            );
          })}

          <Action
            type="button"
            hidden={viewOnly}
            disabled={viewOnly}
            onClick={() =>
              void createPty({ worktreeId: worktreeId ?? undefined }).catch(
                (e) => showToast(String(e), "error"),
              )
            }
            className="prism-focus inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Plus className="h-3 w-3" />
            <span>{t("pty.newTab")}</span>
          </Action>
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
                    activeSession.title,
                    activeSession.id,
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
                  useTerminalDrawer.getState().queueComposerAttachment(att);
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
            title={
              zh
                ? "搜索终端输出 (Ctrl/Cmd+F)"
                : "Search scrollback (Ctrl/Cmd+F)"
            }
            aria-pressed={searchOpen}
            onClick={() => setSearchOpen((v) => !v)}
            className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Search className="h-3.5 w-3.5" />
          </Action>
          {activeSession?.status === "running" && (
            <span className="font-mono-num hidden shrink-0 items-center gap-1.5 rounded border border-[var(--accent-emerald)]/30 bg-[var(--accent-emerald)]/10 px-2 py-0.5 text-[10px] font-medium text-[var(--accent-emerald)] sm:inline-flex">
              <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-emerald)]" />
              {t("pty.attachedBadge")}
            </span>
          )}
        </div>
      </div>

      {searchOpen && (
        <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px]">
          <Search className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          <Field
            autoFocus
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setSearchOpen(false);
              if (e.key === "Enter" && searchQuery.trim()) {
                (window as unknown as { find?: (q: string) => boolean }).find?.(
                  searchQuery.trim(),
                );
              }
            }}
            placeholder={
              zh
                ? "搜索终端历史输出 (Enter 跳转)…"
                : "Search terminal scrollback (Enter)…"
            }
            className="min-w-0 flex-1 text-[11.5px]"
          />
          <Action
            type="button"
            onClick={() => setSearchOpen(false)}
            className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </Action>
        </div>
      )}

      {/* Terminal viewport (Single or PrismDesign Splitter Dual-Pane) */}
      <div className="min-h-0 flex-1">
        {activeSession ? (
          splitDir !== "none" && secondarySession ? (
            <Splitter
              orientation={splitDir}
              defaultValue={50}
              className="h-full w-full"
            >
              <div
                onFocusCapture={() => focus(activeSession.id)}
                onPointerDownCapture={() => focus(activeSession.id)}
                className="h-full min-h-0 min-w-0 overflow-hidden"
              >
                <TerminalView
                  key={activeSession.id}
                  sessionId={activeSession.id}
                  onHandle={onHandle}
                />
              </div>
              <div
                onFocusCapture={() => focus(secondarySession.id)}
                onPointerDownCapture={() => focus(secondarySession.id)}
                className="relative h-full min-h-0 min-w-0 overflow-hidden border-l border-[var(--border-subtle)]"
              >
                <TerminalView
                  key={secondarySession.id}
                  sessionId={secondarySession.id}
                  onHandle={onSecondary}
                />
              </div>
            </Splitter>
          ) : (
            <TerminalView
              key={activeSession.id}
              sessionId={activeSession.id}
              onHandle={onHandle}
            />
          )
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-[12px] text-[var(--text-muted)]">
            <p>{t("pty.empty")}</p>
            <Action
              type="button"
              hidden={viewOnly}
              disabled={viewOnly}
              onClick={() =>
                void createPty({ worktreeId: worktreeId ?? undefined }).catch(
                  (e) => showToast(String(e), "error"),
                )
              }
              className="prism-focus inline-flex items-center gap-1 rounded-md bg-[var(--btn-primary-bg)] px-3 py-1 text-[11.5px] font-semibold text-[var(--btn-primary-fg)]"
            >
              <Plus className="h-3.5 w-3.5" />
              {t("pty.newTab")}
            </Action>
          </div>
        )}
      </div>

      {!viewOnly && showVirtualKeys && activeSession && (
        <VirtualKeyBar
          key={
            handleRef === secondary ? secondarySession?.id : activeSession.id
          }
          onKey={handleKey}
          onPaste={() => void handlePaste()}
        />
      )}
    </div>
  );
}
