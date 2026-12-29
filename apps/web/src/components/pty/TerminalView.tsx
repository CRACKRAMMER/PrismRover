import {createPortal} from "react-dom";
import {fitGrid} from "./terminalGrid.logic";
import {TerminalWriter,validEpoch} from "@/store/terminalInput.logic";
import {clearOwner,consumeTerminal,ownTerminal,useTerminalViews} from "@/store/terminalViews";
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
import { TerminalLog } from "./terminalLog.logic";
import { useResolvedTheme } from "@/theme/useTheme";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

export interface TerminalHandle {
  viewId: string;
  sendInput: (data: string) => void;
  focus: () => void;
  fit: () => void;
  getSelection: () => string;
  getRecentOutput: (maxLines?: number) => string;
}

interface TerminalViewProps {
  actionsSlot?: HTMLElement|null;
  ended?: boolean;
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
  actionsSlot,
  ended,
  className,
}: TerminalViewProps) {
  const [ready,setReady]=useState(false);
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
  const take = useRef<(ifFree?:boolean) => void>(() => {});
  const writer=useRef<TerminalWriter|null>(null);
  const resize=useRef<(cols:number,rows:number)=>void>(()=>{});
  const input=useRef<(data:string)=>void>(()=>{});
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const zh = useWorkbenchStore((s) => s.locale === "zh");

  const mountedScreen = useRef<Screen|null>(null);
  const termRef = useRef<Screen | null>(null);
  const surface=useRef<HTMLDivElement>(null);
  const onReady=useRef<()=>void>(()=>{});
  const hostBoxRef = useRef<HTMLDivElement | null>(null);
  const transport = useWorkbenchStore((s) => s.transport);
  const opening=useTerminalViews(s=>s.created.some(o=>o.transport===transport&&o.sessionId===sessionId));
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
    // Session, transport or access changes perform a fresh attach from byte zero.
    // Never replay a second copy into a previous surface.
    if (mountedScreen.current === term) term.reset();
    mountedScreen.current = term;
    let disposed = false;
    setMissing(0);
    let lastSeq = 0;
    let attached = false;
    let generation = 0;
    let ownership = 0;
    let pending: { seq: number; dataBase64: string }[] = [];
    const viewId=crypto.randomUUID();
    let lease:number|null=null;
    let lastSize="";
    let grid:{cols:number;rows:number}|undefined;
    const fitView=()=>{
      const root=surface.current;
      if(!root||disposed)return;
      if(!grid||canWrite.current){
        root.style.width="100%";
        root.style.height="100%";
      }else{
        fitGrid(grid,()=>term.fit(),()=>root.clientWidth,()=>root.clientHeight,
          (w,h)=>{root.style.width=w+"px";root.style.height=h+"px";});
      }
      const dims=term.fit();
      if(dims){
        root.dataset.cols=String(dims.cols);
        root.dataset.rows=String(dims.rows);
      }
    };
    onReady.current=fitView;
    const offSize=transport.on("pty.changed",({session})=>{
      if(disposed||session.id!==sessionId)return;
      grid=session;
      if(!canWrite.current)fitView();
    });

    const control = (epoch: number|false|null) => {
      if (disposed || (epoch===lease && epoch))return;
      writer.current?.stop();
      writer.current=null;
      lease=null;
      lastSize="";
      clearOwner(viewId);
      const enabled=validEpoch(epoch)&&useWorkbenchStore.getState().access!=="view";
      canWrite.current=enabled;
      setControl(enabled);
      if(!enabled){fitView();return;}
      lease=epoch;
      fitView();
      const active=new TerminalWriter(async data=>{
        if(disposed||lease!==epoch||useWorkbenchStore.getState().access==="view")throw Error("Terminal control changed");
        return transport.call("pty.input",{sessionId,viewId,controlEpoch:epoch,data});
      });
      writer.current=active;
      ownTerminal({transport,sessionId,viewId,controlEpoch:epoch,send:d=>active.send(d)});
    };
    control(false);
    const failed=(epoch:number,error:unknown)=>{
      if(disposed||lease!==epoch)return;
      control(false);
      useWorkbenchStore.getState().showToast(String(error),"error");
    };
    resize.current=(cols,rows)=>{
      if(disposed||!lease||useWorkbenchStore.getState().access==="view"||cols<1||rows<1)return;
      const size=cols+"x"+rows;
      if(size===lastSize)return;
      lastSize=size;
      const controlEpoch=lease;
      void transport.call("pty.resize",{sessionId,viewId,controlEpoch,cols,rows}).catch(e=>failed(controlEpoch,e));
    };
    const safeFit = () => {
      if (disposed) return;
      const size = term.fit();
      if (size)resize.current(size.cols,size.rows);
    };
    const sendInput=(data:string)=>{
      if(disposed||!lease||!writer.current||useWorkbenchStore.getState().access==="view"||!data)return;
      const controlEpoch=lease;
      void writer.current.send(data).catch(e=>failed(controlEpoch,e));
    };
    input.current=sendInput;
    const log = new TerminalLog();
    onHandle?.({
      viewId,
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
      getRecentOutput: (maxLines = 35) => log.recent(maxLines),
    });

    const offControl = transport.on("pty.controlChanged", (event) => {
      if (event.sessionId !== sessionId || event.viewId!==viewId || (lease&&lease!==event.controlEpoch)) return;
      ownership++;
      control(false);
    });
    take.current = (ifFree=false) => {
      if (
        disposed ||
        !attached ||
        useWorkbenchStore.getState().access === "view"
      )
        return;
      if(ifFree && !consumeTerminal(transport,sessionId))return;
      const request = ++ownership;
      void transport
        .call("pty.takeControl", { sessionId, viewId, ifFree })
        .then((result) => {
          if (request !== ownership) return;
          control(result.controlling&&result.controlEpoch);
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
        log.push(slice);
      }
      lastSeq = payload.seq;
    };
    const offOutput = transport.on("pty.output", (payload) => {
      if (payload.sessionId !== sessionId || disposed) return;
      if (!attached) {
        if (pending.length>=256)pending.shift();
        pending.push(payload);
      }
      else write(payload);
    });

    const attach = async () => {
      if (disposed) return;
      const request = ++generation;
      const previousControl = ++ownership;
      setReady(false);
      setAttachError(false);
      setSessionGone(false);
      attached = false;
      pending = [];
      control(false);
      try {
        const snap = await transport.call("pty.attach", {
          sessionId,viewId,
          sinceSeq: lastSeq,
        });
        if (disposed || request !== generation) return;
        grid=snap.session;
        fitView();
        write({ seq: snap.seq, dataBase64: snap.snapshotBase64 });
        pending.forEach(write);
        pending = [];
        attached = true;
        setReady(true);
        if (previousControl === ownership) {
          control(snap.controlling&&snap.controlEpoch);
          if(!snap.controlling)take.current(true);
        }
        requestAnimationFrame(() => safeFit());
      } catch (err) {
        if (disposed || request !== generation) return;
        pending = [];
        attached = false;
        control(false);
        const msg = String(err);
        const missingSession = /session not found|not found/i.test(msg);
        setAttachError(true);
        setSessionGone(missingSession);
        if (missingSession) {
          // Stale session from a prior daemon run: sync PTY/thread state automatically instead of dumping raw RpcCallError.
          if (useWorkbenchStore.getState().transport===transport) void useWorkbenchStore.getState().refreshAll();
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
        setReady(false);
        control(false);
      }
    });

    return () => {
      disposed = true;
      writer.current?.stop();
      writer.current=null;
      canWrite.current=false;
      clearOwner(viewId);
      onHandle?.(null);
      offOutput();
      offState();
      document.removeEventListener("visibilitychange", restore);
      window.removeEventListener("online", restore);
      offControl();
      offSize();
      void transport.call("pty.detach", { sessionId,viewId }).catch(() => {});
    };
  }, [sessionId, transport, onHandle, viewOnly]);
  useEffect(()=>{if(opening&&!viewOnly)take.current(true)},[opening,viewOnly]);

  const action = attachError ? (
    <Action onClick={()=>retry.current()} className="shrink-0 px-3 py-1 text-xs text-[var(--accent-rose)]">
      {sessionGone ? (zh ? "会话已失效 · 重试" : "Session expired · Retry") : (zh ? "重试连接" : "Retry attachment")}
    </Action>
  ) : !ended && !controlling && !viewOnly ? (
    <Action disabled={!ready} onClick={()=>take.current()} className="shrink-0 px-3 py-1 text-xs text-[var(--accent-sky)]"
          style={platform.isMobileOS ? { minHeight: 36 } : undefined}>
      {zh ? "只读 · 接管终端" : "Watching · Take control"}
    </Action>
  ) : null;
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
      {actionsSlot ? createPortal(action, actionsSlot) : action}
      <div className="min-h-0 min-w-0 flex-1 overflow-auto" style={{backgroundColor:terminalTheme.background}}>
       <div ref={surface} data-testid="terminal-surface" className="h-full w-full">
       <Terminal
        key={sessionId}
        style={{height:"100%"}}
        onReady={()=>onReady.current()}
        ref={termRef}
        theme={terminalTheme}
        readOnly={viewOnly || platform.isMobileOS || !controlling}
        fontFamily="JetBrains Mono, ui-monospace, monospace"
        fontSize={12.5}
        lineHeight={1.32}
        scrollback={50000}
        onInput={(data) => input.current(data)}
        onResize={(cols, rows) => resize.current(cols,rows)}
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
       </div>
      </div>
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
              if(!writer.current)return;
              await writer.current.send(command+"\r");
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
