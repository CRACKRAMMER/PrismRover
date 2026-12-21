import { Action } from "@/components/ui/Controls";
import { useCallback, useRef, useState } from "react";
import { ClipboardPaste, Plus, Terminal, X } from "lucide-react";
import { TerminalView, type TerminalHandle } from "@/components/pty/LazyTerminal";
import { platform } from "@/platform";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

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

  const sendChar = (normal: string, ctrlCode?: string) => {
    if (ctrlSticky && ctrlCode) {
      onKey(ctrlCode);
      setCtrlSticky(false);
    } else if (altSticky) {
      onKey("\x1b" + normal);
      setAltSticky(false);
    } else {
      onKey(normal);
      if (ctrlSticky) setCtrlSticky(false);
    }
  };

  const keys: Array<{ label: string; action: () => void; active?: boolean; danger?: boolean }> = [
    { label: "Esc", action: () => sendChar("\x1b") },
    { label: "Tab", action: () => sendChar("\t") },
    { label: "Ctrl", action: () => setCtrlSticky((v) => !v), active: ctrlSticky },
    { label: "Alt", action: () => setAltSticky((v) => !v), active: altSticky },
    { label: "↑", action: () => sendChar("\x1b[A") },
    { label: "↓", action: () => sendChar("\x1b[B") },
    { label: "←", action: () => sendChar("\x1b[D") },
    { label: "→", action: () => sendChar("\x1b[C") },
    { label: "Ctrl+C", action: () => onKey("\x03"), danger: true },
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
          onPointerDown={(e) => {
            e.preventDefault(); // Keep soft keyboard open on Android
            k.action();
          }}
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
        onPointerDown={(e) => {
          e.preventDefault();
          onPaste();
        }}
        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] active:scale-95"
      >
        <ClipboardPaste className="h-3.5 w-3.5 text-[var(--accent-sky)]" />
        <span>{t("pty.paste")}</span>
      </Action>
    </div>
  );
}

export function PtyPanel({ folderId, showVirtualKeys = false }: { folderId?:string;showVirtualKeys?: boolean }) {
  const t = useT();
  const zh = useWorkbenchStore(s=>s.locale==="zh");
  const viewOnly = useWorkbenchStore(s=>s.access==="view");
  const worktreeId = useWorkbenchStore(s=>folderId??s.activeWorktreeId);
  const ptySessions = useWorkbenchStore((s) => s.ptySessions).filter(p=>!p.worktreeId||p.worktreeId===worktreeId);
  const activePtyId = useWorkbenchStore((s) => s.activePtyId);
  const setActivePtyId = useWorkbenchStore((s) => s.setActivePtyId);
  const createPty = useWorkbenchStore((s) => s.createPty);
  const killPty = useWorkbenchStore((s) => s.killPty);
  const showToast = useWorkbenchStore((s) => s.showToast);

  const handleRef = useRef<TerminalHandle | null>(null);
  const onHandle = useCallback((h: TerminalHandle | null) => {
    handleRef.current = h;
  }, []);

  const activeSession = ptySessions.find((p) => p.id === activePtyId) ?? ptySessions[0];

  const handleKey = (seq: string) => {
    handleRef.current?.sendInput(seq);
    handleRef.current?.focus();
  };

  const handlePaste = async () => {
    try {
      const target = handleRef.current;
      const txt = await platform.clipboard.readText();
      if (txt && target === handleRef.current) target?.sendInput(txt);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Clipboard unavailable", "error");
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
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
                      s.status === "running" ? "bg-[var(--accent-emerald)]" : "bg-[var(--text-muted)]"
                    }`}
                  />
                  <Terminal className="h-3 w-3 text-[var(--text-muted)]" />
                  <span className="font-mono-num max-w-[140px] truncate">{s.title}</span>
                  {s.status==="exited" && <small className="text-[var(--accent-rose)]">{zh?"退出码":"Exit"} {s.exitCode??"?"}</small>}
                </Action>
                <Action
                  type="button"
                  hidden={viewOnly} title={t("pty.closeTab")}
                  onClick={() => void killPty(s.id).catch(e=>showToast(String(e),"error"))}
                  className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" />
                </Action>
              </div>
            );
          })}

          <Action
            type="button"
            hidden={viewOnly} disabled={viewOnly} onClick={() => void createPty({worktreeId:worktreeId??undefined}).catch(e=>showToast(String(e),"error"))}
            className="prism-focus inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Plus className="h-3 w-3" />
            <span>{t("pty.newTab")}</span>
          </Action>
        </div>

        {activeSession?.status==="running" && <span className="font-mono-num hidden shrink-0 items-center gap-1.5 rounded border border-[var(--accent-emerald)]/30 bg-[var(--accent-emerald)]/10 px-2 py-0.5 text-[10px] font-medium text-[var(--accent-emerald)] sm:inline-flex">
          <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-emerald)]" />
          {t("pty.attachedBadge")}
        </span>}
      </div>

      {/* Terminal viewport */}
      <div className="min-h-0 flex-1">
        {activeSession ? (
          <TerminalView key={activeSession.id} sessionId={activeSession.id} onHandle={onHandle} />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-[12px] text-[var(--text-muted)]">
            <p>{t("pty.empty")}</p>
            <Action
              type="button"
              hidden={viewOnly} disabled={viewOnly} onClick={() => void createPty({worktreeId:worktreeId??undefined}).catch(e=>showToast(String(e),"error"))}
              className="prism-focus inline-flex items-center gap-1 rounded-md bg-[var(--btn-primary-bg)] px-3 py-1 text-[11.5px] font-semibold text-[var(--btn-primary-fg)]"
            >
              <Plus className="h-3.5 w-3.5" />
              {t("pty.newTab")}
            </Action>
          </div>
        )}
      </div>

      {!viewOnly && showVirtualKeys && activeSession && <VirtualKeyBar key={activeSession.id} onKey={handleKey} onPaste={() => void handlePaste()} />}
    </div>
  );
}
