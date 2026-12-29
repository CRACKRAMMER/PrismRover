import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Bot, ChevronRight, RefreshCcw, Wrench } from "lucide-react";
import { useWorkbenchStore as useStore } from "@/store/useWorkbenchStore";
import { useStreamingStore } from "@/store/useStreamingStore";
import { useDocuments } from "@/store/documents";
import { decisionOwner, isDelegatedThread } from "../canvas/needsYou.logic";
import { displayReply } from "../canvas/eventTimeline.logic";
import { Reply, StreamingReply, streamingText } from "../canvas/ChatParts";
import { delegationStatus } from "../canvas/DelegationCard";
import { forwardLabel } from "../canvas/delegationRoute.logic";
import { childActivity, buildDelegationRenderMap, isNativeChild, formatProviderBadge, resolveDelegationStatusTone } from "../canvas/delegationCard.logic";

type ChildTab = { threadId: string; ownerThreadId: string };

export default function DelegationDocument(props: ChildTab) {
  return isNativeChild(props.threadId)
    ? <ProviderActivity {...props}/> : <HostActivity {...props}/>;
}

function returnToOwner(owner: string) {
  useDocuments.getState().focus();
  const s = useStore.getState();
  if (s.activeThreadId !== owner) void s.selectThread(owner);
  else if (window.matchMedia("(max-width: 1024px)").matches) useStore.setState({inspectorOpen:false});
}

// Provider-native agents have no PrismRover thread, PTY or editable composer.
// Resolve only from the bound owner's event stream, never thread.get(key).
function ProviderActivity({ threadId, ownerThreadId }: ChildTab) {
  const events = useStore(s => s.threadEvents[ownerThreadId]);
  const owner = useStore(s => s.threads.find(t => t.id === ownerThreadId));
  const zh = useStore(s => s.locale === "zh");
  const model = useMemo(() => Array.from(buildDelegationRenderMap(events ?? []).primaryByEventId.values())
    .find(m => m.source && m.threadId === threadId), [events, threadId]);
  const t = (cn: string, en: string) => zh ? cn : en;
  if (!model || !owner) return <div className="doc-empty" role="status">
    {t("尚未收到这条委派记录", "Waiting for this agent’s activity")}
  </div>;
  const text = displayReply(model.assistantText ?? "");
  const waiting = model.status === "blocked";
  const tone = resolveDelegationStatusTone(model.status);
  return (
    <section className="delegation-document" data-testid="delegation-document"
      aria-label={t("子 Agent 只读记录", "Read-only subagent activity")}>
      <header data-state={tone}>
        <Bot size={16}/><strong>{formatProviderBadge(model.provider)}</strong>
        <span className="delegate-name">{model.role}</span>
        <span className="delegate-status">{delegationStatus(model.status, zh)}</span>
      </header>
      <div className="delegate-feed">
        {model.depth > 1 && <p>{t("委派层级 ", "Delegation depth ")}{model.depth}</p>}
        {text ? <Reply text={text} worktreeId={owner.worktreeId}/> :
          <p role="status">{waiting ? t("请在发起会话中处理请求", "Respond in the originating session")
            : tone === "working" ? t("正在处理，等待助手返回结果…", "Waiting for a result…")
            : t("助手没有返回可展示的结果", "The provider shared no result")}</p>}
      </div>
      <footer>
        <button type="button" className="delegate-link" onClick={() => returnToOwner(ownerThreadId)}>
          <ArrowLeft size={14}/>{waiting ? t("在发起会话处理", "Respond in originating session") : t("返回发起会话", "Return to originating session")}
        </button>
        <small>{t("只读", "Read only")}</small>
      </footer>
    </section>
  );
}

function HostActivity({ threadId, ownerThreadId }: ChildTab) {
  const zh = useStore(s => s.locale === "zh");
  const transport = useStore(s => s.transport);
  const active = useStore(s => s.activeThreadId);
  const threads = useStore(s => s.threads);
  const events = useStore(s => s.threadEvents[threadId]);
  const deltas = useStreamingStore(s => s.deltas[threadId]);
  const thread = threads.find(t => t.id === threadId);
  const owner = decisionOwner(threadId, threads);
  const parentEvents = useStore(s => thread?.parentThreadId ? s.threadEvents[thread.parentThreadId] : undefined);
  const card = useMemo(() => Array.from(buildDelegationRenderMap(parentEvents ?? []).primaryByEventId.values())
    .find(m => m.threadId === threadId && m.childTurn === thread?.turnCount), [parentEvents, threadId, thread?.turnCount]);
  const bound = thread && isDelegatedThread(thread) && threadId !== owner && ownerThreadId === owner;
  const [load, retry] = useState(0);
  const [state, setState] = useState<"pending" | "ready" | "error">("pending");
  const viewport = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const t = (cn: string, en: string) => zh ? cn : en;
  const pending = useStore(s => s.questions.some(q => q.threadId === threadId && q.status === "pending")
    || s.permissions.some(p => p.threadId === threadId && p.status === "pending"));
  useEffect(() => {
    let live = true;
    following.current = true;
    setState("pending");
    void (async () => {
      let s = useStore.getState();
      if (decisionOwner(threadId, s.threads) !== ownerThreadId) await s.refreshAll();
      s = useStore.getState();
      if (!live || transport !== s.transport) return;
      if (decisionOwner(threadId, s.threads) !== ownerThreadId) throw new Error();
      await s.loadThread(threadId);
      if (live) setState("ready");
    })().catch(() => { if (live) setState("error"); });
    return () => { live = false; };
  }, [threadId, ownerThreadId, transport, load]);

  const nested = useMemo(() => threads.filter(t => t.parentThreadId === threadId
    && isDelegatedThread(t) && t.repoId === thread?.repoId), [threads, threadId, thread?.repoId]);
  useEffect(() => {
    const el = viewport.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [events, deltas, state]);

  if (!bound || state === "error") return (
    <div className="doc-empty" role="status">
      {state === "pending" ? "…" : <>
        <p>{t("无法加载这条委派记录", "Unable to load this delegation")}</p>
        <button type="button" onClick={() => retry(n => n + 1)}><RefreshCcw size={14}/>{t("重试", "Retry")}</button>
      </>}
    </div>
  );
  const goBack = () => returnToOwner(owner);
  const status = childActivity(thread, events, card, pending);
  return (
    <section className="delegation-document" data-testid="delegation-document"
      aria-label={t("子 Agent 只读记录", "Read-only subagent activity")}>
      <header data-state={resolveDelegationStatusTone(status)}>
        <Bot size={16} /> <strong>{formatProviderBadge(thread.provider)}</strong>
        <span className="delegate-name">{thread.model}</span>
        <span className="delegate-status">{delegationStatus(status, zh)}</span>
      </header>
      <div ref={viewport} className="delegate-feed" onScroll={e => {
        const el = e.currentTarget;
        following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
      }}>
        {events?.map(e => {
          switch (e.kind) {
            case "user_message": return <div key={e.id} className="delegate-instruction">{forwardLabel(e.payload.text, e.payload.attachments)}</div>;
            case "assistant_message": {
              const text = displayReply(e.payload.text);
              return text ? <Reply key={e.id} text={text} worktreeId={thread.worktreeId}/> : null;
            }
            case "tool_call": return <div key={e.id} className="delegate-tool"><Wrench size={13}/>{e.payload.summary || e.payload.toolName}</div>;
            case "error": return <p role="alert" key={e.id}>{e.payload.message}</p>;
            case "question_requested": return <div key={e.id} className="delegate-question">{e.payload.question.questions.map(q => <p key={q.id}>{q.prompt}</p>)}</div>;
            case "permission_requested": return <p key={e.id}>{e.payload.permission.title}</p>;
            default: return null;
          }
        })}
        {deltas && Object.entries(deltas).map(([id, text]) =>
          <StreamingReply key={id} text={streamingText(text)} worktreeId={thread.worktreeId} />)}
        {nested.map(child =>
          <button type="button" className="delegate-link" key={child.id} disabled={active !== owner}
            onClick={() => useStore.getState().openDelegation(child.id, child.title)}>
            <Bot size={14}/><span className="delegate-name">{child.title}</span><ChevronRight size={14}/>
          </button>)}
      </div>
      <footer>
        <button type="button" className="delegate-link" onClick={goBack}>
          <ArrowLeft size={14}/>{pending ? t("在发起会话处理", "Respond in originating session") : t("返回发起会话", "Return to originating session")}
        </button>
        <small>{t("只读", "Read only")}</small>
      </footer>
    </section>
  );
}
