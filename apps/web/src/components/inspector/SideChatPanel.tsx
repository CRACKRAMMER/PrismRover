import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  ArrowUpRight,
  Loader2,
  MessageSquareDashed,
  Plus,
  Square,
} from "lucide-react";
import { Action, TextField } from "@/components/ui/Controls";
import { ProviderBadge, ThreadStatusDot } from "@/components/ui/Badges";
import { Reply } from "@/components/canvas/ChatParts";
import {
  FOLLOW_REARM_THRESHOLD,
  evaluateTimelineScroll,
} from "@/components/canvas/eventTimeline.logic";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

import {useBtwQuickAsk,sendSidePrompt} from "@/store/btwQuickAsk";
import {isSideOf,sameDestination,sideScope} from "@/store/sideChat.logic";

const sideDrafts=new Map<string,string>();

export function SideChatPanel() {
  const host=useWorkbenchStore(s=>s.activeNodeId);
  const parent=useWorkbenchStore(s=>s.activeThreadId);
  return <ScopedPanel key={sideScope(host,parent)}/>;
}

function ScopedPanel() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const transport = useWorkbenchStore((s) => s.transport);
  const threads = useWorkbenchStore((s) => s.threads);
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const host=useWorkbenchStore(s=>s.activeNodeId);
  const scope=sideScope(host,activeThreadId);
  const selectedSideId=useBtwQuickAsk(s=>s.pinned?.scope===scope?s.pinned.sideId:null);
  const setSelectedSideId=useBtwQuickAsk(s=>s.selectPinned);
  const sessions=useWorkbenchStore(s=>s.desk?.sessions);
  const threadEvents = useWorkbenchStore((s) => s.threadEvents);
  const streamingDeltas = useWorkbenchStore((s) => s.streamingDeltas);
  const forkThread = useWorkbenchStore((s) => s.forkThread);
  const loadThread = useWorkbenchStore((s) => s.loadThread);
  const refreshAll = useWorkbenchStore((s) => s.refreshAll);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const showToast = useWorkbenchStore((s) => s.showToast);

  const parentThread = threads.find((t) => t.id === activeThreadId);
  const sideChats = useMemo(
    () =>
      activeThreadId
        ? threads.filter(t=>isSideOf(t,parentThread)&&!sessions?.[t.id]?.state)
        : [],
    [threads, activeThreadId,parentThread,sessions],
  );

  const [,refreshDraft]=useState(0);
  const live=useRef(true);
  useEffect(()=>{live.current=true;return ()=>{live.current=false};},[]);
  const [creating, setCreating] = useState(false);
  const [sending, setSending] = useState(false);
  const [promoting, setPromoting] = useState(false);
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

  const activeSide =
    sideChats.find((t) => t.id === selectedSideId) ?? sideChats[0] ?? null;

  const key=sideScope(host,activeThreadId,activeSide?.id);
  const draft=sideDrafts.get(key)??"";
  const setDraft=(text:string)=>{
    if(text)sideDrafts.set(key,text);
    else sideDrafts.delete(key);
    refreshDraft(v=>v+1);
  };
  const busy=creating||sending||promoting;
  const pending=useWorkbenchStore(s=>!!activeSide&&(
    s.permissions.some(p=>p.status==="pending"&&p.threadId===activeSide.id)||
    s.questions.some(q=>q.status==="pending"&&q.threadId===activeSide.id)));
  const running=activeSide?.status==="working"||pending;
  const current=()=>live.current&&!!activeThreadId&&sameDestination(
    {activeNodeId:host,activeThreadId,transport},useWorkbenchStore.getState(),activeThreadId);
  useEffect(()=>{
    if(activeSide && activeSide.id!==selectedSideId && !creating && !sending)setSelectedSideId(activeSide.id);
  },[activeSide?.id,selectedSideId,creating,sending,setSelectedSideId]);
  useEffect(() => {
    if (activeSide && !threadEvents[activeSide.id]) {
      void loadThread(activeSide.id);
    }
  }, [activeSide?.id, threadEvents, loadThread]);

  const events = activeSide ? (threadEvents[activeSide.id] ?? []).filter(ev=>ev.turn>(activeSide.forkedTurn??0)) : [];
  const liveDelta = activeSide
    ? Object.values(streamingDeltas[activeSide.id] ?? {}).join("")
    : "";

  useEffect(() => {
    stickyRef.current = true;
    upwardGuardRef.current = false;
    programmaticRef.current = false;
    prevScrollRef.current = null;
  }, [activeSide?.id]);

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

  const handleCreateSideChat = async () => {
    if (!parentThread || busy || viewOnly || !current()) return;
    setCreating(true);
    try {
      const child = await forkThread(parentThread.id, undefined, {
        sideChat: true,
        title: zh
          ? `侧栏快问 · ${parentThread.title}`
          : `Side Chat · ${parentThread.title}`,
      });
      if (child && current()) {
        setSelectedSideId(child.id);
        await loadThread(child.id);
      }
    } finally {
      setCreating(false);
    }
  };

  const handleSend = async () => {
    const text = draft.trim();
    if (!text || !parentThread || busy || viewOnly || running || !current()) return;
    setSending(true);
    let sentKey=key;
    const failed=()=>{if(current())showToast(zh?"未确认发送，请核对侧聊后重试":"Send not confirmed. Check the side chat before retrying.","error");};
    try {
      let target = activeSide;
      if (!target) {
        const created = await forkThread(parentThread.id, undefined, {
          sideChat:true, title:(zh?"侧栏快问 · ":"Side Chat · ")+text.slice(0,28)
        });
        if(!created||!current())return;
        target=created;
        sentKey=sideScope(host,activeThreadId,target.id);
        if(sideDrafts.get(key)!==draft||sideDrafts.has(sentKey))return;
        sideDrafts.set(sentKey,draft);
        sideDrafts.delete(key);
        setSelectedSideId(created.id);
      }
      if(!await sendSidePrompt(useWorkbenchStore.getState(),parentThread.id,target,text)){
        failed();
        return;
      }
      if(sideDrafts.get(sentKey)===draft)sideDrafts.delete(sentKey);
      refreshDraft(n=>n+1);
    } catch {
      failed();
    } finally {
      setSending(false);
    }
  };

  const handlePromote = async () => {
    if (!activeSide || busy || viewOnly || !current()) return;
    setPromoting(true);
    try {
      await transport.call("thread.promote", { threadId: activeSide.id });
      if(!current())return;
      await refreshAll();
      if(!current())return;
      await selectThread(activeSide.id);
      if(useWorkbenchStore.getState().activeNodeId!==host)return;
      showToast(
        zh ? "已提升为主线程" : "Promoted Side Chat to main thread",
        "success",
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setPromoting(false);
    }
  };

  const handleStop = async () => {
    if (!activeSide || viewOnly || !current()) return;
    try {
      await transport.call("thread.cancel", { threadId: activeSide.id });
    } catch {
      if(current())showToast(zh?"停止未确认":"Stop not confirmed","error");
    }
  };

  if (!parentThread) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-[var(--text-muted)]">
        <MessageSquareDashed size={24} className="opacity-50" />
        <p>
          {zh
            ? "请先打开一个主会话，再在右侧发起不污染主上下文的侧栏快问。"
            : "Select a thread first to ask side questions without polluting its context."}
        </p>
      </div>
    );
  }

  return (
    <div data-testid="sidechat" className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)] text-xs">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <MessageSquareDashed size={14} className="shrink-0 text-[var(--accent-sky)]" />
          <span className="truncate font-semibold text-[var(--text-primary)]">
            {zh ? "侧栏快问 (Side Chat)" : "Side Chat"}
          </span>
          {activeSide && <ThreadStatusDot status={activeSide.status} />}
        </div>
        <div className="flex items-center gap-1">
          {activeSide && !viewOnly && (
            <Action
              type="button"
              disabled={busy||!!draft}
              onClick={() => void handlePromote()}
              title={zh ? "提升为独立主线程" : "Promote to main thread"}
              className="prism-focus inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <ArrowUpRight size={12} />
              <span>{zh ? "提升为主线程" : "Promote"}</span>
            </Action>
          )}
          {!viewOnly && (
            <Action
              type="button"
              disabled={busy}
              onClick={() => void handleCreateSideChat()}
              title={zh ? "基于主线程新建侧栏快问" : "Fork new side chat"}
              className="prism-focus inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {creating ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />}
              <span>{zh ? "新建" : "New"}</span>
            </Action>
          )}
        </div>
      </div>

      {/* Multi side-chat switcher pills */}
      {sideChats.length > 1 && (
        <div className="flex items-center gap-1 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/50 px-2.5 py-1.5">
          {sideChats.map((sc, idx) => (
            <Action
              key={sc.id}
              type="button"
              disabled={busy}
              aria-pressed={sc.id===activeSide?.id}
              title={sc.title}
              onClick={() => setSelectedSideId(sc.id)}
              className={`shrink-0 rounded-md px-2 py-0.5 text-[11px] ${
                sc.id === activeSide?.id
                  ? "bg-[var(--accent-sky)]/15 font-medium text-[var(--accent-sky)]"
                  : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              #{idx + 1} · {sc.title.replace(/^Side Chat · |^侧栏快问 · /, "").slice(0, 18)}
            </Action>
          ))}
        </div>
      )}

      {/* Message Stream */}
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
        className="sidechat-scroll flex-1 space-y-3 overflow-y-auto px-3 py-3"
      >
        {!activeSide || (!events.length&&!liveDelta&&activeSide.status!=="working") ? (
          <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)]/40 p-4 text-center text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
            <p className="font-medium text-[var(--text-primary)]">
              {zh ? "不污染主对话上下文的临时旁白" : "Lightweight branched Q&A"}
            </p>
            <p className="mt-1 text-[var(--text-muted)]">
              {zh
                ? "在下方直接输入问题，将自动基于当前主线程快照派生独立分支进行解答；有价值时可一键提升为主线程。"
                : "Ask a quick question below to fork a lightweight branch from the current thread snapshot without altering the main conversation."}
            </p>
          </div>
        ) : (
          <>
            {events
              .filter(
                (ev) =>
                  ev.kind === "user_message" ||
                  ev.kind === "assistant_message" ||
                  ev.kind === "error",
              )
              .map((ev) => {
                if (ev.kind === "user_message") {
                  return (
                    <div key={ev.id} className="flex justify-end">
                      <div className="max-w-[90%] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-[12px] whitespace-pre-wrap text-[var(--text-primary)]">
                        {ev.payload.text}
                      </div>
                    </div>
                  );
                }
                if (ev.kind === "assistant_message") {
                  return (
                    <div key={ev.id} className="space-y-1">
                      <div className="flex items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
                        <ProviderBadge provider={activeSide.provider} />
                        {ev.payload.model && (
                          <span className="font-mono-num">{ev.payload.model}</span>
                        )}
                      </div>
                      <Reply text={ev.payload.text} worktreeId={activeSide.worktreeId} />
                    </div>
                  );
                }
                if (ev.kind === "error") {
                  return (
                    <div
                      key={ev.id}
                      className="rounded-lg border border-[var(--accent-rose)]/40 bg-[var(--accent-rose)]/10 px-2.5 py-1.5 text-[11.5px] text-[var(--accent-rose)]"
                    >
                      {ev.payload.message}
                    </div>
                  );
                }
                return null;
              })}
            {liveDelta && (
              <div className="rounded-lg px-3 py-2 text-[12px] text-[var(--text-primary)]">
                <Reply text={liveDelta} worktreeId={activeSide.worktreeId}/>
              </div>
            )}
          </>
        )}
      </div>

      {/* Compact Composer */}
      {!viewOnly && (
        <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
          <div className="flex items-end gap-1.5">
            <TextField
              rows={2}
              value={draft}
              disabled={busy}
              placeholder={
                zh
                  ? "针对当前主会话快速提问（Enter 发送，Shift+Enter 换行）…"
                  : "Ask a side question (Enter to send, Shift+Enter for newline)…"
              }
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  e.keyCode !== 229
                ) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
              className="prism-focus flex-1 resize-none rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
            />
            {running ? (
              <Action
                type="button"
                onClick={() => void handleStop()}
                title={zh ? "停止" : "Stop"}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--accent-rose)]/40 bg-[var(--accent-rose)]/15 text-[var(--accent-rose)]"
              >
                <Square size={13} fill="currentColor" />
              </Action>
            ) : (
              <Action
                type="button"
                disabled={busy || !draft.trim()}
                onClick={() => void handleSend()}
                title={zh ? "发送" : "Send"}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--btn-primary-bg)] text-[var(--btn-primary-fg)] disabled:opacity-40"
              >
                {sending ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <ArrowUp size={15} />
                )}
              </Action>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
