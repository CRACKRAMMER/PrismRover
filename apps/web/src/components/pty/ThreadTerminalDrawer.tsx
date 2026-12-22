import { useCallback, useEffect, useRef, useState } from "react";
import { Splitter } from "@crackrammer/prism-design-react";
import {
  AtSign,
  ChevronDown,
  Columns2,
  Plus,
  Rows2,
  Search,
  SquareTerminal,
  Terminal,
  X,
} from "lucide-react";
import { Action, Field } from "@/components/ui/Controls";
import { TerminalView, type TerminalHandle } from "@/components/pty/LazyTerminal";
import {
  buildTerminalAttachment,
  useTerminalDrawer,
} from "@/store/terminalDrawer";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

export function ThreadTerminalDrawer({
  worktreeId,
}: {
  worktreeId?: string;
}) {
  const t = useT();
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const storeWorktreeId = useWorkbenchStore((s) => s.activeWorktreeId);
  const activeWorktreeId = worktreeId ?? storeWorktreeId ?? undefined;
  const ptySessions = useWorkbenchStore((s) => s.ptySessions).filter(
    (p) => !p.internalMirror && (!p.worktreeId || p.worktreeId === activeWorktreeId),
  );
  const activePtyId = useWorkbenchStore((s) => s.activePtyId);
  const setActivePtyId = useWorkbenchStore((s) => s.setActivePtyId);
  const createPty = useWorkbenchStore((s) => s.createPty);
  const killPty = useWorkbenchStore((s) => s.killPty);
  const showToast = useWorkbenchStore((s) => s.showToast);

  const open = useTerminalDrawer((s) => s.open);
  const heightPx = useTerminalDrawer((s) => s.heightPx);
  const setOpen = useTerminalDrawer((s) => s.setOpen);
  const setHeightPx = useTerminalDrawer((s) => s.setHeightPx);
  const resetHeight = useTerminalDrawer((s) => s.resetHeight);
  const pendingRun = useTerminalDrawer((s) => s.pendingRunCommand);
  const consumePendingRun = useTerminalDrawer((s) => s.consumePendingRunCommand);
  const queueComposerAttachment = useTerminalDrawer(
    (s) => s.queueComposerAttachment,
  );

  const [splitDir, setSplitDir] = useState<"none" | "horizontal" | "vertical">(
    "none",
  );
  const [secondaryPtyId, setSecondaryPtyId] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const containerRef = useRef<HTMLDivElement | null>(null);
  const handleRef = useRef<TerminalHandle | null>(null);
  const onHandle = useCallback((h: TerminalHandle | null) => {
    handleRef.current = h;
  }, []);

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

  // Execute queued command (e.g. "Rerun in terminal" or Doctor "codex login").
  useEffect(() => {
    if (!open || !pendingRun || viewOnly) return;
    let cancelled = false;
    const run = async () => {
      let target = activeSession;
      if (!target || target.status !== "running") {
        target = await createPty({ worktreeId: activeWorktreeId });
      }
      if (cancelled || !target) return;
      consumePendingRun(pendingRun.id);
      const transport = useWorkbenchStore.getState().transport;
      window.setTimeout(() => {
        void transport
          .call("pty.input", {
            sessionId: target!.id,
            data: pendingRun.command + "\r",
          })
          .catch(() => {});
      }, 260);
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [
    open,
    pendingRun,
    viewOnly,
    activeSession,
    activeWorktreeId,
    createPty,
    consumePendingRun,
  ]);

  // Refit terminal when drawer height or split changes.
  useEffect(() => {
    if (!open) return;
    const id = window.requestAnimationFrame(() => handleRef.current?.fit());
    return () => window.cancelAnimationFrame(id);
  }, [open, heightPx, splitDir, activeSession?.id]);

  // Local Cmd/Ctrl+F search inside drawer.
  useEffect(() => {
    if (!open) return;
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
  }, [open]);

  if (!open) return null;

  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startY = e.clientY;
    const startHeight = heightPx;
    const onMove = (ev: PointerEvent) => {
      const delta = startY - ev.clientY;
      setHeightPx(startHeight + delta, window.innerHeight);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      handleRef.current?.fit();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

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
    const created = await createPty({ worktreeId: activeWorktreeId });
    if (created) {
      setSecondaryPtyId(created.id);
      setSplitDir(dir);
    }
  };

  const handleAttachToPrompt = () => {
    if (!handleRef.current || !activeSession) return;
    const selected = handleRef.current.getSelection();
    const raw = selected || handleRef.current.getRecentOutput(35);
    const att = buildTerminalAttachment(raw, activeSession.title, activeSession.id);
    if (!att) {
      showToast(
        zh ? "当前终端暂无可引用的输出内容" : "No terminal output to attach",
        "info",
      );
      return;
    }
    queueComposerAttachment(att);
    showToast(
      selected
        ? zh
          ? "已将选中终端片段引用至输入框"
          : "Attached terminal selection to prompt"
        : zh
          ? "已将终端最近输出引用至输入框"
          : "Attached recent terminal output to prompt",
      "success",
    );
  };

  return (
    <section
      ref={containerRef}
      style={{ height: `${heightPx}px` }}
      aria-label={zh ? "工作区终端抽屉" : "Workspace terminal drawer"}
      className="flex shrink-0 flex-col border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)]"
    >
      {/* Drag Resize Handle */}
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label={zh ? "拖拽调整终端高度" : "Resize terminal drawer"}
        onPointerDown={startResize}
        onDoubleClick={resetHeight}
        className="group flex h-2 shrink-0 cursor-row-resize items-center justify-center bg-[var(--bg-sidebar)] hover:bg-[var(--accent-sky)]/15"
      >
        <span className="h-0.5 w-10 rounded-full bg-[var(--border-strong)] group-hover:bg-[var(--accent-sky)]" />
      </div>

      {/* Compact Drawer Header */}
      <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-2">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          <SquareTerminal className="ml-1 h-3.5 w-3.5 shrink-0 text-[var(--accent-emerald)]" />
          {ptySessions.map((sess) => {
            const active = sess.id === activeSession?.id;
            return (
              <div
                key={sess.id}
                className={`group flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                  active
                    ? "border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                    : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Action
                  type="button"
                  onClick={() => setActivePtyId(sess.id)}
                  className="font-mono-num inline-flex items-center gap-1.5"
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      sess.status === "running"
                        ? "bg-[var(--accent-emerald)]"
                        : "bg-[var(--text-muted)]"
                    }`}
                  />
                  <span className="max-w-[140px] truncate">{sess.title}</span>
                </Action>
                <Action
                  type="button"
                  disabled={viewOnly}
                  onClick={() => void killPty(sess.id)}
                  className="rounded p-0.5 text-[var(--text-muted)] opacity-60 hover:bg-[var(--bg-hover)] hover:text-[var(--accent-rose)] group-hover:opacity-100"
                  aria-label={zh ? "关闭终端" : "Close terminal"}
                >
                  <X className="h-2.5 w-2.5" />
                </Action>
              </div>
            );
          })}
          <Action
            type="button"
            disabled={viewOnly}
            onClick={() => void createPty({ worktreeId: activeWorktreeId })}
            className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            title={t("pty.newTab")}
          >
            <Plus className="h-3 w-3" />
          </Action>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {activeSession && (
            <>
              <Action
                type="button"
                onClick={handleAttachToPrompt}
                title={
                  zh
                    ? "将选中内容（或最近输出）作为芯片引用到输入框"
                    : "Attach terminal selection (or recent output) to prompt"
                }
                className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[10.5px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-sky)]/50 hover:text-[var(--accent-sky)]"
              >
                <AtSign className="h-3 w-3" />
                <span className="hidden sm:inline">
                  {zh ? "引用到输入" : "Attach"}
                </span>
              </Action>
              <Action
                type="button"
                onClick={() => void handleSplit("horizontal")}
                title={zh ? "左右分屏" : "Split horizontally"}
                className={`rounded p-1 transition-colors ${
                  splitDir === "horizontal"
                    ? "bg-[var(--accent-sky)]/15 text-[var(--accent-sky)]"
                    : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Columns2 className="h-3.5 w-3.5" />
              </Action>
              <Action
                type="button"
                onClick={() => void handleSplit("vertical")}
                title={zh ? "上下分屏" : "Split vertically"}
                className={`rounded p-1 transition-colors ${
                  splitDir === "vertical"
                    ? "bg-[var(--accent-sky)]/15 text-[var(--accent-sky)]"
                    : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Rows2 className="h-3.5 w-3.5" />
              </Action>
              <Action
                type="button"
                onClick={() => setSearchOpen((v) => !v)}
                title={zh ? "搜索终端 (Cmd/Ctrl+F)" : "Search terminal"}
                className={`rounded p-1 transition-colors ${
                  searchOpen
                    ? "bg-[var(--accent-sky)]/15 text-[var(--accent-sky)]"
                    : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Search className="h-3.5 w-3.5" />
              </Action>
            </>
          )}
          <Action
            type="button"
            onClick={() => setOpen(false)}
            title={zh ? "收起终端抽屉 (Ctrl+`)" : "Collapse terminal drawer"}
            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </Action>
        </div>
      </div>

      {searchOpen && (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px]">
          <Search className="h-3 w-3 text-[var(--text-muted)]" />
          <Field
            autoFocus
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setSearchOpen(false);
                setSearchQuery("");
              } else if (e.key === "Enter" && searchQuery.trim()) {
                (window as Window & { find?: (q: string) => boolean }).find?.(
                  searchQuery.trim(),
                );
              }
            }}
            placeholder={zh ? "在终端中查找并回车…" : "Find in terminal…"}
            className="h-6 flex-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-[11px]"
          />
          <Action
            type="button"
            onClick={() => {
              setSearchOpen(false);
              setSearchQuery("");
            }}
            className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3 w-3" />
          </Action>
        </div>
      )}

      {/* Terminal Body */}
      <div className="min-h-0 flex-1 overflow-hidden">
        {activeSession ? (
          secondarySession && splitDir !== "none" ? (
            <Splitter
              orientation={splitDir === "horizontal" ? "horizontal" : "vertical"}
              defaultValue={50}
              min={20}
              max={80}
              className="h-full w-full"
            >
              <div className="h-full w-full overflow-hidden">
                <TerminalView
                  sessionId={activeSession.id}
                  onHandle={onHandle}
                />
              </div>
              <div className="h-full w-full overflow-hidden">
                <TerminalView sessionId={secondarySession.id} />
              </div>
            </Splitter>
          ) : (
            <TerminalView sessionId={activeSession.id} onHandle={onHandle} />
          )
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-[12px] text-[var(--text-muted)]">
            <Terminal className="h-6 w-6 opacity-40" />
            <p>
              {zh
                ? "当前工作区暂无运行中的终端"
                : "No active workspace terminals"}
            </p>
            <Action
              type="button"
              disabled={viewOnly}
              onClick={() => void createPty({ worktreeId: activeWorktreeId })}
              className="rounded-md bg-[var(--btn-primary-bg)] px-3 py-1 text-[11.5px] font-semibold text-[var(--btn-primary-fg)] hover:opacity-90"
            >
              + {t("pty.newTab")}
            </Action>
          </div>
        )}
      </div>
    </section>
  );
}
