import { useCallback, useEffect, useRef, useState } from "react";
import {
  Maximize2,
  Minimize2,
  Monitor,
  PanelRight,
  Pause,
  Play,
  Square,
} from "lucide-react";
import { create } from "zustand";
import type { AutomationSnapshot } from "@prism-rover/protocol";
import { Action } from "@/components/ui/Controls";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";

export const useComputerUseView = create<{
  pinned: boolean;
  minimized: boolean;
  setPinned: (v: boolean) => void;
  setMinimized: (v: boolean) => void;
}>((set) => ({
  pinned: false,
  minimized: false,
  setPinned: (pinned) => set({ pinned }),
  setMinimized: (minimized) => set({ minimized }),
}));

/**
 * On-demand floating Picture-in-Picture monitor for Computer Use sessions.
 * Stays completely hidden until an Agent starts a user-approved `computer` session.
 */
export function ComputerUsePiP({ inline = false }: { inline?: boolean }) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const transport = useWorkbenchStore((s) => s.transport);
  const canControl = useWorkbenchStore(
    (s) => s.canManageAgents || s.access === "control",
  );
  const computerUseEnabled = useV2Store(
    (s) => s.policyRules?.computerUseEnabled ?? false,
  );
  const pinned = useComputerUseView((s) => s.pinned);
  const minimized = useComputerUseView((s) => s.minimized);
  const setPinned = useComputerUseView((s) => s.setPinned);
  const setMinimized = useComputerUseView((s) => s.setMinimized);

  const [active, setActive] = useState(false);
  const [paused, setPaused] = useState(false);
  const [snap, setSnap] = useState<AutomationSnapshot>({});
  const [busy, setBusy] = useState(false);
  const session=useRef("");
  const generation=useRef(0);
  const flight=useRef(false);
  const lastRev = useRef<number | undefined>(undefined);

  const pollStatus = useCallback(async () => {
    if (!canControl || flight.current || document.hidden) return;
    const current=generation.current;
    flight.current=true;
    try {
      const st = await transport.call(
        "automation.run",
        { op: "status" },
        { timeoutMs: 5000 },
      );
      if(current!==generation.current)return;
      const isComputer=!!st.active&&!!st.sessionId&&st.kind==="computer";
      if(session.current!==st.sessionId){
         session.current=isComputer?st.sessionId!:"";
         lastRev.current=undefined;
         setSnap({});
      }
      setActive(isComputer);
      setPaused(!!st.paused);
      if (!isComputer||st.paused||st.sensitive) {
        lastRev.current = undefined;
        setSnap({});
        return;
      }
      if (st.revision !== undefined && st.revision !== lastRev.current) {
        const next = await transport.call(
          "automation.run",
          { op: "inspect",sessionId:st.sessionId },
          { timeoutMs: 8000 },
        );
        if(current!==generation.current)return;
        lastRev.current=st.revision;
        setSnap(next);
      }
    } catch {
      if(current===generation.current)setActive(false);
    } finally{
      if(current===generation.current)flight.current=false;
    }
  }, [canControl, transport]);

  useEffect(()=>{
    generation.current++;
    flight.current=false;
    session.current="";
    lastRev.current=undefined;
    setSnap({});
    setActive(false);
    return ()=>{generation.current++;};
  },[transport,canControl]);

  // Listen for live frames & poll gently when Computer Use is enabled or active.
  useEffect(() => {
    if (!canControl) return;
    let rafId: number | null = null;
    let pendingFrame: { image: string; format: "jpeg" | "png" } | null = null;
    const unsubFrame = transport.on("automation.frame", (frame) => {
      if (!active||frame?.kind!=="computer"||frame.sessionId!==session.current) {
        return;
      }
      if (!frame?.image) return;
      pendingFrame = {
        image: frame.image,
        format: frame.format ?? "jpeg",
      };
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        const next = pendingFrame;
        pendingFrame = null;
        if (!next) return;
        setSnap((prev) => ({
          ...prev,
          image: next.image,
          imageFormat: next.format,
        }));
      });
    });
    if (!computerUseEnabled && !active && !inline) {
      return () => {
        if (rafId !== null) window.cancelAnimationFrame(rafId);
        pendingFrame = null;
        unsubFrame();
      };
    }
    void pollStatus();
    const timer = setInterval(() => void pollStatus(), active ? 1000 : 3500);
    return () => {
      clearInterval(timer);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      pendingFrame = null;
      unsubFrame();
    };
  }, [canControl, computerUseEnabled, active, inline, transport, pollStatus]);

  const sendOp = async (op: "pause" | "resume" | "stop") => {
    setBusy(true);
    try {
      const id=session.current;
      if(!id)return;
      await transport.call("automation.run", { op,sessionId:id }, { timeoutMs: 10000 });
      if(id!==session.current||useWorkbenchStore.getState().transport!==transport)return;
      lastRev.current=undefined;
      if (op === "stop") {
        setActive(false);
        setPinned(false);
        useWorkbenchStore.getState().closeToolTab("automation");
      } else {
        setPaused(op === "pause");
      }
    } catch {
      useWorkbenchStore.getState().showToast(zh?"会话状态已变化，请刷新重试":"Session changed. Refresh and try again.","error");
      void pollStatus();
    } finally {
      setBusy(false);
    }
  };

  if (!active) {
    if (!inline) return null;
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-[var(--text-muted)]">
        <Monitor size={24} className="opacity-45" />
        <p>
          {zh
            ? "当前无运行中的 Computer Use 桌面会话。"
            : "No active Computer Use session."}
        </p>
      </div>
    );
  }

  // When pinned to right pane, hide the floating overlay copy.
  if (!inline && pinned) return null;

  const mime = snap.imageFormat === "png" ? "image/png" : "image/jpeg";
  const imgSrc = snap.image
    ? `data:${mime};base64,${snap.image}`
    : snap.imageBase64
      ? `data:${mime};base64,${snap.imageBase64}`
      : "";

  const header = (
    <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-2.5 py-1.5 text-[11.5px]">
      <div className="flex min-w-0 items-center gap-1.5">
        <span
          className={`h-2 w-2 shrink-0 rounded-full ${
            paused ? "bg-[var(--accent-amber)]" : "bg-[var(--accent-emerald)] animate-pulse"
          }`}
        />
        <Monitor className="h-3.5 w-3.5 shrink-0 text-[var(--accent-violet)]" />
        <span className="truncate font-semibold text-[var(--text-primary)]">
          {zh ? "Computer Use 实时监视" : "Computer Use Live"}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Action
          type="button"
          disabled={busy}
          onClick={() => void sendOp(paused ? "resume" : "pause")}
          title={paused ? (zh ? "继续" : "Resume") : zh ? "暂停" : "Pause"}
          className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          {paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
        </Action>
        {!inline ? (
          <>
            <Action
              type="button"
              onClick={() => {
                setPinned(true);
                setMinimized(false);
                useWorkbenchStore.getState().setInspectorTab("automation");
              }}
              title={zh ? "固定到右侧栏" : "Pin to right panel"}
              className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <PanelRight className="h-3.5 w-3.5" />
            </Action>
            <Action
              type="button"
              onClick={() => setMinimized(!minimized)}
              title={minimized ? (zh ? "展开" : "Expand") : zh ? "最小化" : "Minimize"}
              className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {minimized ? (
                <Maximize2 className="h-3.5 w-3.5" />
              ) : (
                <Minimize2 className="h-3.5 w-3.5" />
              )}
            </Action>
          </>
        ) : (
          <Action
            type="button"
            onClick={() => {
              setPinned(false);
              useWorkbenchStore.getState().closeToolTab("automation");
            }}
            title={zh ? "切回画中画浮窗" : "Pop out to PiP"}
            className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Minimize2 className="h-3.5 w-3.5" />
          </Action>
        )}
        <Action
          type="button"
          disabled={busy}
          onClick={() => void sendOp("stop")}
          title={zh ? "立即终止桌面操控" : "Stop Computer Use"}
          className="rounded p-1 text-[var(--accent-rose)] hover:bg-[var(--accent-rose)]/15"
        >
          <Square className="h-3.5 w-3.5" />
        </Action>
      </div>
    </div>
  );

  const stage = (
    <div className="relative flex min-h-[160px] flex-1 items-center justify-center overflow-hidden bg-black/90">
      {imgSrc ? (
        <div className="relative max-h-full max-w-full">
          <img
            src={imgSrc}
            alt="Computer Use live screen"
            className="block max-h-full max-w-full object-contain select-none"
          />
          {snap.cursor && (
            <span
              className="pointer-events-none absolute h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-[var(--accent-violet)] shadow"
              style={{
                left: `${snap.cursor.x * 100}%`,
                top: `${snap.cursor.y * 100}%`,
              }}
            />
          )}
        </div>
      ) : (
        <span className="text-[11px] text-white/60">
          {zh ? "等待桌面帧流…" : "Waiting for desktop frames…"}
        </span>
      )}
    </div>
  );

  if (inline) {
    return (
      <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
        {header}
        {stage}
      </div>
    );
  }

  return (
    <aside
      aria-label={zh ? "Computer Use 实时监视" : "Computer Use live monitor"}
      className="fixed right-4 bottom-16 z-40 flex w-[340px] max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-xl md:bottom-4"
    >
      {header}
      {!minimized && <div className="h-[210px] flex">{stage}</div>}
    </aside>
  );
}
