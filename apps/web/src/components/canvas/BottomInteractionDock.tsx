import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ComponentProps } from "react";
import { Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, CircleHelp, CornerDownLeft, PenLine, ShieldCheck, TriangleAlert } from "lucide-react";
import type { PermissionDecision, QuestionItem, Thread } from "@prism-rover/protocol";
import { Action, Field } from "@/components/ui/Controls";
import { useDecisionScroll } from "./useDecisionScroll";
import { ExtensionPreview } from "./ExtensionPreview";
import { ToolSourceBadge } from "@/components/ui/Badges";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";
import { answerPayload, chooseDecision, pickAnswer, writeAnswer } from "./needsYou.logic";
import { useAttention } from "@/store/attention";
import { connectedHost } from "@/store/hostStatus.logic";
import { blankAnswer, useDecisionState, useNeedsYou } from "./useNeedsYou";

function handlesShortcut(e: KeyboardEvent<HTMLDivElement>) {
  return !e.defaultPrevented && !e.repeat && !e.nativeEvent.isComposing && e.keyCode !== 229 &&
    !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey &&
    e.currentTarget.contains(e.target as Node) &&
    !(e.target as HTMLElement).closest("input,textarea,select,[contenteditable],fieldset:disabled");
}

export function BottomInteractionDock({ thread }: { thread: Thread }) {
  const entries = useNeedsYou().filter(e => e.owner === thread.id).reverse()
    .sort((a, b) => Number(a.item.kind === "alert") - Number(b.item.kind === "alert"));
  const host = useWorkbenchStore(s => s.activeNodeId);
  const zh = useWorkbenchStore(s => s.locale === "zh");
  const scope = JSON.stringify([host, thread.id]);
  const focus = useDecisionState(s => s.focus[scope]);
  const select = useDecisionState(s => s.select);
  const active = chooseDecision(entries, focus?.key);
  const index = active ? entries.indexOf(active) : -1;
  const collapsed = focus?.key === active?.key && focus?.collapsed;
  const origin = useWorkbenchStore(s => s.threads.find(t => t.id === active?.item.threadId));
  const t = useT();
  useEffect(() => {
    if (active && active.key !== focus?.key) select(scope, active.key);
  }, [active?.key, focus?.key, scope, select]);

  const card=useRef<HTMLDivElement>(null);
  const unread=useAttention(s=>!!active && s.items.some(i=>i.key===active.key&&!i.seen));
  useEffect(()=>{
    if(!active||!unread||collapsed||!card.current)return;
    const current=card.current;
    const seen=()=>{
      if(document.visibilityState!=="visible"||!current.isConnected)return;
      const box=current.getBoundingClientRect();
      if(box.width>0&&box.height>0&&box.top<window.innerHeight&&box.bottom>0)
        useAttention.getState().seen(active.key);
    };
    const observer=new IntersectionObserver(entries=>{if(entries.some(e=>e.isIntersecting))seen();});
    observer.observe(current);
    document.addEventListener("visibilitychange",seen);
    return ()=>{observer.disconnect();document.removeEventListener("visibilitychange",seen);};
  },[active?.key,collapsed,unread]);
  if (!active) return null;
  const { item, key } = active;
  const approval = item.kind === "permission";
  const q = item.kind === "question" ? item.question : null;
  const Icon = approval ? ShieldCheck : q ? CircleHelp : TriangleAlert;
  const label = approval ? t("dock.approval") :
    q ? t(q.source === "grill_me" ? "dock.grillMe" : "dock.question") :
      zh ? "需要你处理提醒" : "Needs you alert";
  const title = item.threadId !== thread.id ? origin?.title || label : q?.title || label;
  const toggle = () => select(scope, key, !collapsed);
  return (
    <div className="request-dock" ref={card}>
      <section className="decision-card" aria-label={label} data-request={item.kind}>
        <header>
          <Icon size={16} aria-hidden />
          <span title={title}>{title}</span>
          {approval && <ToolSourceBadge source={item.permission.source} />}
          {q?.totalSteps && q.totalSteps > 1 ? <small>{q.stepIndex} / {q.totalSteps}</small> : null}
          <div className="decision-controls">
            {entries.length > 1 && <>
              <Action aria-label={zh ? "上一个待办" : "Previous request"} disabled={index === 0}
                onClick={() => select(scope, entries[index - 1].key)}><ChevronLeft size={15}/></Action>
              <span aria-live="polite">{index + 1} / {entries.length}</span>
              <Action aria-label={zh ? "下一个待办" : "Next request"} disabled={index === entries.length - 1}
                onClick={() => select(scope, entries[index + 1].key)}><ChevronRight size={15}/></Action>
            </>}
            <Action aria-expanded={!collapsed} aria-label={collapsed
              ? zh ? "展开待办" : "Expand request"
              : zh ? "收起待办" : "Collapse request"} onClick={toggle}>
              {collapsed ? <ChevronUp size={15}/> : <ChevronDown size={15}/>}
            </Action>
          </div>
        </header>
        {!collapsed && <RequestBody key={key} entry={active} host={host} collapse={toggle} />}
      </section>
    </div>
  );
}

// Replacing a card detaches its inputs. Restore the range without moving
// keyboard focus from the composer or bringing up a mobile keyboard.
function ReplyField({ requestKey, fieldId, ...props }: ComponentProps<typeof Field> & {
  requestKey: string;
  fieldId: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const selections = useDecisionState.getState().drafts[requestKey]?.selections;
    if (selections && Object.hasOwn(selections, fieldId)) {
      ref.current?.setSelectionRange(...selections[fieldId]);
    }
  }, [requestKey, fieldId]);
  function remember() {
    const state = useDecisionState.getState();
    const draft = state.drafts[requestKey];
    const input = ref.current;
    if (!draft || !input || input.selectionStart == null || input.selectionEnd == null) return;
    const { selectionStart: start, selectionEnd: end } = input;
    const direction = input.selectionDirection ?? "none";
    const previous = draft.selections?.[fieldId];
    if (previous?.[0] === start && previous[1] === end && previous[2] === direction) return;
    state.setDraft(requestKey, {
      selections: { ...draft.selections, [fieldId]: [start, end, direction] },
    });
  }
  return <Field {...props} ref={ref} onSelect={remember} onBlur={remember} />;
}

function RequestBody({ entry, host, collapse }: {
  entry: ReturnType<typeof useNeedsYou>[number];
  host: string | null;
  collapse: () => void;
}) {
  const { item, key } = entry;
  const t = useT();
  const zh = useWorkbenchStore(s => s.locale === "zh");
  const ownerOnly = item.kind === "permission" && (item.permission.hostOnly ||
    ["host_automation","plugin_tool","plugin_read"].includes(item.permission.actionKind));
  const onHost = useWorkbenchStore(s => s.canManageAgents);
  const readOnly = useWorkbenchStore(s => s.access === "view");
  const online = useWorkbenchStore(s=>!!connectedHost(s) && !!s.receiptScope);
  const viewOnly = readOnly || (ownerOnly && !onHost) || (item.kind === "permission" && !!item.permission.redacted);
  const draft = useDecisionState(s => s.drafts[key] ?? blankAnswer);
  const setDraft = useDecisionState(s => s.setDraft);
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const p = item.kind === "permission" ? item.permission : null;
  const q = item.kind === "question" ? item.question : null;
  const archiving = useWorkbenchStore(s => s.desk?.sessions[item.threadId]?.state === "archiving");
  const localPreview = p && (p.actionKind === "plugin_tool" || p.actionKind === "plugin_read") && p.toolName;
  const transport = useWorkbenchStore(s=>s.transport);
  const [preview, setPreview] = useState<{key:string; value?: Record<string,unknown>}>();
  useEffect(()=>{
    if (!localPreview || !p || viewOnly) return;
    let active = true;
    void transport.call("extension.preview",{permissionId:p.id,threadId:p.threadId})
      .then(value=>{ if(active) setPreview({key,value}) })
      .catch(()=>{ if(active) setPreview({key}) });
    return ()=>{ active=false };
  },[localPreview, p?.id, p?.threadId, viewOnly, transport, key]);
  const disclosure = preview?.key===key ? preview.value : undefined;
  const blocked = Boolean(localPreview && !disclosure);
  const answers = q && answerPayload(q, draft);
  const scrolling = useDecisionScroll();

  async function send(act: (s: ReturnType<typeof useWorkbenchStore.getState>) => Promise<void>) {
    const state = useWorkbenchStore.getState();
    if (sending.current || !online || state.access === "view" || connectedHost(state) !== host) return;
    const pending = p ? state.permissions : state.questions;
    if (!pending.some(i => i.id === item.id && i.threadId === item.threadId &&
      i.status === "pending" && i.createdAt === item.createdAt)) return;
    sending.current = true;
    setBusy(true);
    try {
      await act(state);
    } catch (err) {
      if (state.transport === useWorkbenchStore.getState().transport) state.showToast(String(err), "error");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  const approve = (decision: PermissionDecision) => {
    if (!p || viewOnly || (blocked && decision!=="deny") || ((!onHost || p.single) && decision === "allow_always")) return;
    void send(s => s.resolvePermission(p.id, decision, decision === "deny" ? draft.reason.trim() || undefined : undefined));
  };
  const submit = () => {
    if (q && answers) void send(s => s.answerQuestion(q.id, answers));
  };
  const pick = (question: QuestionItem, label: string) => setDraft(key, pickAnswer(draft, question, label));
  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    if (!handlesShortcut(e)) return;
    if (e.key === "Escape") { e.preventDefault(); collapse(); return; }
    if (viewOnly || busy) return;
    if (p && !draft.denying) {
      const action = e.key.toLowerCase();
      if (action === "n") setDraft(key, { denying: true });
      else if (action === "y") approve("allow_once");
      else if (action === "a" && onHost && !p.single) approve("allow_always");
      else return;
      e.preventDefault();
    }
    if (q?.questions.length === 1 && /^[1-9]$/.test(e.key)) {
      const index = Number(e.key) - 1;
      const option = q.questions[0].options[index];
      if (option) {
        e.preventDefault();
        scrolling.follow(scrolling.ref.current?.querySelectorAll<HTMLElement>(".decision-option")[index]);
        pick(q.questions[0], option.label);
      }
    }
    if (q && e.key === "Enter" && e.target === e.currentTarget) {
      e.preventDefault();
      submit();
    }
  }

  const customField = (question: QuestionItem) => (
    (question.allowCustom !== false || !question.options.length) &&
      <label className="decision-custom">
        <PenLine size={14}/>
        <ReplyField requestKey={key} fieldId={"answer:" + question.id} placeholder={t("dock.customPlaceholder")} aria-label={question.prompt}
          value={Object.hasOwn(draft.custom, question.id) ? draft.custom[question.id] : ""}
          onChange={e => setDraft(key, writeAnswer(draft, question, e.target.value))}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || e.keyCode === 229 || e.repeat) return;
            if (e.key === "Enter") { e.preventDefault(); submit(); }
          }}
        />
      </label>
  );

  return (
    <div className="decision-body" data-questions={q ? true : undefined} tabIndex={0} onKeyDown={onKey} aria-busy={busy}>
      {!online && <p role="status">{zh?"连接主机后才可提交，未自动发送。":"Reconnect to submit. Nothing was sent."}</p>}
      <fieldset disabled={viewOnly || busy || !online}>
        {p && viewOnly && <p role="status">{readOnly
          ? (zh ? "仅审批人可查看操作详情。" : "Details are only available to an approver.")
          : ownerOnly ? (zh ? "请在项目所在的主机上查看并确认。" : "Review on the project host.")
          : (zh ? "正在核对待审批操作…" : "Checking the pending request…")}</p>}
        {p && !viewOnly && <>
          {!localPreview && <h4>{p.title}</h4>}
          {ownerOnly && p.description ? <pre>{p.description}</pre> : !localPreview && p.description && p.description !== p.title && <p>{p.description}</p>}
          {localPreview && (disclosure ? <ExtensionPreview value={disclosure} zh={zh}/>
            : <p role="status">{preview?.key===key || viewOnly ? (zh ? "请在项目所在的主机上查看并确认。" : "Review on the project host.") : (zh ? "正在核对本机权限…" : "Checking local permissions…")}</p>)}
          {!localPreview && (p.toolName || p.filePath) && <code>{[p.toolName, p.filePath].filter(Boolean).join(" · ")}</code>}
          {!ownerOnly && p.command && <pre>$ {p.command}</pre>}
          {p.diffPreview && <pre>{p.diffPreview}</pre>}
          <div className="decision-actions">
            {draft.denying ? <>
              <ReplyField requestKey={key} fieldId="reason" value={draft.reason} onChange={e => setDraft(key, {reason: e.target.value})}
                onKeyDown={e => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229 || e.repeat) return;
                  if (e.key === "Enter") { e.preventDefault(); approve("deny"); }
                  if (e.key === "Escape") { e.stopPropagation(); setDraft(key, {denying: false}); }
                }}
                placeholder={t("timeline.denyReasonPlaceholder")} aria-label={t("timeline.denyReasonPlaceholder")} autoFocus />
              <Action onClick={() => setDraft(key, {denying: false})}>{zh ? "取消" : "Cancel"}</Action>
              <Action className="decision-negative" onClick={() => approve("deny")}>{t("timeline.confirmDeny")}</Action>
            </> : <>
              <Action onClick={() => setDraft(key, {denying: true})}>{t("timeline.deny")}</Action>
              {onHost && !p.single && <Action disabled={blocked} onClick={() => approve("allow_always")}>
                {p.toolName?.includes(".") ? (zh ? "本会话允许" : "Allow in this chat") : t("timeline.allowAlways")}
              </Action>}
              <Action disabled={blocked} className="decision-send" onClick={() => approve("allow_once")}>{t("timeline.allowOnce")}</Action>
            </>}
          </div>
        </>}
        {q && <>
          <div className="decision-options" ref={scrolling.ref}>
            {archiving && q.source === "grill_me" && <p role="status">
              {zh ? "回答后将继续此会话并取消归档。跳过后，本轮结束时归档。" :
                "Replying keeps this chat open. Skip to archive when this turn ends."}
            </p>}
            {q.questions.map(question => (
              <div className="decision-question" key={question.id}>
                <h4>{question.prompt}{question.multiSelect && <small>{zh ? "可多选" : "Choose all that apply"}</small>}</h4>
                {question.context && question.context !== question.prompt && !(q.questions.length===1 && (q.title===question.context || q.title?.endsWith(" · "+question.context))) && <p>{question.context}</p>}
                {question.options.map((opt, i) => {
                  const active = Object.hasOwn(draft.picks, question.id) && draft.picks[question.id].includes(opt.label);
                  const label = opt.recommended ? opt.label.replace(/\s*[（(]\s*(?:推荐|recommended)\s*[)）]\s*$/i, "") || opt.label : opt.label;
                  return <Action key={opt.id} aria-pressed={active} className="decision-option" onClick={e => {
                    scrolling.follow(e.currentTarget);
                    pick(question, opt.label);
                  }}>
                    <kbd>{active ? <Check size={13}/> : i + 1}</kbd>
                    <span>{label}{opt.recommended && <small>{t("dock.recommended")}</small>}
                      {opt.description && <span>{opt.description}</span>}
                    </span>
                  </Action>;
                })}
                {q.questions.length !== 1 && customField(question)}
              </div>
            ))}
          </div>
          <div className="decision-response">
            {q.questions.length === 1 && customField(q.questions[0])}
            <div className="decision-actions">
              <Action className="decision-stop" onClick={() => void send(s => s.cancelTurn(item.threadId))}>{t("composer.stop")}</Action>
              <Action onClick={() => void send(s => s.answerQuestion(q.id, {}, true))}>{t("dock.skip")}</Action>
              <Action disabled={!answers || busy || viewOnly} className="decision-send" onClick={submit}>
                {t("dock.submitAnswer")}<CornerDownLeft size={13}/>
              </Action>
            </div>
          </div>
        </>}
        {item.kind === "alert" && <>
          <h4>{item.title}</h4>
          <p>{item.detail}</p>
          {item.alertKind === "quota_429" && item.threadId === entry.owner &&
            <div className="decision-actions">
              <Action onClick={() => useWorkbenchStore.getState().setModal("handoffOpen", true)}>{zh ? "切换助手接力" : "Handoff"}</Action>
            </div>}
        </>}
      </fieldset>
    </div>
  );
}
