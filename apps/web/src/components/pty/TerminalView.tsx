import { Action, Field } from "@/components/ui/Controls";
import { activeAppearance, useAppearance } from "@/theme/appearance";
import { address } from "../documents/formats";
import { platform } from "@/platform";
import { useEffect, useRef, useState } from "react";
import {
  Terminal,
  type TerminalHandle as Screen,
} from "@crackrammer/prism-design-terminal";
import "@crackrammer/prism-design-terminal/styles.css";
import { b64ToBytes } from "@/lib/b64";
import { stripAnsi } from "@/store/terminalDrawer";
import { useResolvedTheme } from "@/theme/useTheme";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

export interface TerminalHandle {
  sendInput: (data: string) => void;
  focus: () => void;
  fit: () => void;
  getSelection: () => string;
  getRecentOutput: (maxLines?: number) => string;
}

interface TerminalViewProps {
  sessionId: string;
  onHandle?: (handle: TerminalHandle | null) => void;
  className?: string;
}

const DARK_THEME = {
  background: "#0E0E11",
  foreground: "#F4F4F6",
  cursor: "#38BDF8",
  cursorAccent: "#0E0E11",
  selectionBackground: "rgba(56, 189, 248, 0.25)",
  black: "#18181D",
  red: "#F43F5E",
  green: "#10B981",
  yellow: "#F59E0B",
  blue: "#38BDF8",
  magenta: "#A78BFA",
  cyan: "#22D3EE",
  white: "#E4E4E7",
  brightBlack: "#52525B",
  brightRed: "#FB7185",
  brightGreen: "#34D399",
  brightYellow: "#FBBF24",
  brightBlue: "#7DD3FC",
  brightMagenta: "#C4B5FD",
  brightCyan: "#67E8F9",
  brightWhite: "#FAFAFA",
};

const LIGHT_THEME = {
  background: "#FFFFFF",
  foreground: "#111113",
  cursor: "#0284C7",
  cursorAccent: "#FFFFFF",
  selectionBackground: "rgba(2, 132, 199, 0.18)",
  black: "#18181B",
  red: "#E11D48",
  green: "#059669",
  yellow: "#D97706",
  blue: "#0284C7",
  magenta: "#7C3AED",
  cyan: "#0891B2",
  white: "#E4E4E7",
  brightBlack: "#71717A",
  brightRed: "#F43F5E",
  brightGreen: "#10B981",
  brightYellow: "#F59E0B",
  brightBlue: "#38BDF8",
  brightMagenta: "#8B5CF6",
  brightCyan: "#06B6D4",
  brightWhite: "#FFFFFF",
};

const OCEAN_THEME = {
  ...DARK_THEME,
  background: "#082334",
  foreground: "#c9f4ff",
  cursor: "#55deff",
};
const AMBER_THEME = {
  ...DARK_THEME,
  background: "#211a0e",
  foreground: "#ffd387",
  cursor: "#fcaf38",
};

export function TerminalView({
  sessionId,
  onHandle,
  className,
}: TerminalViewProps) {
  const [attachError, setAttachError] = useState(false);
  const [sessionGone, setSessionGone] = useState(false);
  const retry = useRef(() => {});
  const [missing, setMissing] = useState(0);
  const [controlling, setControl] = useState(false);
  const canWrite = useRef(false);
  const line = useRef<HTMLInputElement>(null);
  const [command, setCommand] = useState("");
  const [sending, setSending] = useState(false);
  const [masked, setMasked] = useState(false);
  const take = useRef<() => void>(() => {});
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const zh = useWorkbenchStore((s) => s.locale === "zh");

  const termRef = useRef<Screen | null>(null);
  const hostBoxRef = useRef<HTMLDivElement | null>(null);
  const tailTextRef = useRef<string>("");
  const transport = useWorkbenchStore((s) => s.transport);
  const themePreference = useWorkbenchStore((s) => s.themePreference);
  const { resolved } = useResolvedTheme(themePreference);

  const palette = useAppearance((s) => activeAppearance(s).local.terminal);
  const terminalTheme =
    palette === "ocean"
      ? OCEAN_THEME
      : palette === "amber"
        ? AMBER_THEME
        : (palette && palette !== "auto" ? palette : resolved) === "light"
          ? LIGHT_THEME
          : DARK_THEME;
  useEffect(() => {
    const term = termRef.current!;
    let disposed = false;
    setMissing(0);
    let lastSeq = 0;
    let attached = false;
    let generation = 0;
    let ownership = 0;
    let pending: { seq: number; dataBase64: string }[] = [];
    const control = (enabled: boolean) => {
      if (disposed) return;
      canWrite.current = enabled;
      setControl(enabled);
    };
    control(false);
    const safeFit = () => {
      if (disposed) return;
      const size = term.fit();
      if (size && canWrite.current)
        void transport
          .call("pty.resize", { sessionId, ...size })
          .catch(() => {});
    };
    const sendInput = (data: string) => {
      if (
        disposed ||
        useWorkbenchStore.getState().access === "view" ||
        !canWrite.current ||
        !data
      )
        return;
      void transport.call("pty.input", { sessionId, data }).catch(() => {});
    };

    tailTextRef.current = "";
    const decoder = new TextDecoder("utf-8", { fatal: false });
    onHandle?.({
      sendInput,
      focus: () => (platform.isMobileOS ? line.current?.focus() : term.focus()),
      fit: safeFit,
      getSelection: () => {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed) return "";
        if (
          hostBoxRef.current &&
          sel.anchorNode &&
          !hostBoxRef.current.contains(sel.anchorNode)
        ) {
          return "";
        }
        return sel.toString().trim();
      },
      getRecentOutput: (maxLines = 35) => {
        const cleaned = stripAnsi(tailTextRef.current).trim();
        if (!cleaned) return "";
        const lines = cleaned.split("\n");
        return lines.slice(-maxLines).join("\n");
      },
    });

    const offControl = transport.on("pty.controlChanged", (event) => {
      if (event.sessionId !== sessionId) return;
      ownership++;
      control(event.controlling);
    });
    take.current = () => {
      if (
        disposed ||
        !attached ||
        useWorkbenchStore.getState().access === "view"
      )
        return;
      const request = ++ownership;
      void transport
        .call("pty.takeControl", { sessionId })
        .then((result) => {
          if (request !== ownership) return;
          control(result.controlling);
          if (!disposed) {
            safeFit();
            if (!platform.isMobileOS) term.focus();
          }
        })
        .catch((e) => {
          if (disposed || request !== ownership) return;
          control(false);
          useWorkbenchStore.getState().showToast(String(e), "error");
        });
    };
    const write = (payload: { seq: number; dataBase64: string }) => {
      if (payload.seq <= lastSeq) return;
      const bytes = b64ToBytes(payload.dataBase64);
      const start = payload.seq - bytes.length;
      if (start > lastSeq) {
        const gap = start - lastSeq;
        setMissing((prev) => prev + gap);
        term.write(
          "\r\n[Earlier terminal output unavailable · " + gap + " B]\r\n",
        );
      }
      const slice = bytes.subarray(Math.max(0, lastSeq - start));
      term.write(slice);
      if (slice.length > 0) {
        const chunk = decoder.decode(slice, { stream: true });
        if (chunk) {
          const next = tailTextRef.current + chunk;
          tailTextRef.current = next.length > 16384 ? next.slice(-16384) : next;
        }
      }
      lastSeq = payload.seq;
    };
    const offOutput = transport.on("pty.output", (payload) => {
      if (payload.sessionId !== sessionId || disposed) return;
      if (!attached) pending.push(payload);
      else write(payload);
    });

    const attach = async () => {
      if (disposed) return;
      const request = ++generation;
      const previousControl = ++ownership;
      setAttachError(false);
      setSessionGone(false);
      attached = false;
      pending = [];
      control(false);
      try {
        const snap = await transport.call("pty.attach", {
          sessionId,
          sinceSeq: lastSeq,
        });
        if (disposed || request !== generation) return;
        write({ seq: snap.seq, dataBase64: snap.snapshotBase64 });
        pending.forEach(write);
        pending = [];
        attached = true;
        if (previousControl === ownership) control(snap.controlling ?? true);
        requestAnimationFrame(() => safeFit());
      } catch (err) {
        if (disposed || request !== generation) return;
        pending = [];
        attached = true;
        control(false);
        const msg = String(err);
        const missingSession = /session not found|not found/i.test(msg);
        setAttachError(true);
        setSessionGone(missingSession);
        if (missingSession) {
          // Stale session from a prior daemon run: sync PTY/thread state automatically instead of dumping raw RpcCallError.
          void transport
            .call("pty.list", undefined)
            .then((r) => {
              useWorkbenchStore.setState((prev) => ({
                ptySessions: r.sessions ?? [],
                activePtyId:
                  prev.activePtyId === sessionId
                    ? (r.sessions?.[0]?.id ?? null)
                    : prev.activePtyId,
              }));
            })
            .catch(() => {});
          term.write(
            (zh
              ? "\r\n[终端会话已结束或宿主机服务已重启，请关闭此标签或重新打开终端]\r\n"
              : "\r\n[Terminal session expired after host restart. Reopen or create a new terminal.]\r\n"),
          );
        } else {
          term.write("[pty.attach] " + msg + "\r\n");
        }
      }
    };
    retry.current = () => void attach();
    void attach();
    const restore = () => {
      if (
        !disposed &&
        document.visibilityState === "visible" &&
        transport.getState().phase === "open"
      )
        void attach();
    };
    document.addEventListener("visibilitychange", restore);
    window.addEventListener("online", restore);
    const offState = transport.onState((state) => {
      if (state.phase === "open") void attach();
      else {
        generation++;
        ownership++;
        pending = [];
        attached = false;
        control(false);
      }
    });

    return () => {
      disposed = true;
      onHandle?.(null);
      offOutput();
      offState();
      document.removeEventListener("visibilitychange", restore);
      window.removeEventListener("online", restore);
      offControl();
      void transport.call("pty.detach", { sessionId }).catch(() => {});
    };
  }, [sessionId, transport, onHandle]);

  return (
    <div
      ref={hostBoxRef}
      data-pd-no-swipe=""
      className="relative flex h-full w-full flex-col"
    >
      {missing > 0 && (
        <Action
          role="status"
          className="bg-[var(--bg-elevated)] px-3 py-1 text-left text-xs"
          onClick={() => setMissing(0)}
        >
          {zh ? "历史输出缺失" : "Output gap"} · {missing.toLocaleString()} B ×
        </Action>
      )}
      {(attachError || !controlling || viewOnly) && (
        <Action
          disabled={viewOnly && !attachError}
          onClick={() => (attachError ? retry.current() : take.current())}
          className="absolute right-3 top-1 z-10 rounded bg-[var(--bg-elevated)] px-3 py-1 text-xs"
        >
          {attachError
            ? sessionGone
              ? zh
                ? "会话已失效 · 重试"
                : "Session expired · Retry"
              : zh
                ? "重试连接"
                : "Retry attachment"
            : viewOnly
              ? zh
                ? "只读"
                : "Read only"
              : zh
                ? "只读 · 接管终端"
                : "Watching · Take control"}
        </Action>
      )}
      <Terminal
        key={sessionId}
        ref={termRef}
        theme={terminalTheme}
        readOnly={viewOnly || platform.isMobileOS || !controlling}
        fontFamily="JetBrains Mono, ui-monospace, monospace"
        fontSize={12.5}
        lineHeight={1.32}
        scrollback={50000}
        onInput={(data) => {
          if (!viewOnly && canWrite.current)
            void transport
              .call("pty.input", { sessionId, data })
              .catch(() => {});
        }}
        onResize={(cols, rows) => {
          if (!viewOnly && canWrite.current)
            void transport
              .call("pty.resize", { sessionId, cols, rows })
              .catch(() => {});
        }}
        onLink={(url) => {
          const store = useWorkbenchStore.getState();
          try {
            store.openBrowser(address(url));
          } catch {
            store.showToast(
              zh
                ? "仅支持 HTTPS 或本机开发地址"
                : "Use HTTPS or a local development URL.",
              "error",
            );
          }
        }}
        onError={(e) =>
          useWorkbenchStore.getState().showToast(String(e), "error")
        }
        className={`min-h-0 w-full flex-1 overflow-hidden bg-[var(--bg-canvas)] ${className ?? ""}`}
        aria-label="Interactive PTY terminal"
      />
      {platform.isMobileOS && controlling && !viewOnly && (
        <form
          className="flex shrink-0 items-center gap-2 border-t border-[var(--border-subtle)] px-3 py-2 text-xs"
          onSubmit={async (e) => {
            e.preventDefault();
            if (
              !canWrite.current ||
              sending ||
              useWorkbenchStore.getState().access === "view"
            )
              return;
            setSending(true);
            try {
              await transport.call("pty.input", {
                sessionId,
                data: command + "\r",
              });
              setCommand((previous) => (previous === command ? "" : previous));
            } catch (error) {
              useWorkbenchStore.getState().showToast(String(error), "error");
            } finally {
              setSending(false);
            }
          }}
        >
          <Action
            type="button"
            aria-pressed={masked}
            onClick={() => setMasked(!masked)}
          >
            {masked ? (zh ? "显示" : "Show") : zh ? "隐藏" : "Hide"}
          </Action>
          <Field
            ref={line}
            type={masked ? "password" : "text"}
            enterKeyHint="send"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={command}
            onChange={(e) => setCommand(e.currentTarget.value)}
            placeholder={zh ? "输入命令，回车发送" : "Command · Enter to send"}
            className="min-w-0 flex-1 bg-transparent font-mono text-sm outline-none"
          />
          <Action
            type="submit"
            disabled={sending}
            className="text-[var(--accent-sky)]"
          >
            {zh ? "发送" : "Send"} ↵
          </Action>
        </form>
      )}
    </div>
  );
}
