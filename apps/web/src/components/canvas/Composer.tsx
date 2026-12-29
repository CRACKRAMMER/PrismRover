import { appendPrompt } from "./reedit.logic";
import {commandsFor} from "@/store/commandCatalog.logic";
import {cycleChat, startChat} from "@/shortcuts/workbench";
import {useKeyActions} from "@/shortcuts/actions";
import { isInterviewCommand, needsChartRole } from "./promptInput.logic";
import { ChartRoleNotice, roleFor, RolePicker } from "../ui/RolePicker";
import { product } from "@/platform/workspaces";
import { useState, useEffect, useMemo, useRef } from "react";
import {
  Archive,
  ArrowDown,
  ArrowUp,
  ArrowUpToLine,
  BookmarkPlus,
  CornerDownRight,
  StepForward,
  LoaderCircle,
  Mic,
  LockKeyhole,
  MicOff,
  Pencil,
  RefreshCw,
  Square,
  Trash2,
  X,
} from "lucide-react";
import type { Thread } from "@prism-rover/protocol";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";
import {submissionFor,submissionId,type Dispatch} from "@/store/submission.logic";
import {useSubmissionRecovery} from "@/store/useSubmissionRecovery";
import {sentExcerpts} from "@/store/referenceRelay";
import {targetOf, targetsReceiver, isDraftTarget} from "@/store/draftTarget.logic";
import {receiverOf} from "@/store/sideChat.logic";
import { useOutbox, editDesk,dispatchMessage } from "@/store/outbox";
import {SubmissionNotice} from "./SubmissionNotice";
import {DestinationNotice,DraftUnavailable,OtherWindowDrafts,useChatWindow} from "./ChatDraftWindow";
import {useOtherPrompts,releaseSubmission, changeStash, settleSubmission, stageSubmission, usePromptStash } from "@/store/promptStash";
import { useTerminalDrawer } from "@/store/terminalDrawer";
import { parseBtwCommand, useBtwQuickAsk } from "@/store/btwQuickAsk";
import { usageCommand } from "./usageCommand.logic";
import { usePromptPredictionPrefs } from "@/store/promptPredictionPrefs";
import {
  computeLocalPromptPrediction,
  predictionAnchor,
  shouldShowGhostPrediction,
} from "./promptPrediction.logic";
import {
  buildPromptHistory,
  navigatePromptHistory,
  type PromptHistoryState,
} from "@/store/promptHistory";
import {persistComposer, threadDrafts } from "@/store/threadDrafts";
import { relayIntent, canForwardFiles } from "./delegationRoute.logic";
import { ForwardedQueue } from "./ForwardedQueue";
import { QueueRecovery } from "./QueueRecovery";
import { Continuity } from "./Continuity";
import { PromptInput } from "./PromptInput";
import {
  emptyMessage,
  type Message,
  newRef,
  restoreMessage,
} from "./PromptExtras";
import { useKeys } from "../modals/Shortcuts";
import { Action } from "../ui/Controls";
import { ModelPicker, type FanOutTarget } from "../ui/ModelPicker";
import { useV2Store } from "@/store/useV2Store";
import { PolicyPicker } from "../ui/PolicyPicker";
import { QuotaMeter } from "../ui/QuotaMeter";
import { ContextMeter } from "../ui/ContextMeter";
import { PromptMode } from "../ui/PromptMode";
import { useSpeechDictation } from "@/hooks/useSpeechDictation";


export function Composer({ thread }: { thread: Thread }) {
  const host=useWorkbenchStore(s=>s.activeNodeId);
  const scope=JSON.stringify([host,thread.id]);
  const draft=useChatWindow(scope);
  if(draft.failed)return <DraftUnavailable/>;
  if(draft.ready===undefined)return null;
  return <ScopedComposer key={scope+draft.ready} thread={thread} changedDraft={draft.changed}/>;
}
function ScopedComposer({ thread,changedDraft }: { thread: Thread; changedDraft:()=>void }) {
  const t = useT(),
    locale = useWorkbenchStore((s) => s.locale),
    zh = locale === "zh",
    viewer = useWorkbenchStore((s) => s.access === "view");
  const lease = useWorkbenchStore(s => s.handoffs[thread.id]);
  const locked = !!lease && lease.state !== "idle";
  const viewOnly = viewer || locked;
  const keys = useKeys();
  const queue = useWorkbenchStore((s) => s.desk?.sessions[thread.id]);
  const delivery = useOutbox((s) => s.delivery);
  const refresh = useWorkbenchStore((s) => s.refreshAgentCommands);
  useEffect(() => {
    void refresh();
  }, [thread.id, thread.provider, refresh]);
  const cancelTurn = useWorkbenchStore((s) => s.cancelTurn);
  const agent = useWorkbenchStore((s) =>
    s.agents.find((a) => a.id === thread.provider),
  );
  const setThreadPolicy = useWorkbenchStore((s) => s.setThreadPolicy);
  const policyRestartBanner = useWorkbenchStore((s) => s.policyRestartBanner);
  const restartThreadRuntime = useWorkbenchStore((s) => s.restartThreadRuntime);
  const dismissPolicyRestart = useWorkbenchStore((s) => s.dismissPolicyRestart);
  const hasThreadPending = useWorkbenchStore(
    (s) =>
      s.permissions.some(
        (p) => p.status === "pending" && p.threadId === thread.id,
      ) ||
      s.questions.some(
        (q) => q.status === "pending" && q.threadId === thread.id,
      ),
  );
  const ownQuestion = useWorkbenchStore(s => s.questions.some(q => q.threadId === thread.id && q.status === "pending"));
  const showError = useWorkbenchStore((s) => s.showToast);

  const host = useWorkbenchStore((s) => s.activeNodeId);
  const key = JSON.stringify([host, thread.id]);
  const [preview] = useState<Message | undefined>(()=>viewOnly?undefined:threadDrafts.preview(key));
  const [message, setMessage] = useState<Message>(
    () => {
      if (preview) return preview;
      const draft=threadDrafts.get(key);
      if(!draft)return emptyMessage;
      const {text,doc,attachments,grillMe,submission}=draft;
      return {text,doc,attachments,grillMe,submission,
        draftTarget:draft.draftTarget ?? (text||attachments.length ? targetOf(thread) : undefined)};
    },
  );
  function edit(change: Message | ((previous: Message)=>Message)) {
    setMessage(previous=>{
      const next = typeof change === "function" ? change(previous) : change;
      if (next === previous || next.draftTarget || (!next.text && !next.attachments.length)) return next;
      return {...next,draftTarget:previous.draftTarget ?? targetOf(thread)};
    });
  }
  const borrowed=message===preview;
  const differentTarget = !!message.draftTarget && !targetsReceiver(message.draftTarget,thread);
  const priorTarget = isDraftTarget(message.draftTarget) ? message.draftTarget : undefined;
  const confirmTarget=()=>{
    const live=useWorkbenchStore.getState();
    const actual=live.threads.find(t=>t.id===thread.id);
    if(live.activeNodeId!==host || live.activeThreadId!==thread.id || live.access!=="control" ||
       !actual || !targetsReceiver(targetOf(thread),actual))return;
    edit(prev=>({...prev,draftTarget:targetOf(thread)}));
  };
  const [mode, setMode] = useState<"plan" | "execute">(
    () => threadDrafts.get(key)?.mode ?? "execute",
  );
  const [dispatching, setDispatching] = useState(false);
  // An existing row can be pushed before its creator's RPC returns. Its
  // revision-checked edit is independent, but still only one save at a time.
  const [savingQueue, setSavingQueue] = useState(false);
  const savingQueueRef = useRef(false);
  const sending = dispatching || savingQueue;
  // The keyed composer survives navigation and full reloads through its local
  // draft. Freeze the original item version before any external edit.
  const [editing,setEditing]=useState(() => threadDrafts.get(key)?.editing);
  const editingQueueId=editing?.id;
  const setEditingQueueId=(id:string|null)=>setEditing(id?{id,revision:queue?.queue.find(q=>q.id===id)?.revision}:undefined);
  const [dragQueueId, setDragQueueId] = useState<string | null>(null);
  const promptRoot = useRef<HTMLDivElement>(null);
  const [continuation,openContinuation]=useState<HTMLElement>();
  const [composing,setComposing]=useState(false);
  const [stashOpen, setStashOpen] = useState(false);
  // An armed picker with zero or one selection must never send to the foreground agent.
  const [fanOut, setFanOutTargets] = useState<FanOutTarget[] | undefined>(
    () => threadDrafts.get(key)?.fanOut,
  );
  const hasFanOut = fanOut !== undefined;
  const fanOutTargets = fanOut ?? [];
  const [staged, setStaged] = useState<string>();
  const editorLocked = viewOnly || savingQueue || (dispatching && !staged);
  const drafts = usePromptStash(key);
  const stashEntries = drafts.filter(entry => entry.id !== staged);
  const otherDrafts = useOtherPrompts(key);
  const stashCount = stashEntries.length + (viewOnly ? 0 : otherDrafts.length);
  const direct = staged ? drafts.find(entry=>entry.id===staged)?.submission : message.submission;
  const inputGeneration = useRef(0);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, [key]);
  const request = useWorkbenchStore((s) => s.editRequest);
  const [previous, savePrevious] = useState<{
    message: Message;
    mode: "plan" | "execute";
  } | undefined>(() => threadDrafts.get(key)?.previous);
  const [revision, refreshEditor] = useState(0);
  const threadEventList = useWorkbenchStore((s) => s.threadEvents[thread.id]);
  const promptHistoryEntries = useMemo(
    () =>
      buildPromptHistory(
        (threadEventList ?? [])
          .filter((e) => e.kind === "user_message")
          .map((e) => e.payload.text),
      ),
    [threadEventList],
  );
  const historyRef = useRef<PromptHistoryState>({ cursor: null, draft: "" });
  useEffect(() => {
    historyRef.current = { cursor: null, draft: "" };
  }, [thread.id]);

  // Listen for floating assistant selection "Quote" action.
  useEffect(() => {
    const onQuote = (ev: Event) => {
      const detail = (ev as CustomEvent<{ threadId?: string; text?: string }>).detail;
      if (!detail || detail.threadId !== thread.id || !detail.text?.trim() || viewOnly) {
        return;
      }
      const quoted = detail.text
        .trim()
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
      edit((prev) => {
        const prefix = prev.text.trim() ? `${prev.text.trimEnd()}\n\n` : "";
        return restoreMessage({
          text: `${prefix}${quoted}\n\n`,
          attachments: prev.attachments,
          grillMe: prev.grillMe,
        });
      });
      historyRef.current = { cursor: null, draft: "" };
      refreshEditor((n) => n + 1);
    };
    window.addEventListener("rover-quote-composer", onQuote);
    return () => window.removeEventListener("rover-quote-composer", onQuote);
  }, [thread.id, viewOnly]);

  const handleHistoryNav = (direction: "up" | "down"): boolean => {
    // Only enter history when empty, or keep navigating while already browsing history.
    if (historyRef.current.cursor === null && direction === "up" && text.trim()) {
      return false;
    }
    const step = navigatePromptHistory({
      entries: promptHistoryEntries,
      state: historyRef.current,
      currentText: text,
      direction,
    });
    if (!step) return false;
    historyRef.current = { cursor: step.cursor, draft: step.draft };
    edit(
      restoreMessage({
        text: step.text,
        attachments: [],
        grillMe: false,
      }),
    );
    refreshEditor((n) => n + 1);
    return true;
  };
  const dictation = useSpeechDictation((cleaned) => {
    if (!cleaned || viewOnly) return;
    edit((prev) => {
      const sep = prev.text && !prev.text.endsWith(" ") && !prev.text.endsWith("\n") ? " " : "";
      return restoreMessage({
        text: `${prev.text}${sep}${cleaned}`,
        attachments: prev.attachments,
        grillMe: prev.grillMe,
      });
    });
    refreshEditor((n) => n + 1);
  },JSON.stringify([key,editingQueueId,revision,viewOnly,sending]));
  const pendingTerminalAtt = useTerminalDrawer(
    (s) => s.pendingComposerAttachment,
  );
  const consumeTerminalAtt = useTerminalDrawer(
    (s) => s.consumeComposerAttachment,
  );
  useEffect(() => {
    if (!pendingTerminalAtt || viewOnly || pendingTerminalAtt.scopeKey!==key) return;
    const refId = newRef();
    const att = { ...pendingTerminalAtt.attachment, refId };
    edit((prev) => {
      const nextText = prev.text
        ? `${prev.text}${prev.text.endsWith(" ") || prev.text.endsWith("\n") ? "" : " "}[[ref:${refId}]] `
        : `[[ref:${refId}]] `;
      return restoreMessage({
        text: nextText,
        attachments: [...prev.attachments, att],
        grillMe: prev.grillMe,
      });
    });
    refreshEditor((n) => n + 1);
    consumeTerminalAtt(pendingTerminalAtt.id);
  }, [pendingTerminalAtt, consumeTerminalAtt, viewOnly,key]);
  const [proposal, propose] = useState<{request:NonNullable<typeof request>; draft:Message}>();
  const editBusy = viewOnly || sending || !!previous || !!editingQueueId || hasFanOut ||
    differentTarget || !!direct || composing || borrowed;
  const beginEdit = (selected:NonNullable<typeof request>, append:boolean) => {
    const state = useWorkbenchStore.getState();
    if (editBusy || selected.threadId !== thread.id || state.activeNodeId !== host ||
        state.activeThreadId !== thread.id || state.access !== "control") return;
    const payload = selected.event.payload;
    const original = {
      text:payload.text,
      attachments:payload.attachments ?? [],
      grillMe:payload.grillMe || isInterviewCommand(payload.text, keys),
    };
    const next = append ? appendPrompt(message, original, newRef) : original;
    if (!next) {
      showError(zh ? "引用冲突，已保留当前草稿。请单独编辑。" : "Conflicting references. Your draft was kept. Edit separately.", "error");
      return;
    }
    inputGeneration.current++;
    savePrevious({ message, mode });
    edit(restoreMessage(next, commandsFor(state, thread.id)));
    if (!append) setMode(payload.mode === "plan" ? "plan" : "execute");
    historyRef.current = { cursor:null, draft:"" };
    refreshEditor(n => n + 1);
    propose(undefined);
  };
  useEffect(() => {
    if (!request || request.threadId !== thread.id || useWorkbenchStore.getState().editRequest !== request) return;
    useWorkbenchStore.setState({ editRequest: undefined });
    if (editBusy) {
      showError(zh ? "请先完成当前操作。草稿已保留。" : "Finish the current action first. Your draft was kept.", "info");
    } else if (message.text || message.attachments.length) {
      propose({ request, draft:message });
    } else {
      beginEdit(request,false);
    }
  }, [request, thread.id]);
  useEffect(() => {
    if (proposal && (editBusy || proposal.draft !== message)) propose(undefined);
  }, [proposal, message, editBusy]);
  const restoreDraft = () => {
    setEditingQueueId(null);
    if (!previous) {
      edit(emptyMessage);
      setMode("execute");
      refreshEditor((n) => n + 1);
      return;
    }
    edit(previous.message);
    setMode(previous.mode);
    savePrevious(undefined);
    refreshEditor((n) => n + 1);
  };
  const updateStash=(operation:Parameters<typeof changeStash>[2])=>{
    if(viewOnly||sending||previous||editingQueueId)return;
    const active=changeStash(key,{...message,mode},operation);
    if(!active){
        showError(zh?"未更改草稿。请检查暂存数量和本地空间。":"Draft kept. Check available space and stash capacity.","error");
        return;
    }
    if(operation.kind==="remove")return;
    const {mode:nextMode,...next}=active;
    edit(next);
    setMode(nextMode);
    setStashOpen(false);
    refreshEditor(n=>n+1);
    if(operation.kind==="adopt")openContinuation(undefined);
    if(operation.kind==="add")showError(zh?"草稿已暂存":"Draft stashed","success");
  };
  const handleStashCurrent=()=>{
    if(message.text.trim()||message.attachments.length)updateStash({kind:"add"});
  };
  const startEditQueueItem = (q: NonNullable<typeof queue>["queue"][number]) => {
    if (q.sending || editorLocked) return;
    if (previous || editingQueueId || hasFanOut || differentTarget || composing || borrowed) {
      showError(zh ? "请先完成当前编辑" : "Finish the current edit first", "info");
      return;
    }
    // A broadcast can make the queued row editable before the matching
    // dispatch receipt. Treat the edit as a new generation of user input.
    inputGeneration.current++;
    savePrevious((prev) => prev ?? { message, mode });
    setEditingQueueId(q.id);
    const p = q.prompt;
    edit(
      restoreMessage({
        text: p?.text ?? q.text,
        attachments: p?.attachments ?? [],
        grillMe: p?.grillMe,
      }, commandsFor(useWorkbenchStore.getState(),thread.id)),
    );
    setMode(p?.mode ?? "execute");
    refreshEditor((n) => n + 1);
  };
  const inFlight = useRef(false);
  const withdrawnId=useRef<string|undefined>(undefined);
  function withdrawn(id:string) {
    withdrawnId.current=id;
    releaseSubmission(key,id);
    if(!mounted.current || useWorkbenchStore.getState().activeNodeId!==host)return;
    edit(current=>current.submission?.id===id?{...current,submission:undefined}:current);
    showError(zh?"主机已确认撤回，原稿已保留":"Withdrawal confirmed. Draft kept.","success");
  }
  useSubmissionRecovery(thread.worktreeId,thread.id,sending,
    [message.submission,...stashEntries.map(entry=>entry.submission)],(id)=>{
      if (inFlight.current || savingQueueRef.current) return;
      if(message.submission?.id===id) {
        sentExcerpts(message.attachments);
        if(previous) restoreDraft();
        else {
          edit(current=>current.submission?.id===id?emptyMessage:current);
          setMode("execute");
        }
      }
      for(const item of stashEntries){
        if (item.submission?.id!==id)continue;
        sentExcerpts(item.attachments);
        settleSubmission(key,item.id,true,false);
      }
      showError(zh?"主机已收到消息":"Message delivered","success");
    },withdrawn);
  const { text, attachments } = message;
  const roster = useWorkbenchStore(s=>s.threads);
  const relay = useMemo(()=>relayIntent(message.doc,text,thread.id,roster),[message,text,thread.id,roster]);
  const relayProblem = relay && (!relay.valid ?
    (zh?"接收者已变化，请移除标签后重新选择":"Recipient changed. Remove the tag and select the agent again.") :
    !canForwardFiles(relay.route.provider, relay.text, attachments)
      ? (zh?"只能转达文本文件、接收方工作区相对路径及受支持的图片。其他引用已留在草稿里。":"Forward text files, relative paths in the recipient's workspace or supported images. Other references stay in this draft.") :
    message.grillMe || editingQueueId || hasFanOut || mode==="plan" || /^[!/]/.test(relay.text)
      ? (zh?"请单独转达消息，指令、规划和队列编辑需另行处理。":"Forward messages separately from commands, plans and queue edits.")
      : undefined);
  useEffect(() => {
    if(!borrowed)persistComposer(key,{...message,mode,previous,editing,fanOut});
  }, [key, message, mode, text, attachments, previous,editing,fanOut]);
  const isWorking = thread.status === "working" || thread.status === "blocked";
  const pending = isWorking || hasThreadPending || !!queue?.queue.length;
  const predEnabled = usePromptPredictionPrefs((s) => s.enabled);
  const predModelEnhanced = usePromptPredictionPrefs((s) => s.modelEnhanced);
  const utilityModel = useV2Store((s) => s.policyRules?.utilityModel);
  const effectivePredEnabled =
    predEnabled &&
    (utilityModel ? utilityModel.promptPredictionEnabled !== false : true);
  const utilityPredMode =
    utilityModel?.predictionOverride?.mode ?? utilityModel?.mode;
  const utilityModelPowered =
    Boolean(utilityModel) &&
    utilityModel!.promptPredictionEnabled &&
    utilityPredMode !== undefined &&
    utilityPredMode !== "local";
  const effectiveModelEnhanced = predModelEnhanced || utilityModelPowered;
  const [suggested, setModelPrediction] = useState<{anchor:string;text:string}>();
  const localPrediction = useMemo(
    () =>
      computeLocalPromptPrediction({
        thread,
        events: threadEventList ?? [],
        locale: zh ? "zh" : "en",
      }),
    [thread, threadEventList, zh],
  );
  // Key model prediction strictly on the last real user/assistant dialogue event
  // so status_changed title updates never re-trigger predictPrompt in a feedback loop.
  const lastDialogueEventId = useMemo(
    () => predictionAnchor(threadEventList ?? []),
    [threadEventList],
  );
  const modelPrediction = suggested?.anchor === lastDialogueEventId && effectiveModelEnhanced
    ? suggested.text : "";
  useEffect(() => {
    setModelPrediction(undefined);
    if (
      !effectivePredEnabled ||
      !effectiveModelEnhanced ||
      viewOnly || hasThreadPending || isWorking ||
      !lastDialogueEventId
    ) {
      return;
    }
    let alive = true;
    const timer = window.setTimeout(() => {
      void useWorkbenchStore
        .getState()
        .transport.call("thread.predictPrompt", {
          threadId: thread.id,
          useModel: true,
          refineTitle: false,
        })
        .then((res) => {
          if (alive && res?.suggestion?.trim()) {
            setModelPrediction({anchor:lastDialogueEventId,text:res.suggestion.trim()});
          }
        })
        .catch(() => {
          /* fall back silently to zero-token local prediction */
        });
    }, 450);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [
    effectivePredEnabled,
    effectiveModelEnhanced,
    isWorking,
    thread.id,
    lastDialogueEventId,
    viewOnly,
    hasThreadPending,
  ]);
  const activePrediction = shouldShowGhostPrediction({
    draftText: text,
    hasAttachments: attachments.length > 0,
    hasSearchMenu: false,
    isWorking,
    enabled: effectivePredEnabled && !viewOnly && !hasThreadPending,
    prediction: modelPrediction || localPrediction,
  })
    ? modelPrediction || localPrediction
    : "";
  const chartNeedsRole = needsChartRole(attachments,roleFor(thread.roleId)?.id);
  const canSaveDuringDispatch = !!(staged && editing?.revision && !relay && !hasFanOut);
  const submitBusy = savingQueue || (dispatching && !canSaveDuringDispatch);
  const canSend =
    !viewOnly && !chartNeedsRole && !differentTarget && !borrowed &&
    !submitBusy &&
    !(hasFanOut && (pending || fanOutTargets.length < 2)) &&
    !!text.trim() &&
    (!relay || (relay.valid && !!relay.text && !relayProblem)) &&
    !attachments.some((a) => a.type === "external" && !a.snippet);
  const worktreeObj = useWorkbenchStore((s) =>
    s.worktrees.find((w) => w.id === thread.worktreeId),
  );
  const isFanOutReady = fanOutTargets.length >= 2 && !!worktreeObj && worktreeObj.kind !== "folder";
  const maySteer = thread.status==="working" && !hasThreadPending &&
    !attachments.length && !message.grillMe && !isInterviewCommand(text.trim(), keys) &&
    mode==="execute" && !queue?.queue.length && !editingQueueId && !/^[!/]/.test(text.trim());
  const steer = delivery==="steer" && maySteer;
  const pendingLabel = steer ? (zh ? "引导" : "Steer") : (zh ? "排队" : "Queue");
  const submitLabel = submitBusy
    ? (zh ? "正在发送" : "Sending")
    : editingQueueId
      ? (zh ? "保存排队消息" : "Save queued message")
      : pending ? pendingLabel : t("composer.send");
  const openUsage = (selected?: string) => {
    const action = usageCommand(message, keys.workbench, selected);
    if (!action) return false;
    if (action === "consume" && !editingQueueId && !previous && !borrowed && mode === "execute") {
      edit(emptyMessage);
      refreshEditor((n) => n + 1);
    }
    useWorkbenchStore.getState().openSettings("usage");
    return true;
  };
  const submit = async (interrupt = false, intent?: "send.alternate"|"send.next"|"send.new") => {
    const willSteer = intent==="send.alternate" ? maySteer && !steer : steer;
    if (!canSend || savingQueueRef.current || (inFlight.current && !canSaveDuringDispatch)) return;
    const s = useWorkbenchStore.getState();
    if (s.activeNodeId !== host || s.activeThreadId !== thread.id) return;
    const current=s.threads.find(t=>t.id===thread.id);
    if(!current || (message.draftTarget&&!targetsReceiver(message.draftTarget,current)))return;
    if (relay && (!relay.valid || interrupt || relayProblem)) return;
    if ((pending || editingQueueId || interrupt) && attachments.some(a=>a.type==="device_excerpt")) {
      showError(zh?"跨主机快照需要在两台主机在线时直接发送。请等本轮结束，草稿已保留。":"Cross-host snapshots need a direct send. Wait for this turn to finish. Your draft is kept.","info");
      return;
    }
    const btw = !relay && parseBtwCommand(text, keys.workbench);
    if (hasFanOut && (!isFanOutReady || interrupt || relay || btw ||
        usageCommand(message,keys.workbench) || /^\/plan(?:\s|$)/i.test(text.trim()) ||
        attachments.length || message.grillMe || isInterviewCommand(text,keys) ||
        mode==="plan" || previous || editingQueueId || message.submission)) {
      showError(zh?"请单独发送普通文本进行并行执行，或退出并行模式。已保留草稿和引用。":"Parallel runs need a plain text task. Exit parallel mode to send this message. Draft and references kept.", "info");
      return;
    }
    if (btw) {
      if (attachments.length || editingQueueId ||
          mode==="plan" || message.grillMe || interrupt || previous) {
        showError(zh?"请在普通草稿中用纯文本发起侧聊，引用和排队编辑已保留。":"Use a plain text draft for a side chat. References and queue edits are preserved.","info");
        return;
      }
      if (!btw.question) {
        useBtwQuickAsk.getState().openDraft(thread.id);
        edit(emptyMessage);
        refreshEditor(n=>n+1);
        return;
      }
    }
    if (!relay && openUsage()) return;
    const planMatch = relay ? null : text.trim().match(/^\/plan(?:\s+([\s\S]*))?$/i);
    if (planMatch && !(planMatch[1] ?? "").trim()) {
      setMode("plan");
      edit(emptyMessage);
      refreshEditor((n) => n + 1);
      return;
    }
    const effectiveText = planMatch ? (planMatch[1] ?? "").trim() : text.trim();
    const effectiveMode: "plan" | "execute" = planMatch ? "plan" : mode;
    const grillMe = message.grillMe || isInterviewCommand(effectiveText, keys);
    if (isFanOutReady && worktreeObj) {
      const generation = inputGeneration.current;
      inFlight.current = true;
      setDispatching(true);
      try {
        const started = await useV2Store.getState().startRacing({
          repoId: worktreeObj.repoId,
          sourceWorktreeId: worktreeObj.id,
          prompt: text.trim(),
          requestReview: thread.policy === "request_review" || roleFor(thread.roleId)?.readOnly,
          candidates: fanOutTargets.map((t) => ({
            provider: t.provider,
            model: t.model,
            profileId: t.profileId,
            instanceId: t.instanceId,
            reasoningEffort: t.reasoningEffort,
          })),
        });
        const live = useWorkbenchStore.getState();
        if (started && mounted.current && inputGeneration.current === generation &&
            live.transport === s.transport && live.activeNodeId === host && live.activeThreadId === thread.id) {
          if (started.status !== "partial") {
            edit(emptyMessage);
            setFanOutTargets(undefined);
            refreshEditor(n => n + 1);
          }
          s.openToolTab("racing");
        }
      } catch (err) {
        showError(err instanceof Error ? err.message : String(err), "error");
      } finally {
        inFlight.current = false;
        setDispatching(false);
      }
      return;
    }
    if (editing) {
      savingQueueRef.current = true;
      setSavingQueue(true);
    } else {
      inFlight.current = true;
      setDispatching(true);
    }
    const beforeError = s.toast?.id;
    const releaseDraft=threadDrafts.retain(key);
    const generation = inputGeneration.current;
    // Never turn a retry of an unconfirmed direct send into a new queue item,
    // even if the original turn has already started on the host.
    const retry=!!submissionId(message.submission);
    const route:Dispatch|undefined=relay?.valid
      ? {action:"queue",threadId:relay.route.child}
      : editing ? {action:"update_queue",threadId:thread.id,item:editing}
      : pending ? {action:interrupt && !hasThreadPending ? "interrupt" : willSteer ? "steer" : "queue",
          expectedTurn:interrupt||willSteer?thread.turnCount:undefined,threadId:thread.id}
      : undefined;
    const receiver=relay?.valid ? roster.find(t=>t.id===relay.route.child) : thread;
    const submission=btw ? undefined : retry && message.submission ? message.submission
      : submissionFor(JSON.stringify(receiverOf(receiver??thread)),route,s.receiptScope);
    const submitted={...message,submission};
    const ticket = !relay && !previous && !editingQueueId && !composing
      ? stageSubmission(key, {...submitted, mode}) : undefined;
    if(!ticket && submission){
      persistComposer(key,{...submitted,mode,previous,editing});
      edit(submitted);
    }
    let accepted = false;
    if (ticket) {
      setStaged(ticket);
      edit(emptyMessage);
      setMode("execute");
      historyRef.current = { cursor: null, draft: "" };
    }
    const prompt = {
      threadId: thread.id,
      text: effectiveText,
      mode: grillMe ? ("plan" as const) : effectiveMode,
      attachments,
      grillMe,
    };
    try {
      const ok = btw ? await useBtwQuickAsk.getState().ask(thread.id,btw.question,"")
        : submission?.dispatch
          ? await dispatchMessage(relay?.valid
            ? {action:"queue",threadId:relay.route.child,relay:relay.route,prompt:{threadId:relay.route.child,text:relay.text,mode:"execute",attachments}}
            : {action:submission.dispatch.action,threadId:thread.id,prompt,text:editingQueueId?prompt.text:undefined},
            submission,retry)
          : await s.sendPrompt(prompt.text, prompt.mode, attachments, grillMe, submission, retry);
      accepted = ok;
      if (ok) {
        if (relay?.valid && useWorkbenchStore.getState().transport === s.transport)
          s.showToast((zh?"已转给 ":"Forwarded to ") + relay.name, "success");
        if (!btw && !relay && !editingQueueId && !pending) {
          window.dispatchEvent(
            new CustomEvent("rover-composer-sent", {
              detail: { threadId: thread.id },
            }),
          );
        }
        if (editingQueueId) {
          s.showToast(zh ? "已原地更新排队消息" : "Updated queued message", "success");
          setEditingQueueId(null);
        }
        if (!ticket) {
          if (previous) restoreDraft();
          else edit((m) => (m === message || m === submitted ? emptyMessage : m));
          historyRef.current = { cursor: null, draft: "" };
          if (!previous) setMode("execute");
        }
      }
    } finally {
      if (ticket) {
        const state = useWorkbenchStore.getState();
        const here = mounted.current && state.activeThreadId === thread.id && state.activeNodeId === host;
        const recovered = settleSubmission(key, ticket, accepted, here && inputGeneration.current === generation);
        setStaged(undefined);
        if (here && recovered) {
          const { mode:priorMode, ...prior } = recovered;
          edit(prior);
          setMode(priorMode);
          refreshEditor(n => n+1);
        } else if (here && !accepted && withdrawnId.current!==submission?.id) {
          const note = zh ? "上一条未确认的消息已保留在暂存草稿中" : "The unconfirmed message is in your prompt stash";
          const reason = state.toast;
          if (reason?.kind === "error" && reason.id !== beforeError) showError(reason.text + " · " + note, "error");
          else showError(note, "info");
        }
      }
      releaseDraft();
      if (editing) {
        savingQueueRef.current = false;
        setSavingQueue(false);
      } else {
        inFlight.current = false;
        setDispatching(false);
      }
    }
    // Do not move focus if a second draft was started while waiting for the receipt.
    const after = useWorkbenchStore.getState();
    if (accepted && !btw && !editingQueueId && !relay && inputGeneration.current===generation &&
        after.transport===s.transport && after.activeThreadId===thread.id && after.workspaceView==="chat") {
      if (intent==="send.new") startChat();
      if (intent==="send.next" && !pending) cycleChat(1);
    }
  };

  const first = queue?.queue[0];
  const canSteerHead = first && first.revision && queue?.version !== undefined && !queue.paused &&
    !first.sending && first.state==="queued" && !first.prompt?.attachments?.length &&
    !first.prompt?.grillMe && first.prompt?.mode!=="plan" && !first.prompt?.context &&
    !/^[!/]/.test(first.text) && !hasThreadPending && !editingQueueId && !previous && !viewOnly && !sending &&
    thread.status==="working" && thread.provider==="codex";
  const steerHead = () => {
    if (!first || !canSteerHead || inFlight.current) return;
    inFlight.current = true;
    void editDesk({action:"queue.steer", threadId:thread.id,id:first.id,
      expectedRevision:first.revision,expectedVersion:queue.version,expectedTurn:thread.turnCount})
      .finally(()=>{inFlight.current=false;});
  };
  useKeyActions(({action})=>{
    const s=useWorkbenchStore.getState();
    if(viewOnly || (sending && !(staged && action==="queue.edit")) || composing || s.activeNodeId!==host || s.activeThreadId!==thread.id || s.workspaceView!=="chat")return false;
    switch(action){
      case "continuity.open": {
        const anchor = promptRoot.current?.querySelector<HTMLElement>(".compose-add");
        if (!anchor?.getClientRects().length || s.settingsOpen) return false;
        openContinuation(anchor);
        return true;
      }
      case "stash":
        if((!message.text.trim()&&!message.attachments.length) || previous || editingQueueId)return false;
        handleStashCurrent();return true;
      case "queue.edit":
        if(!first || first.sending || editingQueueId || previous)return false;
        startEditQueueItem(first);return true;
      case "queue.steer":
        if(!canSteerHead)return false;
        steerHead();return true;
      case "send.alternate":case "send.new":case "send.next":
        if(!canSend || editingQueueId || relay)return false;
        void submit(false,action);return true;
      case "dictate":
        if(dictation.backend==="none"||dictation.transcribing||previous||editingQueueId)return false;
        void dictation.toggle();return true;
      case "stop":
        if(ownQuestion || !isWorking || text.trim() || attachments.length || previous || editingQueueId ||
          !window.getSelection()?.isCollapsed)return false;
        void cancelTurn().catch(e=>showError(String(e),"error"));return true;
      default:return false;
    }
  });
  const showRestartBanner = policyRestartBanner?.threadId === thread.id;

  // Keep draft state mounted while an approval or question occupies the dock.
  return (
    <div className="compose-wrap relative px-3.5 pb-3 pt-1 sm:px-6"
      onCompositionStart={()=>setComposing(true)}
      onCompositionEnd={()=>setComposing(false)}
      data-compact={!composing && !text && !attachments.length && !editingQueueId || undefined}>
      <div className="mx-auto max-w-[760px]">
        {borrowed && !differentTarget && !viewOnly && <div role="status" className="mb-1 flex flex-wrap items-center gap-2 px-2 text-[12px] text-[var(--text-secondary)]">
          <span className="flex-1">{zh?"另一窗口的草稿，编辑后将单独保存。":"Draft from another window. Edits save as a separate copy."}</span>
          <Action size="small" type="button" onClick={()=>edit(m=>({...m}))}>{zh?"保留副本":"Keep a copy"}</Action>
        </div>}
        {differentTarget && !viewOnly && <DestinationNotice previous={priorTarget}
          current={thread} disabled={sending} onConfirm={confirmTarget}/>}
        {direct?.receiptScope && !direct.dispatch && submissionId(direct) &&
          <SubmissionNotice key={direct.id} thread={thread} submission={direct} sending={sending} withdrawn={withdrawn}/>}
        {/* Codex Restart & Resume Notice (only shown when switching CLI flags requires restart) */}
        {showRestartBanner && (
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--accent-amber)]/35 bg-[var(--accent-amber)]/10 px-3 py-2 text-[12px]">
            <span className="text-[var(--text-primary)]">
              {policyRestartBanner.reason}
            </span>
            <div className="flex items-center gap-1.5">
              <Action
                type="button"
                onClick={() => void restartThreadRuntime(thread.id)}
                className="prism-focus inline-flex items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--btn-primary-fg)]"
              >
                <RefreshCw className="h-3 w-3" />
                <span>{t("thread.policy.restartNow")}</span>
              </Action>
              <Action
                type="button"
                onClick={dismissPolicyRestart}
                className="rounded-lg px-2 py-1 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              >
                {t("thread.policy.dismissRestart")}
              </Action>
            </div>
          </div>
        )}

        {locked && (
          <div role="status" data-testid="handoff-lock"
            className="flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs text-[var(--text-secondary)]">
            <LockKeyhole size={14} className="shrink-0" />
            <span className="min-w-0 grow">
              {lease.state === "draining_turn"
                ? (zh ? "正在等待本轮结束，以便迁移。" : "Waiting for this turn to finish before transfer.")
                : lease.state === "transferred"
                  ? (zh ? "会话已迁移，本机副本只读。" : "Session transferred. This copy is read-only.")
                  : (zh ? "迁移中，本机会话暂时只读。" : "Read-only while a transfer is pending.")}
            </span>
            {!viewer && <Action type="button" className="shrink-0 font-medium text-[var(--accent-sky)]"
              onClick={() => useWorkbenchStore.getState().setModal("handoffOpen", true)}>
              {zh ? "管理迁移" : "Manage transfer"}
            </Action>}
          </div>
        )}
        <ForwardedQueue origin={thread.id}/>
        {relayProblem && <div className="relay-notice" role="status">{relayProblem}</div>}
        {queue && queue.queue.length > 0 && (
        <div className="prompt-queue" role="region" aria-label={zh?"待发队列":"Message queue"}>
          <QueueRecovery key={JSON.stringify([key,queue.queue[0].id,queue.queue[0].revision,viewOnly])}
            current={queue.queue[0]} thread={thread} readOnly={viewOnly} zh={zh} editing={!!editingQueueId} />
            {queue.queue.length >= 2 && (
              <div className="flex items-center justify-between px-1 text-[10.5px] text-[var(--text-muted)]">
                <span>
                  {zh
                    ? `待发队列 (${queue.queue.length})`
                    : `Queued (${queue.queue.length})`}
                </span>
                {!viewOnly && (
                  <Action
                    type="button"
                    onClick={() =>
                      void editDesk({
                        action: "clear_queue",
                        threadId: thread.id,
                      })
                    }
                    className="rounded px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-rose)]"
                  >
                    {zh ? "清空队列" : "Clear queue"}
                  </Action>
                )}
              </div>
            )}
            {queue.queue.map((q, idx) => {
              const firstPendingIdx = queue.queue.findIndex((item) => !item.sending);
              const canMoveUp = !q.sending && firstPendingIdx !== -1 && idx > firstPendingIdx;
              const canMoveDown = !q.sending && idx < queue.queue.length - 1;
              const reorderIds = (fromIdx: number, toIdx: number) => {
                const pendingIds = queue.queue
                  .filter((item) => !item.sending)
                  .map((item) => item.id);
                const fromId = queue.queue[fromIdx]?.id;
                const toId = queue.queue[toIdx]?.id;
                if (!fromId || !toId || fromId === toId) return;
                const fi = pendingIds.indexOf(fromId);
                const ti = pendingIds.indexOf(toId);
                if (fi === -1 || ti === -1) return;
                const [moved] = pendingIds.splice(fi, 1);
                pendingIds.splice(ti, 0, moved);
                void editDesk({
                  action: "reorder_queue",
                  threadId: thread.id,
                  ids: pendingIds,
                });
              };
              return (
                <div
                  className={`queue-row ${editingQueueId === q.id ? "ring-1 ring-[var(--accent-sky)]/60" : ""} ${dragQueueId === q.id ? "opacity-50" : ""}`}
                  key={q.id}
                  draggable={!q.sending && !viewOnly && queue.queue.length >= 2}
                  onDragStart={(e) => {
                    if (q.sending || viewOnly) return;
                    setDragQueueId(q.id);
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/x-prover-queue", q.id);
                  }}
                  onDragOver={(e) => {
                    if (!dragQueueId || dragQueueId === q.id || q.sending) return;
                    e.preventDefault();
                  }}
                  onDrop={(e) => {
                    if (!dragQueueId || dragQueueId === q.id || q.sending) return;
                    e.preventDefault();
                    const fromIdx = queue.queue.findIndex((item) => item.id === dragQueueId);
                    if (fromIdx !== -1) reorderIds(fromIdx, idx);
                    setDragQueueId(null);
                  }}
                  onDragEnd={() => setDragQueueId(null)}
                >
                  <CornerDownRight size={14} className="shrink-0" />
                  {q.sending && <small role="status">{zh?"发送中":"Sending"}</small>}
                  <span className="min-w-0 flex-1 truncate">
                    {q.text.replace(/\[\[ref:[a-z0-9]+\]\]/g, "@")}
                    {!!q.prompt?.attachments?.length && (
                      <small className="ml-1.5 text-[10px] text-[var(--text-muted)]">
                        · {q.prompt.attachments.length} {zh ? "附件" : "att"}
                      </small>
                    )}
                  </span>
                  <div className="flex shrink-0 items-center gap-0.5">
                    {idx===0 && !!canSteerHead && (
                      <Action title={zh?"用队首引导":"Steer with first queued message"}
                        aria-label={zh?"用队首引导":"Steer with first queued message"} onClick={steerHead}>
                        <CornerDownRight size={13}/>
                      </Action>
                    )}
                    {canMoveUp && (
                      <Action
                        disabled={viewOnly}
                        title={zh ? "上移" : "Move up"}
                        aria-label={zh ? "上移" : "Move up"}
                        onClick={() => reorderIds(idx, idx - 1)}
                      >
                        <ArrowUp size={12.5} />
                      </Action>
                    )}
                    {canMoveDown && (
                      <Action
                        disabled={viewOnly}
                        title={zh ? "下移" : "Move down"}
                        aria-label={zh ? "下移" : "Move down"}
                        onClick={() => reorderIds(idx, idx + 1)}
                      >
                        <ArrowDown size={12.5} />
                      </Action>
                    )}
                    {idx > 0 && !q.sending && (
                      <Action
                        disabled={viewOnly}
                        title={zh ? "移到队首" : "Move to front"}
                        onClick={() =>
                          void editDesk({
                            action: "move_queue_top",
                            threadId: thread.id,
                            id: q.id,
                          })
                        }
                      >
                        <ArrowUpToLine size={13} />
                      </Action>
                    )}
                    <Action
                      disabled={q.sending || editorLocked}
                      title={zh ? "原地编辑" : "Edit in place"}
                      onClick={() => startEditQueueItem(q)}
                    >
                      <Pencil size={13} />
                    </Action>
                    <Action
                      disabled={q.sending || viewOnly || sending}
                      title={zh ? "撤回" : "Withdraw"}
                      onClick={() => {
                        // P1-48: Await authoritative host withdraw outcome before clearing local edit state.
                        void (async () => {
                          const withdrawn = await editDesk({
                            action: "withdraw",
                            threadId: thread.id,
                            id: q.id,
                          });
                          if (withdrawn && editingQueueId === q.id) {
                            restoreDraft();
                          }
                        })();
                      }}
                    >
                      <X size={14} />
                    </Action>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {queue?.paused && !["blocked","uncertain"].includes(queue.queue[0]?.state ?? "") && (
          <Action
            disabled={viewOnly}
            onClick={() =>
              void editDesk({ action: "resume", threadId: thread.id })
            }
          >
            {zh ? "使用当前助手继续队列" : "Resume queue with current agent"}
          </Action>
        )}
        {proposal && proposal.draft === message && !editBusy && (
          <div className="prompt-edit-choice" role="group" aria-label={zh ? "重新编辑" : "Edit prompt"}>
            <span>{zh ? "已有草稿，如何加入这条消息？" : "You have a draft. How should this message be added?"}</span>
            <Action onClick={() => propose(undefined)}>{zh ? "取消" : "Cancel"}</Action>
            <Action onClick={() => beginEdit(proposal.request,true)}>{zh ? "追加到草稿" : "Append to draft"}</Action>
            <Action className="wb-primary" onClick={() => beginEdit(proposal.request,false)}>{zh ? "保留草稿，单独编辑" : "Keep draft and edit separately"}</Action>
          </div>
        )}
        {(previous || editingQueueId) && (
          <div className="edit-notice">
            <span>
              {editingQueueId
                ? zh
                  ? "正在原地编辑排队消息 · 保存后保持原队列顺序"
                  : "Editing queued message in place · preserves queue order"
                : zh
                  ? "重新编辑 · 将作为新消息发送"
                  : "Editing · sends a new message"}
            </span>
            <Action type="button" onClick={restoreDraft} disabled={submitBusy}>
              {zh ? "取消编辑" : "Cancel edit"}
            </Action>
          </div>
        )}
        {stashOpen && stashCount > 0 && (
          <div className="draft-shelf mb-2 max-h-48 space-y-1 overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2 text-[11.5px] shadow-sm">
            <div className="flex items-center justify-between px-1 pb-1 text-[10.5px] font-medium text-[var(--text-muted)]">
              <span>
                {zh
                  ? `本会话的暂存草稿 (${stashCount})`
                  : `Prompt Stash (${stashCount})`}
              </span>
              <Action
                type="button"
                onClick={() => setStashOpen(false)}
                aria-label={zh?"关闭暂存草稿":"Close prompt stash"}
                className="rounded p-0.5 hover:bg-[var(--bg-hover)]"
              >
                <X size={12} />
              </Action>
            </div>
            {!viewOnly && <OtherWindowDrafts scope={key} items={otherDrafts}
                disabled={sending||composing||!!previous||!!editingQueueId}
                allowed={()=>mounted.current&&!inFlight.current} changed={changedDraft}/>}
            {stashEntries.map((item) => (
              <div
                key={item.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5"
              >
                <Action
                  type="button"
                  disabled={viewOnly||sending||!!previous||!!editingQueueId}
                  onClick={() => updateStash({kind:"restore",id:item.id})}
                  className="min-w-0 flex-1 text-left"
                >
                  <div className="truncate text-[var(--text-primary)]">
                    {item.preview}
                  </div>
                  <div className="font-mono-num text-[10px] text-[var(--text-muted)]">
                    {item.mode === "plan" ? "Plan · " : ""}
                    {item.attachments.length > 0
                      ? `${item.attachments.length} ${zh ? "个上下文芯片 · " : "chips · "}`
                      : ""}
                    {new Date(item.createdAt).toLocaleTimeString([], {
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </div>
                </Action>
                <Action
                  type="button"
                  disabled={viewOnly||sending||!!previous||!!editingQueueId}
                  onClick={() => updateStash({kind:"remove",id:item.id})}
                  aria-label={zh ? "删除暂存" : "Delete stash"}
                  className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--accent-rose)]"
                >
                  <Trash2 size={12} />
                </Action>
              </div>
            ))}
          </div>
        )}
        {!viewOnly && <Continuity thread={thread} anchor={continuation} close={()=>openContinuation(undefined)}
           paused={sending||!!previous||!!editingQueueId||composing||borrowed||differentTarget} draft={{...message,mode}}
           adopt={draft=>updateStash({kind:"adopt",draft})}/>}
        <div ref={promptRoot} className="prompt-box">
          {chartNeedsRole && !viewOnly && <ChartRoleNotice/>}
          <PromptMode
            disabled={editorLocked}
            plan={mode === "plan"}
            onChange={(v) => { edit(m=>m.submission||borrowed?{...m,submission:undefined}:m); setMode(v ? "plan" : "execute"); }}
          />
          <PromptInput
            key={revision}
            autoFocus={revision > 0}
            value={message}
            openUsage={openUsage}
            onChange={(next) => {
              inputGeneration.current++;
              if (historyRef.current.cursor !== null && next.text !== message.text) {
                historyRef.current = { cursor: null, draft: "" };
              }
              edit({...next,submission:undefined});
            }}
            plan={mode === "plan"}
            toggle={() => {edit(m=>m.submission||borrowed?{...m,submission:undefined}:m); setMode((m) => (m === "plan" ? "execute" : "plan"));}}
            submit={() => void submit()}
            continueHere={viewOnly?undefined:openContinuation}
            drafts={viewOnly ? undefined : {
              count: stashCount,
              save: !sending && !previous && !editingQueueId && (text.trim() || attachments.length)
                ? handleStashCurrent : undefined,
              open: () => setStashOpen(true),
            }}
            onHistoryNav={handleHistoryNav}
            disabled={editorLocked}
            sending={submitBusy && !viewOnly}
            worktree={thread.worktreeId}
            provider={thread.provider}
            threadId={thread.id}
            prediction={activePrediction}
          >
            <div
              className="compose-tools"
              key={hasThreadPending || viewOnly ? "blocked" : "active"}
            >
              {roleFor(thread.roleId)?.readOnly || agent?.readOnly ? (
                <span className="text-xs text-[var(--text-muted)]">
                  {locale === "zh" ? "只读模式" : "Read-only"}
                </span>
              ) : agent?.supportsPolicy === false ? (
                <span className="text-xs text-[var(--text-muted)]">
                  {locale === "zh"
                    ? "助手管理权限"
                    : "Agent-managed permissions"}
                </span>
              ) : (
                <PolicyPicker
                  key={thread.id}
                  localActions={(product.localActionAgents as string[]).includes(thread.roleId||thread.provider)}
                  value={thread.policy}
                  disabled={viewOnly || sending || hasThreadPending || thread.status === "working"}
                  onChange={(v) => void setThreadPolicy(thread.id, v)}
                />
              )}
              <RolePicker value={thread.roleId} disabled={viewOnly || sending || pending || hasThreadPending || agent?.roleAccess==="full"}
              onChange={id=>void useWorkbenchStore.getState().handoffThread(thread.id,thread.provider,thread.model,undefined,thread.profileId,thread.reasoningEffort,id)}/>
              {!viewOnly && (text.trim() || attachments.length > 0) && (
                <Action
                  type="button"
                  disabled={sending||!!previous||!!editingQueueId}
                  data-stash-action="save"
                  onClick={handleStashCurrent}
                  title={zh ? "暂存当前草稿 (Ctrl/Cmd+Shift+S)" : "Stash draft (Ctrl/Cmd+Shift+S)"}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <BookmarkPlus size={13} />
                </Action>
              )}
              {stashCount > 0 && (
                <Action
                  type="button"
                  onClick={() => setStashOpen((v) => !v)}
                  data-stash-action="open"
                  aria-label={zh ? "打开暂存草稿" : "Open prompt stash"}
                  aria-expanded={stashOpen}
                  title={zh ? "打开暂存草稿" : "Open prompt stash"}
                  className={`inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[10.5px] font-medium ${
                    stashOpen
                      ? "bg-[var(--accent-sky)]/15 text-[var(--accent-sky)]"
                      : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Archive size={12} />
                  <span className="font-mono-num">{stashCount}</span>
                </Action>
              )}
            </div>
            <div className="compose-model">
              <QuotaMeter provider={thread.provider} selection={thread} />
              <ContextMeter
                thread={thread}
                model={thread.model}
                profileId={thread.profileId}
              />
              {hasFanOut && !sending && (
                <Action type="button" className="wb-icon"
                  title={zh ? "退出并行模式" : "Exit parallel mode"}
                  aria-label={zh ? "退出并行模式" : "Exit parallel mode"}
                  onClick={() => setFanOutTargets(undefined)}><X size={14} /></Action>
              )}
              <ModelPicker allowFull={thread.policy==="turbo" && !roleFor(thread.roleId)?.readOnly}
                key={thread.id}
                provider={thread.provider}
                threadId={thread.id}
                value={thread}
                disabled={viewOnly || sending}
                locked={
                  pending || hasThreadPending || thread.status === "blocked"
                }
                fanOutTargets={fanOut}
                onFanOutChange={
                  worktreeObj && worktreeObj.kind !== "folder"
                    ? setFanOutTargets
                    : undefined
                }
                onModeChange={setMode}
                apply={async (provider, v) =>{
                  const boundTo=targetOf({provider,...v});
                  const applied=await useWorkbenchStore
                    .getState()
                    .handoffThread(
                      thread.id,
                      provider,
                      v.model,
                      undefined,
                      v.profileId ??
                        (provider === thread.provider && provider !== "api"
                          ? thread.profileId
                          : undefined),
                      v.reasoningEffort,
                      undefined,
                      v.instanceId ?? "",
                    );
                  const actual=useWorkbenchStore.getState().threads.find(t=>t.id===thread.id);
                  if(applied && actual && targetsReceiver(boundTo,actual))
                    setMessage(m=>m.text || m.attachments.length ? {...m,draftTarget:targetOf(actual)} : m);
                  return applied;
                }}
              />
            </div>

            <div className="compose-send">
              {dictation.backend !== "none" && !viewOnly && (
                <Action
                  type="button"
                  disabled={dictation.transcribing||sending||!!editingQueueId||!!previous}
                  aria-pressed={dictation.listening}
                  title={
                    dictation.listening
                      ? zh
                        ? "停止语音听写"
                        : "Stop dictation"
                      : zh
                        ? "语音听写（自动口语清洗与技术词典纠偏）"
                        : "Voice dictation (auto filler cleanup & glossary)"
                  }
                  data-dictation=""
                  aria-label={zh ? "语音听写" : "Voice dictation"}
                  onClick={() => void dictation.toggle()}
                  className={`rounded-md p-1.5 transition-colors ${
                    dictation.listening
                      ? "bg-[var(--accent-rose)]/15 text-[var(--accent-rose)]"
                      : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {dictation.transcribing ? (
                    <LoaderCircle className="motion-safe:animate-spin" size={15} />
                  ) : dictation.listening ? (
                    <MicOff size={15} />
                  ) : (
                    <Mic size={15} />
                  )}
                </Action>
              )}
              {thread.status==="working" && !hasThreadPending && canSend && !relay && !editingQueueId && !isFanOutReady && (
                <Action type="button" className="interrupt-send"
                  title={zh?"中断当前轮并立即发送":"Interrupt and send now"}
                  aria-label={zh?"中断并发送":"Interrupt and send"}
                  onClick={()=>void submit(true)}>
                  <StepForward size={15}/><span>{zh?"中断并发送":"Interrupt & send"}</span>
                </Action>
              )}
              {isWorking && !ownQuestion && (
                <Action
                  type="button"
                  disabled={viewOnly}
                  className="stop-turn"
                  title={t("composer.stop")}
                  aria-label={t("composer.stop")}
                  onClick={() =>
                    void cancelTurn().catch((e) =>
                      showError(String(e), "error"),
                    )
                  }
                >
                  <Square size={13} fill="currentColor" />
                </Action>
              )}
              {(!isWorking || ownQuestion || text.trim()) && (
                <Action
                  className={hasFanOut ? "wb-send w-auto px-2.5 text-[11.5px] font-medium" : "wb-send"}
                  type="button"
                  disabled={!canSend}
                  aria-busy={submitBusy}
                  title={
                    hasFanOut && fanOutTargets.length < 2
                      ? zh ? "请至少选择两个模型或退出并行模式" : "Choose at least two models or exit parallel mode"
                      : relay?.valid ? (zh?"转给 ":"Forward to ")+relay.name : hasFanOut
                      ? zh
                        ? `并行发送至 ${fanOutTargets.length} 个模型竞速`
                        : `Fan-out to ${fanOutTargets.length} models`
                      : submitLabel
                  }
                  aria-label={
                    relay?.valid ? (zh?"转给 ":"Forward to ")+relay.name : hasFanOut
                      ? zh
                        ? `并行发送 (${fanOutTargets.length})`
                        : `Fan-out (${fanOutTargets.length})`
                      : submitLabel
                  }
                  onClick={() => void submit()}
                >
                  {submitBusy ? (
                    <LoaderCircle className="motion-safe:animate-spin" size={17} />
                  ) : hasFanOut ? (
                    <span>
                      {zh
                        ? `并行 (${fanOutTargets.length})`
                        : `Race (${fanOutTargets.length})`}
                    </span>
                  ) : pending ? (
                    <CornerDownRight size={16} />
                  ) : (
                    <ArrowUp size={17} />
                  )}
                </Action>
              )}
            </div>
          </PromptInput>
        </div>
      </div>
    </div>
  );
}
