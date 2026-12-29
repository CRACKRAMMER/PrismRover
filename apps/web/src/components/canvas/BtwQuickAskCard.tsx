import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowUp,
  Loader2,
  MessageSquareDashed,
  PanelRight,
  Square,
  X,
} from "lucide-react";
import type { Thread } from "@prism-rover/protocol";
import { Action, Field } from "@/components/ui/Controls";
import { Reply } from "./ChatParts";
import {
  FOLLOW_REARM_THRESHOLD,
  evaluateTimelineScroll,
} from "./eventTimeline.logic";
import { useBtwQuickAsk } from "@/store/btwQuickAsk";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

/**
 * Ephemeral floating `/btw` quick-ask card mounted directly above the Composer.
 * Answers side questions without polluting the main thread context; `Esc` closes it,
 * and "Pin to right" promotes it into the right-pane Side Chat tab for deeper follow-ups.
 */
export function BtwQuickAskCard({ thread, onFirstAsk, starting }: {
  thread: Pick<Thread,"id" | "worktreeId">;
  onFirstAsk?: (question: string) => Promise<boolean | undefined> | undefined;
  starting?: boolean;
}) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const transport = useWorkbenchStore((s) => s.transport);
  const threads = useWorkbenchStore((s) => s.threads);
  const threadEvents = useWorkbenchStore((s) => s.threadEvents);
  const streamingDeltas = useWorkbenchStore((s) => s.streamingDeltas);
  const loadThread = useWorkbenchStore((s) => s.loadThread);

  const host = useWorkbenchStore(s=>s.activeNodeId);
  const nodeId = useBtwQuickAsk(s=>s.nodeId);
  const open = useBtwQuickAsk((s) => s.open);
  const parentThreadId = useBtwQuickAsk((s) => s.parentThreadId);
  const sideThreadId = useBtwQuickAsk((s) => s.sideThreadId);
  const forkedTurn = useBtwQuickAsk((s) => s.forkedTurn);
  const quote = useBtwQuickAsk((s) => s.quote);
  const sending = useBtwQuickAsk((s) => s.sending) || !!starting;
  const error = useBtwQuickAsk((s) => s.error);
  const ask = useBtwQuickAsk((s) => s.ask);
  const pinToRightPane = useBtwQuickAsk((s) => s.pinToRightPane);
  const dismiss = useBtwQuickAsk((s) => s.dismiss);

  const [followUp, setFollowUp] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickyRef = useRef(true);
  const programmaticRef = useRef(false);
  const lastProgrammaticTopRef = useRef(0);
  const upwardGuardRef = useRef(false);
  const lastTouchYRef = useRef<number | null>(null);
  const prevScrollRef = useRef<{
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
  } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const visible = open && !!host && nodeId===host && parentThreadId === thread.id;
  const sideThread = sideThreadId
    ? threads.find((t) => t.id === sideThreadId && t.sideChatParentId===thread.id)
    : undefined;
  const events = sideThread ? (threadEvents[sideThread.id] ?? []) : [];
  const liveDelta = sideThread
    ? Object.values(streamingDeltas[sideThread.id] ?? {}).join("")
    : "";
  const waiting = useWorkbenchStore(s=>!!sideThreadId && (
    s.questions.some(q=>q.threadId===sideThreadId&&q.status==="pending") ||
    s.permissions.some(p=>p.threadId===sideThreadId&&p.status==="pending")));
  const isWorking = sending || sideThread?.status === "working" || waiting;

  useEffect(() => {
    if (visible && sideThreadId && !threadEvents[sideThreadId]) {
      void loadThread(sideThreadId);
    }
  }, [visible, sideThreadId, threadEvents, loadThread]);

  useEffect(() => {
    if (!visible) return;
    if(!sideThreadId) inputRef.current?.focus();
  }, [visible,sideThreadId]);

  // Handle Escape before the rich editor consumes it, but leave nested
  // menus, IME, other focused panes and native dialogs in control.
  useLayoutEffect(()=>{
    if(!visible||waiting)return;
    const onKey=(e:KeyboardEvent)=>{
      if(e.key!=="Escape"||e.isComposing||e.keyCode===229||e.defaultPrevented||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey)return;
      if(document.querySelector("dialog[open],[aria-modal=true],.composer-options,.runtime-picker,.format-panel,.thread-find,.document-add-menu,.side-context-menu,.project-reference"))return;
      if(e.target instanceof HTMLElement&&e.target.closest(".document-stage, [data-pty-panel], [data-browser-preview], .decision-dock"))return;
      e.preventDefault();
      e.stopPropagation();
      dismiss();
      window.dispatchEvent(new Event("rover-focus-composer"));
    };
    window.addEventListener("keydown",onKey,true);
    return ()=>window.removeEventListener("keydown",onKey,true);
  },[visible,dismiss,waiting]);

  useEffect(() => {
    stickyRef.current = true;
    upwardGuardRef.current = false;
    programmaticRef.current = false;
    prevScrollRef.current = null;
  }, [sideThreadId, visible]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickyRef.current) return;
    const targetTop = Math.max(0, el.scrollHeight - el.clientHeight);
    if (Math.abs(el.scrollTop - targetTop) <= 0.5) return;
    programmaticRef.current = true;
    el.scrollTop = el.scrollHeight;
    lastProgrammaticTopRef.current = el.scrollTop;
    prevScrollRef.current = {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    };
    requestAnimationFrame(() => {
      programmaticRef.current = false;
    });
  }, [events.length, liveDelta]);

  // A pending decision for this side chat is actionable in the parent's dock.
  // Keep the compact draft mounted while allowing the decision itself to fit.
  if (!visible || (waiting && sideThread)) return null;

  const effectiveForkTurn = sideThread?.forkedTurn ?? forkedTurn ?? 0;
  const visibleMessages = events.filter(
    (e) =>
      (e.kind === "user_message" || e.kind === "assistant_message" || e.kind === "error") &&
      (effectiveForkTurn === 0 || e.turn > effectiveForkTurn),
  );

  const submitFollowUp = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = followUp.trim();
    if (!q || isWorking || viewOnly) return;
    if(await (onFirstAsk ? onFirstAsk(q) : ask(thread.id,q)))setFollowUp(prev=>prev===followUp?"":prev);
  };

  const stopSide = async () => {
    if (!sideThread||!sideThreadId||viewOnly||sending) return;
    try {
      await transport.call("thread.cancel", { threadId: sideThreadId });
    } catch {
      useWorkbenchStore.getState().showToast(zh?"停止未确认，请检查侧聊":"Stop not confirmed. Check the side chat.","error");
    }
  };

  return (
    <div className="btw-card px-3.5 pb-1.5 sm:px-6">
      <section
        aria-label={zh ? "/btw 浮层快问" : "/btw quick ask"}
        className="mx-auto max-w-[760px] overflow-hidden rounded-xl border border-[var(--accent-sky)]/35 bg-[var(--bg-surface)] shadow-md"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/80 px-3 py-1.5 text-[11.5px]">
          <div className="flex min-w-0 items-center gap-1.5">
            <MessageSquareDashed className="h-3.5 w-3.5 shrink-0 text-[var(--accent-sky)]" />
            <span className="font-mono-num font-semibold text-[var(--text-primary)]">
              /btw
            </span>
            <span className="truncate text-[var(--text-muted)]">
              {zh
                ? "浮层快问 · 不污染主线程上下文"
                : "Ephemeral side question · isolated from main context"}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {sideThread && (
              <Action
                type="button"
                disabled={sending}
                onClick={pinToRightPane}
                title={
                  zh
                    ? "固定到右侧分栏继续多轮讨论"
                    : "Pin to right-pane Side Chat tab"
                }
                className="hidden md:inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-[10.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <PanelRight className="h-3 w-3" />
                <span>{zh ? "固定到右侧" : "Pin right"}</span>
              </Action>
            )}
            <Action
              type="button"
              onClick={dismiss}
              title={zh ? "关闭 (Esc)" : "Dismiss (Esc)"}
              aria-label={zh ? "关闭快问" : "Dismiss quick ask"}
              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </Action>
          </div>
        </div>

        {/* Quoted snippet when triggered from assistant text */}
        {quote && (
          <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-3 py-1.5 text-[11px] text-[var(--text-secondary)]">
            <span className="line-clamp-2 italic">“{quote}”</span>
          </div>
        )}

        {/* Messages / Live Answer */}
        {(visibleMessages.length > 0 || liveDelta || isWorking || error) && (
          <div
            ref={scrollRef}
            onWheel={(e) => {
              if (e.ctrlKey || e.metaKey || e.shiftKey || e.deltaY === 0) return;
              if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
              if (e.deltaY < 0) {
                stickyRef.current = false;
                upwardGuardRef.current = true;
              } else {
                upwardGuardRef.current = false;
              }
            }}
            onTouchStart={(e) => {
              lastTouchYRef.current = e.touches[0]?.clientY ?? null;
            }}
            onTouchMove={(e) => {
              const y = e.touches[0]?.clientY;
              if (y !== undefined && lastTouchYRef.current !== null) {
                if (y - lastTouchYRef.current > 1) {
                  stickyRef.current = false;
                  upwardGuardRef.current = true;
                } else if (y - lastTouchYRef.current < -2) {
                  upwardGuardRef.current = false;
                }
              }
              if (y !== undefined) lastTouchYRef.current = y;
            }}
            onTouchEnd={() => {
              lastTouchYRef.current = null;
            }}
            onScroll={({ currentTarget: el }) => {
              const prev = prevScrollRef.current;
              const outcome = evaluateTimelineScroll({
                scrollHeight: el.scrollHeight,
                clientHeight: el.clientHeight,
                scrollTop: el.scrollTop,
                programmaticScroll: programmaticRef.current,
                lastProgrammaticTop: lastProgrammaticTopRef.current,
                prevScrollTop: prev?.scrollTop,
                prevScrollHeight: prev?.scrollHeight,
                prevClientHeight: prev?.clientHeight,
                currentlyFollowing: stickyRef.current,
                detachGuardActive: upwardGuardRef.current,
              });
              prevScrollRef.current = {
                scrollTop: el.scrollTop,
                scrollHeight: el.scrollHeight,
                clientHeight: el.clientHeight,
              };
              const dist = Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop);
              if (dist > FOLLOW_REARM_THRESHOLD) upwardGuardRef.current = false;
              programmaticRef.current = outcome.nextProgrammaticScroll;
              if (!outcome.ignored) stickyRef.current = outcome.nextFollowing;
            }}
            className="btw-scroll max-h-[260px] space-y-2.5 overflow-y-auto px-3 py-2.5 text-[12.5px]"
          >
            {visibleMessages.map((ev) => {
              if(ev.kind==="error")return <p key={ev.id} role="status" className="text-[var(--accent-rose)]">{ev.payload.message}</p>;
              if (ev.kind === "user_message") {
                const text = String(
                  (ev.payload as { text?: string }).text ?? "",
                );
                return (
                  <div key={ev.id} className="flex justify-end">
                    <div className="max-w-[85%] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]">
                      {text}
                    </div>
                  </div>
                );
              }
              const text = String((ev.payload as { text?: string }).text ?? "");
              return (
                <div key={ev.id} className="text-[var(--text-primary)]">
                  <Reply text={text} worktreeId={thread.worktreeId} />
                </div>
              );
            })}
            {liveDelta && (
              <div className="text-[var(--text-primary)]">
                <Reply text={liveDelta} worktreeId={thread.worktreeId} />
              </div>
            )}
            {isWorking && !liveDelta && (
              <div className="flex items-center gap-1.5 text-[11.5px] text-[var(--text-muted)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent-sky)]" />
                <span>{waiting?(zh?"有待处理的请求":"Waiting for a decision"):(zh?"正在处理…":"Working…")}</span>
              </div>
            )}
            {error && (
              <p className="text-[11.5px] text-[var(--accent-rose)]">{error}</p>
            )}
          </div>
        )}

        {/* Compact Follow-up Input */}
        <form
          onKeyDown={e=>{
            if(e.key==="Enter"&&(e.nativeEvent.isComposing||e.keyCode===229))e.preventDefault();
          }}
          onSubmit={(e) => void submitFollowUp(e)}
          className="flex items-center gap-1.5 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-2.5 py-1.5"
        >
          <Field
            ref={inputRef}
            value={followUp}
            onChange={(e) => setFollowUp(e.target.value)}
            disabled={viewOnly||sending}
            placeholder={
              sideThreadId
                ? zh
                  ? "继续追问… (Esc 关闭)"
                  : "Ask a follow-up… (Esc to close)"
                : zh
                  ? "输入顺便想问的问题，不干扰主对话… (Esc 关闭)"
                  : "Ask a quick side question without interrupting the main chat… (Esc to close)"
            }
            className="h-7 flex-1 border-none bg-transparent text-[12px] shadow-none"
          />
          {isWorking ? (
            <Action
              type="button"
              disabled={viewOnly||sending||!sideThread}
              onClick={() => void stopSide()}
              title={zh ? "停止" : "Stop"}
              className="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--accent-rose)]/15 text-[var(--accent-rose)]"
            >
              <Square className="h-3 w-3" />
            </Action>
          ) : (
            <Action
              type="submit"
              disabled={!followUp.trim() || viewOnly}
              title={zh ? "发送快问" : "Ask"}
              className="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--btn-primary-bg)] text-[var(--btn-primary-fg)] disabled:opacity-40"
            >
              <ArrowUp className="h-3.5 w-3.5" />
            </Action>
          )}
        </form>
      </section>
    </div>
  );
}
