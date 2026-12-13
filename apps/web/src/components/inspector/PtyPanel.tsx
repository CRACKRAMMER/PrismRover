import { useCallback, useRef, useState } from "react";
import { ClipboardPaste, Plus, Terminal, X } from "lucide-react";
import { TerminalView, type TerminalHandle } from "@/components/pty/TerminalView";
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

  const keys: Array<{ label: string; action: () => void; active?: boolean; tone?: string }> = [
    { label: "Esc", action: () => sendChar("\x1b") },
    { label: "Tab", action: () => sendChar("\t") },
    { label: "Ctrl", action: () => setCtrlSticky((v) => !v), active: ctrlSticky },
    { label: "Alt", action: () => setAltSticky((v) => !v), active: altSticky },
    { label: "↑", action: () => sendChar("\x1b[A") },
    { label: "↓", action: () => sendChar("\x1b[B") },
    { label: "←", action: () => sendChar("\x1b[D") },
    { label: "→", action: () => sendChar("\x1b[C") },
    { label: "Ctrl+C", action: () => onKey("\x03"), tone: "text-[#F43F5E] border-[#F43F5E]/35" },
    { label: "/", action: () => sendChar("/") },
    { label: "|", action: () => sendChar("|") },
    { label: "~", action: () => sendChar("~") },
  ];

  return (
    <div
      className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-t border-[#27272A] bg-[#111114] px-2 py-1.5"
      aria-label="Android virtual terminal keys"
    >
      {keys.map((k) => (
        <button
          key={k.label}
          type="button"
          onPointerDown={(e) => {
            e.preventDefault(); // Keep soft keyboard open on Android
            k.action();
          }}
          className={`font-mono-num shrink-0 rounded border px-2.5 py-1.5 text-[11.5px] font-medium active:scale-95 ${
            k.active
              ? "border-[#38BDF8] bg-[#38BDF8]/20 text-[#38BDF8]"
              : k.tone
                ? `bg-[#18181B] ${k.tone}`
                : "border-[#27272A] bg-[#18181B] text-zinc-200"
          }`}
        >
          {k.label}
        </button>
      ))}
      <button
        type="button"
        onPointerDown={(e) => {
          e.preventDefault();
          onPaste();
        }}
        className="inline-flex shrink-0 items-center gap-1 rounded border border-[#27272A] bg-[#18181B] px-2.5 py-1.5 text-[11.5px] font-medium text-zinc-200 active:scale-95"
      >
        <ClipboardPaste className="h-3.5 w-3.5 text-sky-400" />
        <span>{t("pty.paste")}</span>
      </button>
    </div>
  );
}

export function PtyPanel({ showVirtualKeys = false }: { showVirtualKeys?: boolean }) {
  const t = useT();
  const ptySessions = useWorkbenchStore((s) => s.ptySessions);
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
      const txt = await platform.clipboard.readText();
      if (txt) handleRef.current?.sendInput(txt);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Clipboard unavailable", "error");
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[#09090B]">
      {/* Tab Bar */}
      <div className="flex items-center justify-between gap-2 border-b border-[#27272A] bg-[#111114] px-2 py-1">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {ptySessions.map((s) => {
            const active = activeSession?.id === s.id;
            return (
              <div
                key={s.id}
                className={`flex shrink-0 items-center gap-1.5 rounded border px-2 py-1 text-[11px] ${
                  active
                    ? "border-[#3F3F46] bg-[#18181B] text-zinc-100"
                    : "border-transparent text-zinc-400 hover:bg-[#18181B]/60 hover:text-zinc-200"
                }`}
              >
                <button
                  type="button"
                  onClick={() => setActivePtyId(s.id)}
                  className="flex items-center gap-1.5"
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${s.status === "running" ? "bg-[#10B981]" : "bg-zinc-600"}`}
                  />
                  <Terminal className="h-3 w-3 text-zinc-500" />
                  <span className="font-mono-num max-w-[140px] truncate">{s.title}</span>
                </button>
                <button
                  type="button"
                  title={t("pty.closeTab")}
                  onClick={() => void killPty(s.id)}
                  className="text-zinc-500 hover:text-zinc-200"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            );
          })}

          <button
            type="button"
            onClick={() => void createPty()}
            className="prism-focus inline-flex shrink-0 items-center gap-1 rounded border border-[#27272A] bg-[#09090B] px-2 py-1 text-[11px] text-zinc-300 hover:border-[#3F3F46] hover:text-zinc-100"
          >
            <Plus className="h-3 w-3" />
            <span>{t("pty.newTab")}</span>
          </button>
        </div>

        <span className="font-mono-num hidden shrink-0 items-center gap-1.5 rounded border border-[#10B981]/30 bg-[#10B981]/10 px-2 py-0.5 text-[10px] font-medium text-[#10B981] sm:inline-flex">
          <span className="h-1.5 w-1.5 rounded-full bg-[#10B981]" />
          {t("pty.attachedBadge")}
        </span>
      </div>

      {/* Terminal viewport */}
      <div className="min-h-0 flex-1">
        {activeSession ? (
          <TerminalView key={activeSession.id} sessionId={activeSession.id} onHandle={onHandle} />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-[12px] text-zinc-500">
            <p>{t("pty.empty")}</p>
            <button
              type="button"
              onClick={() => void createPty()}
              className="prism-focus inline-flex items-center gap-1 rounded bg-zinc-100 px-3 py-1 text-[11.5px] font-semibold text-[#09090B]"
            >
              <Plus className="h-3.5 w-3.5" />
              {t("pty.newTab")}
            </button>
          </div>
        )}
      </div>

      {showVirtualKeys && activeSession && <VirtualKeyBar onKey={handleKey} onPaste={() => void handlePaste()} />}
    </div>
  );
}
