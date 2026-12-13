import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { b64ToBytes } from "@/lib/b64";
import { useResolvedTheme } from "@/theme/useTheme";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

export interface TerminalHandle {
  sendInput: (data: string) => void;
  focus: () => void;
  fit: () => void;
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

export function TerminalView({ sessionId, onHandle, className }: TerminalViewProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const transport = useWorkbenchStore((s) => s.transport);
  const themePreference = useWorkbenchStore((s) => s.themePreference);
  const { resolved } = useResolvedTheme(themePreference);

  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = resolved === "light" ? LIGHT_THEME : DARK_THEME;
    }
  }, [resolved]);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: "bar",
      fontFamily: "JetBrains Mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      fontSize: 12.5,
      lineHeight: 1.32,
      scrollback: 5000,
      theme: resolved === "light" ? LIGHT_THEME : DARK_THEME,
      allowProposedApi: true,
    });
    termRef.current = term;
    const fitAddon = new FitAddon();
    const linksAddon = new WebLinksAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(linksAddon);
    term.open(el);

    let disposed = false;
    let lastSeq = 0;

    const safeFit = () => {
      if (disposed || el.clientWidth < 16 || el.clientHeight < 16) return;
      try {
        fitAddon.fit();
        void transport.call("pty.resize", { sessionId, cols: term.cols, rows: term.rows }).catch(() => {});
      } catch {
        /* ignore layout transitions */
      }
    };

    const sendInput = (data: string) => {
      if (disposed || !data) return;
      void transport.call("pty.input", { sessionId, data }).catch(() => {});
    };

    onHandle?.({
      sendInput,
      focus: () => term.focus(),
      fit: safeFit,
    });

    const dataSub = term.onData((data) => sendInput(data));

    const offOutput = transport.on("pty.output", (payload) => {
      if (payload.sessionId !== sessionId || disposed) return;
      if (payload.seq <= lastSeq) return;
      lastSeq = payload.seq;
      term.write(b64ToBytes(payload.dataBase64));
    });

    const ro = new ResizeObserver(() => safeFit());
    ro.observe(el);

    void (async () => {
      try {
        const snap = await transport.call("pty.attach", { sessionId });
        if (disposed) return;
        lastSeq = snap.seq;
        if (snap.snapshotBase64) {
          term.write(b64ToBytes(snap.snapshotBase64));
        }
        requestAnimationFrame(() => safeFit());
      } catch (err) {
        if (!disposed) {
          term.writeln(`\x1b[31m[pty.attach failed] ${err instanceof Error ? err.message : String(err)}\x1b[0m`);
        }
      }
    })();

    return () => {
      disposed = true;
      termRef.current = null;
      onHandle?.(null);
      ro.disconnect();
      offOutput();
      dataSub.dispose();
      void transport.call("pty.detach", { sessionId }).catch(() => {});
      term.dispose();
    };
  }, [sessionId, transport, onHandle]);

  return (
    <div
      ref={hostRef}
      className={`h-full w-full overflow-hidden bg-[var(--bg-canvas)] ${className ?? ""}`}
      aria-label="Interactive PTY terminal"
    />
  );
}
