import {commandsFor} from "@/store/commandCatalog.logic";
import { VerificationFailure } from "@/components/ui/VerificationResults";
import {roleFor} from "../ui/RolePicker";
import {product as workspaceProduct} from "@/platform/workspaces";
const toolLabel=(tool:string)=>(workspaceProduct.toolLabels as Record<string,string>)[tool.replaceAll("__",".")];
import {Outlet} from "@/platform/Outlet";
import {approvalSummary, questionSummary} from "./decisionHistory.logic";

import { restoreMessage } from "./PromptExtras";
import { platform } from "@/platform";
import type {ContextAttachment} from "@prism-rover/protocol";
import { Action } from "@/components/ui/Controls";
import { createElement, memo, Suspense, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowLeftRight,
  ListChecks,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FileCode2,
  FileDiff,
  Layers,
  Play,
  ShieldCheck,
  MessageCircleQuestion,
  Square,
  Terminal,
  Wrench,
  XCircle,
  Zap,
} from "lucide-react";
import { stripAnsi, useTerminalDrawer } from "@/store/terminalDrawer";
import { Tag } from "@crackrammer/prism-design-react";
import type {
  Checkpoint,
  GitDiffResult,
  PermissionRequest,
  QuestionRequest,
  Thread,
  ThreadEvent,
} from "@prism-rover/protocol";
import { ProviderBadge, ToolSourceBadge } from "@/components/ui/Badges";
import { translate, type I18nKey, type Locale } from "@/i18n";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";
import {
  EMPTY_THREAD_DELTAS,
  useStreamingStore,
} from "@/store/useStreamingStore";

import { PlanCard, PlanLink, conversationPlans } from "../inspector/PlanPanel";
import {
  FOLLOW_REARM_THRESHOLD,
  JUMP_BUTTON_THRESHOLD,
  type ProgrammaticScrollMode,
  type TurnTiming,
  computeTurnTimings,
  displayReply,
  evaluateTimelineScroll,
  formatClockTime,
  formatFullTimestamp,
  formatWorkedDuration,
  isEmptyTimelineState,
  mergeAuditDecisions,
} from "./eventTimeline.logic";
import { formatProviderLabel } from "@/components/modals/commandPalette.logic";

import {
  LiveStatus,
  MessageActions,
  ProgressNote,
  Reply,
  StreamingReply,
  streamingText,
} from "./ChatParts";
import { chatPosition, saveChatPosition, returnToPosition } from "./chatPosition";
import { activityRuns, runIsOpen } from "./activityRuns.logic";
import { AssistantSelectionBar } from "./AssistantSelectionBar";
import { DelegationCard } from "./DelegationCard";
import {
  buildDelegationRenderMap,
  type DelegationRenderMap,
} from "./delegationCard.logic";
import { McpAppFrame } from "./McpAppFrame";
import { MediaGallery } from "./MediaGallery";
import { useTimelineSelection } from "./useTimelineSelection";
import { ThreadFindBar } from "./ThreadFindBar";
import {
  classifyToolCall,
  toolPresentation,
  extractMediaFromEvent,
  resolveToolErrorCode,
  shouldRenderToolCallRow,
} from "./toolVisibility.logic";
import {
  cycleMatchIndex,
  findTimelineMatches,
} from "./timelineNavigation";

const ToolCallRow = memo(function ToolCallRow({
  callEv,
  resultEv,
  uncertain,
  live,
  open,
  onToggle,
  highlight,
}: {
  highlight: string;
  callEv: ThreadEvent<"tool_call">;
  resultEv?: ThreadEvent<"tool_result">;
  uncertain: boolean;
  live: boolean;
  open: boolean;
  onToggle: (id: string) => void;
}) {
  const openFileInEditor = useWorkbenchStore((s) => s.openFileInEditor);
  const showToast = useWorkbenchStore((s) => s.showToast);
  const openAndRunCommand = useTerminalDrawer((s) => s.openAndRunCommand);
  const [traceMode, setTraceMode] = useState<"output" | "raw">("output");

  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const tool = callEv.payload.toolName;
  const category = classifyToolCall(tool, callEv.payload.source, callEv.payload.command);
  if (!shouldRenderToolCallRow(category, resultEv)) {
    return null;
  }
  const cleanOutput = open && resultEv?.payload.output
    ? stripAnsi(resultEv.payload.output)
    : "";

  // Internal module tools (`rover_*` etc.) are silent on success and collapse into
  // a minimal single-line expandable error-code row when failed.
  if (category === "internal") {
    const errorCode = resolveToolErrorCode(tool, resultEv);
    return (
      <div
        data-event-id={callEv.id}
        className={"internal-tool-error "+highlight}
        data-testid="internal-tool-error-row"
        data-error-code={errorCode}
      >
        <Action
          type="button"
          aria-expanded={open}
          onClick={() => onToggle(callEv.id)}
          className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-[11.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
        >
          {open ? (
            <ChevronDown className="h-3 w-3 shrink-0" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0" />
          )}
          <XCircle className="h-3.5 w-3.5 shrink-0 text-[var(--accent-rose)]" />
          <span className="truncate">{tool}</span>
          <code className="font-mono-num rounded bg-[var(--accent-rose)]/10 px-1.5 py-0.5 text-[10.5px] text-[var(--accent-rose)]">
            {errorCode}
          </code>
        </Action>
        {open && cleanOutput && (
          <pre className="font-mono-num mx-2.5 mb-2 max-h-40 overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-code)] p-2 text-[10.5px] whitespace-pre-wrap text-[var(--text-secondary)]">
            {cleanOutput}
          </pre>
        )}
      </div>
    );
  }

  const presentation = toolPresentation(
    tool, zh, callEv.payload.summary, callEv.payload.filePath, zh ? toolLabel(tool) : undefined,
  );
  const rawTraceJson = open
    ? JSON.stringify(
        {
          tool: callEv.payload.toolName,
          source: callEv.payload.source,
          callId: callEv.payload.callId,
          command: callEv.payload.command,
          filePath: callEv.payload.filePath,
          input: callEv.payload.input,
          result: resultEv
            ? {
                ok: resultEv.payload.ok,
                durationMs: resultEv.payload.durationMs,
                outputLength: resultEv.payload.output?.length ?? 0,
              }
            : undefined,
        },
        null,
        2,
      )
    : "";
  return (
    <div data-event-id={callEv.id} className={"chat-call border border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 "+highlight}>
      <div className="flex items-center justify-between gap-2 px-2.5 py-1 text-[11.5px]">
        <Action
          type="button"
          aria-expanded={open}
          onClick={() => onToggle(callEv.id)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          {open ? (
            <ChevronDown className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
          )}
          {callEv.payload.source === "native" ? (
            <Terminal size={12.5} className="shrink-0 text-[var(--text-muted)]" />
          ) : (
            <ToolSourceBadge source={callEv.payload.source} />
          )}
          <span className="min-w-0 truncate font-medium text-[var(--text-primary)]" title={tool}>
            {presentation.title}
          </span>
          {presentation.subtitle && (
            <span className="min-w-0 truncate text-[var(--text-secondary)]" title={presentation.subtitle}>
              {presentation.subtitle}
            </span>
          )}
        </Action>

        <div className="flex min-w-0 max-w-[48%] items-center gap-2">
          {callEv.payload.filePath && (
            <Action
              type="button"
              title={callEv.payload.filePath}
              onClick={() => openFileInEditor(callEv.payload.filePath!, callEv.payload.line)}
              className="font-mono-num inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10.5px] text-[var(--accent-sky)] hover:border-[var(--border-strong)]"
            >
              <FileCode2 className="h-3 w-3 shrink-0" />
              <span className="truncate">
                {presentation.file}
                {callEv.payload.line ? `:${callEv.payload.line}` : ""}
              </span>
            </Action>
          )}
          {!resultEv && !uncertain && (
            <span className="inline-flex items-center gap-1.5 text-[var(--text-muted)]">
              {live && <span className="dot-working size-2" />}
              {live ? (zh ? "执行中" : "Running") : (zh ? "未记录结果" : "No result recorded")}
            </span>
          )}
          {uncertain && <span className="text-[var(--accent-amber)]">{zh ? "结果待核对" : "Ambiguous result"}</span>}
          {resultEv && (
            <span
              aria-label={resultEv.payload.ok ? zh ? "成功" : "Succeeded" : zh ? "失败" : "Failed"}
              className="font-mono-num inline-flex items-center gap-1 text-[10.5px] text-[var(--text-muted)]"
            >
              {resultEv.payload.ok ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-[var(--accent-emerald)]" />
              ) : (
                <XCircle className="h-3.5 w-3.5 text-[var(--accent-rose)]" />
              )}
              {!!resultEv.payload.durationMs && <span>{resultEv.payload.durationMs}ms</span>}
            </span>
          )}
        </div>
      </div>

      {open && (
        <div className="space-y-1.5 border-t border-[var(--border-subtle)] px-2.5 py-2 text-[11px]">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="inline-flex rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[10.5px]">
              <Action
                type="button"
                onClick={() => setTraceMode("output")}
                className={`rounded px-2 py-0.5 font-medium ${
                  traceMode === "output"
                    ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {zh ? "输出" : "Output"}
              </Action>
              <Action
                type="button"
                onClick={() => setTraceMode("raw")}
                className={`rounded px-2 py-0.5 font-medium ${
                  traceMode === "raw"
                    ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {zh ? "原始帧" : "Raw Trace"}
              </Action>
            </div>
            <div className="flex items-center gap-1.5">
              {callEv.payload.command && (
                <Action
                  type="button"
                  onClick={() => openAndRunCommand(callEv.payload.command!,useWorkbenchStore.getState())}
                  className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:border-[var(--accent-emerald)]/50 hover:text-[var(--accent-emerald)]"
                >
                  <Play className="h-2.5 w-2.5" />
                  <span>{zh ? "终端重跑" : "Run in terminal"}</span>
                </Action>
              )}
              {(cleanOutput || rawTraceJson) && (
                <Action
                  type="button"
                  onClick={() => {
                    void platform.clipboard.writeText(
                      traceMode === "raw" ? rawTraceJson : cleanOutput || callEv.payload.command || "",
                    );
                    showToast(zh ? "已复制" : "Copied", "success");
                  }}
                  className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  <Copy className="h-2.5 w-2.5" />
                  <span>{zh ? "复制" : "Copy"}</span>
                </Action>
              )}
            </div>
          </div>
          {traceMode === "raw" ? (
            <pre className="font-mono-num max-h-60 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-2.5 text-[10.5px] whitespace-pre-wrap text-[var(--text-secondary)]">
              {rawTraceJson}
            </pre>
          ) : (
            <>
              {!callEv.payload.command && !cleanOutput && (
                <p>
                  {callEv.payload.summary || callEv.payload.toolName} ·{" "}
                  {uncertain ? (zh ? "调用标识重复" : "Duplicate call ID") : resultEv
                    ? resultEv.payload.ok
                      ? zh
                        ? "已完成"
                        : "Completed"
                      : zh
                        ? "失败"
                        : "Failed"
                    : live ? (zh ? "等待结果" : "Waiting for result")
                      : (zh ? "未记录结果" : "No result recorded")}
                </p>
              )}
              {callEv.payload.command && (
                <div className="font-mono-num flex items-center gap-1.5 rounded-lg bg-[var(--bg-code)] px-2.5 py-1.5 text-[var(--text-primary)]">
                  <Terminal className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                  <span className="break-all">$ {callEv.payload.command}</span>
                </div>
              )}
              {cleanOutput && (
                <pre className="font-mono-num max-h-56 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-2.5 text-[11px] whitespace-pre-wrap text-[var(--text-secondary)]">
                  {cleanOutput}
                </pre>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
});

type DecisionActor = "host" | "device";
function DecisionAttribution({actor,at,zh}: {actor?:DecisionActor; at?:string; zh:boolean}){
  if((actor!=="host" && actor!=="device") || !at) return null;
  const date = new Date(at);
  if(!Number.isFinite(date.getTime())) return null;
  const label = actor==="host" ? (zh?"主机":"Host") : (zh?"配对设备":"Paired device");
  const locale=zh?"zh-CN":"en";
  return <span className="inline-flex items-center gap-1">
    <span aria-hidden>·</span>{label}
    <time dateTime={at} title={date.toLocaleString(locale)}>
      {date.toLocaleTimeString(locale,{hour:"2-digit",minute:"2-digit"})}
    </time>
  </span>;
}

function PermissionAuditPill({permission,actor}: {permission:PermissionRequest; actor?:DecisionActor}) {
  const zh = useWorkbenchStore(s => s.locale === "zh");
  const t = useT();
  const receipt = approvalSummary(permission, zh);
  if (!receipt) return null;
  const Icon = receipt.kind === "denied" ? XCircle : receipt.kind === "handled" ? CheckCircle2 : ShieldCheck;
  const label = receipt.kind === "handled" ? (zh ? "已处理" : "Handled") : t(`timeline.${receipt.kind}`);
  return (
    <div className="decision-history flex flex-wrap items-center gap-2 text-xs text-[var(--text-secondary)]">
      <Icon aria-hidden className="h-3.5 w-3.5 shrink-0" />
      <span>{receipt.category}</span>
      <span aria-hidden>·</span>
      <span className={receipt.kind === "denied" ? "text-[var(--accent-rose)]" : ""}>{label}</span>
      <DecisionAttribution actor={actor} at={permission.resolvedAt} zh={zh}/>
    </div>
  );
}

function QuestionAuditPill({ question, actor, skipped = false }: { question: QuestionRequest; actor?:DecisionActor; skipped?: boolean }) {
  const zh = useWorkbenchStore(s => s.locale === "zh");
  const receipt = questionSummary(question, skipped, zh);
  if (!receipt) return null;
  return (
    <div className="decision-history flex flex-wrap items-center gap-2 text-xs text-[var(--text-secondary)]">
      <MessageCircleQuestion aria-hidden className="h-3.5 w-3.5 shrink-0" />
      <span>{receipt.category}</span>
      <span aria-hidden>·</span>
      <span>{receipt.result}</span>
      <DecisionAttribution actor={actor} at={question.answeredAt} zh={zh}/>
    </div>
  );
}

function TurnChanges({ checkpoint }: { checkpoint: Checkpoint }) {
  const viewCheckpointDiff = useWorkbenchStore((s) => s.viewCheckpointDiff);
  const transport=useWorkbenchStore(s=>s.transport);
  const zh=useWorkbenchStore(s=>s.locale==="zh");

  const [expanded,expand]=useState(false);
  const [diff,setDiff]=useState<GitDiffResult>();
  const [busy,loading]=useState(false);
  const count=checkpoint.filesChanged;
  const toggle=async()=>{
    expand(!expanded);
    if(expanded||diff||busy)return;
    loading(true);
    try{setDiff(await transport.call("checkpoint.diff",{checkpointId:checkpoint.id}));}
    catch(err){expand(false);useWorkbenchStore.getState().showToast(String(err),"error")}
    finally{loading(false)}
  };
  return (
    <div className="turn-review">
      <div className="turn-summary">
        <Action type="button" aria-expanded={expanded} onClick={()=>void toggle()}>
          <span>{zh?count+" 个文件已更改":count+(count===1?" file changed":" files changed")}</span>
          <ChangeCount {...checkpoint}/>
          {expanded?<ChevronDown size={14}/>:<ChevronRight size={14}/>}
        </Action>
        <Action className="turn-open" type="button" onClick={()=>void viewCheckpointDiff(checkpoint)}>
          <FileDiff size={15}/>{zh?"审查":"Review"}
        </Action>
      </div>
      {expanded&&<div className="turn-details">
        {busy&&<div role="status">{zh?"正在读取更改…":"Loading changes…"}</div>}
        {diff?.files?.slice(0,24).map(file=><Action type="button" key={file.path} title={file.path} className="turn-file" onClick={()=>void viewCheckpointDiff(checkpoint,file.path)}>
          <FileCode2 size={15}/><span>{file.path}</span>{!file.countsUnknown&&<ChangeCount {...file}/>}
        </Action>)}
        {diff&&diff.files.length>24&&<Action type="button" className="turn-file" onClick={()=>void viewCheckpointDiff(checkpoint)}>
          {zh?"查看全部 "+diff.files.length+" 个文件":"Review all "+diff.files.length+" files"}
        </Action>}
      </div>}
    </div>
  );
}

function ChangeCount({additions,deletions}:{additions:number;deletions:number}) {
 return <span className="turn-count font-mono-num"><span className="text-[var(--accent-emerald)]">+{additions}</span><span className="text-[var(--accent-rose)]">−{deletions}</span></span>
}

const EMPTY_EVENTS: ThreadEvent[] = [];

// Subscribe to the dedicated rAF-coalesced streaming store so each incoming token
// never mutates useWorkbenchStore and only renders the active tail of the thread.
function StreamingMessages({ threadId, worktreeId, follow, waiting }: { waiting: boolean; threadId: string; worktreeId: string; follow: (arrival?:boolean) => void }) {
  const t = useT();
  const streamDeltas = useStreamingStore((s) => s.deltas[threadId] ?? EMPTY_THREAD_DELTAS);
  const legacyDeltas = useWorkbenchStore((s) => s.streamingDeltas[threadId] ?? EMPTY_THREAD_DELTAS);
  const deltas = Object.keys(streamDeltas).length > 0 ? streamDeltas : legacyDeltas;
  useLayoutEffect(() => follow(Object.keys(deltas).length > 0), [deltas, follow]);

  return Object.entries(deltas).map(([id, text]) => {
    if (id.startsWith("call-") || !text) return null;
    const visible = streamingText(text);
    if (!visible.trim()) return null;
    return (
      <div key={id} className="streaming-reply space-y-1.5 px-1" aria-busy={!waiting}>
        {!waiting && <div className="flex items-center gap-1.5 text-[11px] text-[var(--accent-sky)]">
          <Clock className="h-3 w-3 animate-pulse" />
          <span>{t("timeline.streaming")}</span>
        </div>}
        <StreamingReply text={visible} worktreeId={worktreeId} />
      </div>
    );
  });
}

import {WorkspaceTools} from "./WorkspaceStart";
import {PrismBeam} from "@/components/ui/PrismLogo";
import {
  ALWAYS_KEEP_TAIL_TURNS,
  computeVisibleTurnWindow,
  groupEventsByTurn,
  type TurnGroup,
  VIRTUALIZE_TURN_THRESHOLD,
} from "./transcriptWindow.logic";

type AuditDecisions = ReturnType<typeof mergeAuditDecisions>;
type ConversationPlan = ReturnType<typeof conversationPlans> extends Map<number, infer V> ? V : never;

interface TurnGroupRowProps {
  group: TurnGroup<ThreadEvent>;
  threadId: string;
  worktreeId: string;
  provider: string;
  locale: Locale;
  isLiveTurn: boolean;
  activeMatchEventId: string;
  activity: ReturnType<typeof activityRuns>;
  turnPlan?: ConversationPlan;
  turnCheckpoint?: Checkpoint;
  turnTiming?: TurnTiming;
  turnDuration: number;
  decisions: AuditDecisions;
  delegationRenderMap: DelegationRenderMap;
  expanded: ReadonlySet<string>;
  onToggleExpanded: (id: string, openRun?: boolean) => void;
  openFileInEditor: (path: string, line?: number, folderId?: string) => void;
  toggleInspectorTab: (tab: "diff" | "files" | "pty" | "ports") => void;
  setModal: (
    name:
      | "cmdKOpen"
      | "addNodeOpen"
      | "newWorktreeOpen"
      | "nodeManagerOpen"
      | "handoffOpen"
      | "settingsOpen"
      | "diagnosticsOpen",
    open: boolean,
  ) => void;
}

const normalizeTurn = (turn: number | undefined): number =>
  typeof turn === "number" && Number.isFinite(turn) ? turn : 0;

function areTurnGroupRowPropsEqual(
  prev: TurnGroupRowProps,
  next: TurnGroupRowProps,
): boolean {
  if (
    prev.threadId !== next.threadId ||
    prev.worktreeId !== next.worktreeId ||
    prev.provider !== next.provider ||
    prev.locale !== next.locale ||
    prev.isLiveTurn !== next.isLiveTurn ||
    prev.activeMatchEventId !== next.activeMatchEventId ||
    prev.turnDuration !== next.turnDuration ||
    prev.turnCheckpoint !== next.turnCheckpoint ||
    prev.onToggleExpanded !== next.onToggleExpanded ||
    prev.openFileInEditor !== next.openFileInEditor ||
    prev.toggleInspectorTab !== next.toggleInspectorTab ||
    prev.setModal !== next.setModal
  ) {
    return false;
  }
  if (
    prev.turnTiming?.startedAt !== next.turnTiming?.startedAt ||
    prev.turnTiming?.completedAt !== next.turnTiming?.completedAt ||
    prev.turnTiming?.durationMs !== next.turnTiming?.durationMs
  ) {
    return false;
  }
  if (
    prev.turnPlan?.bodyId !== next.turnPlan?.bodyId ||
    prev.turnPlan?.steps !== next.turnPlan?.steps
  ) {
    return false;
  }
  const prevEvents = prev.group.events;
  const nextEvents = next.group.events;
  if (prevEvents.length !== nextEvents.length) return false;
  for (let i = 0; i < prevEvents.length; i++) {
    if (prevEvents[i] !== nextEvents[i]) return false;
  }
  if (prev.expanded !== next.expanded) {
    for (const ev of nextEvents) {
      if (prev.expanded.has(ev.id) !== next.expanded.has(ev.id)) return false;
      if (prev.expanded.has("run:" + ev.id) !== next.expanded.has("run:" + ev.id) ||
          prev.expanded.has("fold:" + ev.id) !== next.expanded.has("fold:" + ev.id)) return false;
      const dlgKey = "dlg:" + ev.id;
      if (prev.expanded.has(dlgKey) !== next.expanded.has(dlgKey)) return false;
      const cmpKey = "cmp:" + ev.id;
      if (prev.expanded.has(cmpKey) !== next.expanded.has(cmpKey)) return false;
    }
  }
  if (prev.activity !== next.activity) {
    for (const ev of nextEvents) {
      if (ev.kind === "tool_call" || ev.kind === "reasoning") {
        if (prev.activity.results.get(ev.id) !== next.activity.results.get(ev.id) ||
            prev.activity.uncertain.has(ev.id) !== next.activity.uncertain.has(ev.id) ||
            prev.activity.runs.get(ev.id)?.firstInTurn !== next.activity.runs.get(ev.id)?.firstInTurn) {
          return false;
        }
      }
    }
  }
  if (prev.decisions !== next.decisions) {
    for (const ev of nextEvents) {
      if (ev.kind === "permission_requested") {
        const pid = ev.payload.permission.id;
        if (prev.decisions.approvals.get(pid) !== next.decisions.approvals.get(pid)) {
          return false;
        }
      } else if (ev.kind === "permission_resolved") {
        const pid = "p:" + ev.payload.permission.id;
        if (prev.decisions.requested.has(pid) !== next.decisions.requested.has(pid)) {
          return false;
        }
      } else if (ev.kind === "question_requested") {
        const qid = ev.payload.question.id;
        if (prev.decisions.answers.get(qid) !== next.decisions.answers.get(qid)) {
          return false;
        }
      } else if (ev.kind === "question_resolved") {
        const qid = "q:" + ev.payload.question.id;
        if (prev.decisions.requested.has(qid) !== next.decisions.requested.has(qid)) {
          return false;
        }
      }
    }
  }
  if (prev.delegationRenderMap !== next.delegationRenderMap) {
    for (const ev of nextEvents) {
      if (String((ev as { kind?: unknown }).kind ?? "") === "delegation") {
        if (
          prev.delegationRenderMap.batches.get(ev.id) !== next.delegationRenderMap.batches.get(ev.id)
        ) {
          return false;
        }
      }
    }
  }
  return true;
}

const TurnGroupRow = memo(function TurnGroupRow({
  group,
  threadId,
  worktreeId,
  provider,
  locale,
  isLiveTurn,
  activeMatchEventId,
  activity,
  turnPlan,
  turnCheckpoint,
  turnTiming,
  turnDuration,
  decisions,
  delegationRenderMap,
  expanded,
  onToggleExpanded,
  openFileInEditor,
  toggleInspectorTab,
  setModal,
}: TurnGroupRowProps) {
  const zh = locale === "zh";
  const conversationTurn = group.events.some(
    (event) => event.kind === "user_message" || event.kind === "assistant_message",
  );
  const t = (key: I18nKey) => translate(locale, key);
  const matchRing = (id: string) =>
    activeMatchEventId === id
      ? "rounded-xl ring-1 ring-[var(--accent-sky)] ring-offset-2 ring-offset-[var(--bg-canvas)]"
      : "";

  return (
    <div
      data-turn-key={group.turnKey}
      role={conversationTurn ? "article" : undefined}
      aria-label={!conversationTurn ? undefined : zh ? "第 " + group.turn + " 轮" : "Turn " + group.turn}
      className="flex flex-col gap-3.5 pb-3.5"
    >
      {group.events.map((ev) => {
        const evKind = String((ev as { kind?: unknown }).kind ?? "");
        if (evKind === "delegation") {
          const models = delegationRenderMap.batches.get(ev.id);
          if (!models) return null;
          const dlgKey = "dlg:" + ev.id;
          return <DelegationCard
            key={ev.id}
            eventId={ev.id}
            models={models}
            expanded={expanded.has(dlgKey)}
            onToggleExpand={() => onToggleExpanded(dlgKey)}
            className={matchRing(ev.id)}
          />;
        }
        switch (ev.kind) {
          case "user_message":
            if(ev.payload.mode==="auto_fix" && ev.payload.verificationFor){
              return <details key={ev.id} data-event-id={ev.id} className="my-1 text-xs text-[var(--text-secondary)]">
                <summary className="cursor-pointer py-1">
                  {zh?"自动修复":"Automatic fix"} {ev.turn-ev.payload.verificationFor}
                </summary>
                <pre className="mt-2 max-h-56 overflow-y-auto whitespace-pre-wrap break-all rounded-lg bg-[var(--bg-surface)] p-3 font-mono text-xs select-text">{ev.payload.text}</pre>
              </details>;
            }
            return (
              <div key={ev.id} data-event-id={ev.id} className={`sent-prompt flex flex-col items-end ${matchRing(ev.id)}`}>
                {ev.payload.triggerProvenance && (
                  <div className="mb-1 flex w-full items-center gap-1.5 px-1 text-[11px] text-[var(--text-muted)]">
                    <Zap className="h-3 w-3 text-[var(--accent-sky)]" />
                    <span className="truncate">{ev.payload.triggerProvenance}</span>
                  </div>
                )}
                <div className="max-w-[84%] rounded-2xl bg-[var(--message-surface)] px-3 py-1.5 text-[13px] text-[var(--text-primary)]">
                  {ev.payload.attachments && ev.payload.attachments.some((a) => !a.refId) && (
                    <div className="mb-1.5 flex flex-wrap gap-1.5">
                      {ev.payload.attachments.filter((a) => !a.refId).map((att, idx) => (
                        <Action
                          key={idx}
                          type="button"
                          onClick={() => {
                            if (att.type === "file" && att.path) openFileInEditor(att.path, att.lineStart);
                            else if (att.type === "terminal") useTerminalDrawer.getState().setOpen(true);
                            else if (att.type === "diff_comment") toggleInspectorTab("diff");
                          }}
                          className="font-mono-num inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[11px] text-[var(--accent-sky)]"
                        >
                          <span>@{att.type === "file" ? att.path ?? att.label : att.label}</span>
                        </Action>
                      ))}
                    </div>
                  )}
                  <MessageText threadId={threadId} interview={ev.payload.grillMe} text={ev.payload.text} attachments={ev.payload.attachments} />
                </div>
                <div className="flex items-center justify-end gap-2">
                  {ev.timestamp && formatClockTime(ev.timestamp) && (
                    <time
                      dateTime={ev.timestamp}
                      data-testid="turn-start-time"
                      title={formatFullTimestamp(ev.timestamp)}
                      className="font-mono-num text-[10.5px] text-[var(--text-muted)]"
                    >
                      {ev.payload.steered ? (zh ? "已引导" : "Steered") : (zh ? "开始" : "Started")} {formatClockTime(ev.timestamp)}
                    </time>
                  )}
                  <MessageActions text={ev.payload.text} prompt={ev} threadId={threadId} />
                </div>
              </div>
            );

          case "mcp_app":
            return <McpAppFrame key={ev.payload.itemId} threadId={ev.threadId} {...ev.payload} />;
          case "reasoning":
          case "tool_call": {
            if (ev.kind === "reasoning" && ev.payload.phase === "plan") {
              return turnPlan?.bodyId === ev.id && !turnPlan.steps ? (
                <PlanLink key={ev.id} plan={turnPlan} />
              ) : null;
            }
            if (ev.kind === "reasoning" && ev.payload.phase === "agentMessage") {
              return <div key={ev.id} data-event-id={ev.id} className={matchRing(ev.id)}>
                <ProgressNote ev={ev} worktreeId={worktreeId} />
              </div>;
            }
            const run = activity.runs.get(ev.id);
            if (!run) return null;
            const groupOpen = runIsOpen(run, isLiveTurn, expanded);
            const compact = run.steps.length > 1;
            const workedStr = run.firstInTurn && !isLiveTurn ? formatWorkedDuration(turnDuration) : "";
            return (
              <section
                className="chat-process"
                key={ev.id}
                data-event-id={compact && !groupOpen ? ev.id : undefined}
              >
                {compact && (
                  <Action
                    className="process-summary"
                    type="button"
                    aria-expanded={groupOpen}
                    onClick={() => onToggleExpanded(run.id, !groupOpen)}
                  >
                    <ListChecks size={15} />
                    <span>
                      {workedStr
                        ? zh
                          ? `已运行 ${workedStr}`
                          : `Worked for ${workedStr}`
                        : zh
                          ? "执行过程"
                          : "Activity"}
                    </span>
                    {run.tools > 0 && (
                      <span className="font-mono-num">
                        · {zh ? run.tools + " 次工具" : run.tools + (run.tools === 1 ? " tool" : " tools")}
                      </span>
                    )}
                    {run.firstInTurn && turnCheckpoint && turnCheckpoint.filesChanged > 0 && (
                      <span className="font-mono-num">
                        ·{" "}
                        {zh
                          ? `${turnCheckpoint.filesChanged} 个文件`
                          : `${turnCheckpoint.filesChanged} files`}{" "}
                        ·{" "}
                        <span className="text-[var(--accent-emerald)]">
                          +{turnCheckpoint.additions}
                        </span>{" "}
                        <span className="text-[var(--accent-rose)]">
                          −{turnCheckpoint.deletions}
                        </span>
                      </span>
                    )}
                    {run.failed && (
                      <AlertCircle size={14} className="text-[var(--accent-rose)]" />
                    )}
                    {groupOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  </Action>
                )}
                {(!compact || groupOpen) && (
                  <div className="process-steps">
                    {run.steps.map((item) =>
                      item.kind === "reasoning" ? (
                        <div key={item.id} data-event-id={item.id} className={matchRing(item.id)}>
                          <ProgressNote ev={item} worktreeId={worktreeId} />
                        </div>
                      ) : (
                        <ToolCallRow
                          key={item.id}
                          highlight={matchRing(item.id)}
                          open={expanded.has(item.id)}
                          onToggle={onToggleExpanded}
                          callEv={item}
                          resultEv={activity.results.get(item.id)}
                          uncertain={activity.uncertain.has(item.id)}
                          live={isLiveTurn}
                        />
                      ),
                    )}
                  </div>
                )}
              </section>
            );
          }

          case "plan":
            if (turnPlan?.steps !== ev) return null;
            return (
              <div key={ev.id} className="wrap-anywhere">
                <PlanCard ev={ev} />
                <PlanLink plan={turnPlan} />
              </div>
            );

          case "tool_result": {
            const media = extractMediaFromEvent(ev);
            return (
              <div key={ev.id} className="empty:hidden">
                <Outlet at="chat" event={ev} />
                {media.length > 0 && <MediaGallery items={media} />}
              </div>
            );
          }

          case "permission_requested":
            return (
              <PermissionAuditPill
                key={ev.id}
                permission={
                  decisions.approvals.get(ev.payload.permission.id) ??
                  ev.payload.permission
                }
              />
            );

          case "permission_resolved":
            return decisions.requested.has("p:" + ev.payload.permission.id) ? null : (
              <PermissionAuditPill key={ev.id} permission={ev.payload.permission} actor={ev.payload.handledBy} />
            );

          case "question_requested":
            return (
              <QuestionAuditPill
                key={ev.id}
                question={
                  decisions.answers.get(ev.payload.question.id) ??
                  ev.payload.question
                }
              />
            );

          case "question_resolved":
            if (decisions.requested.has("q:" + ev.payload.question.id)) return null;
            return <QuestionAuditPill key={ev.id} question={ev.payload.question} actor={ev.payload.handledBy} skipped={ev.payload.skipped} />;

          case "assistant_message": {
            const cleanText = displayReply(ev.payload.text);
            if (cleanText === null) {
              return (
                <p className="wb-note" key={ev.id}>
                  {zh ? "已隐藏旧版终端的混合回显" : "Legacy terminal redraws hidden"}
                </p>
              );
            }
            if (!cleanText && !ev.payload.invalidQuestion) return null;
            if (
              /─{12,}/.test(cleanText) &&
              /Waiting\s*for\s*startup|prover-question|EnterinteractiveGrill/i.test(
                cleanText,
              )
            ) {
              return (
                <details key={ev.id} className="wb-note">
                  <summary>{zh ? "旧版终端回显" : "Legacy terminal echo"}</summary>
                  <pre className="whitespace-pre-wrap">{cleanText}</pre>
                </details>
              );
            }
            const doneIso =
              ev.payload.completedAt || ev.timestamp || turnTiming?.completedAt;
            const startIso = turnTiming?.startedAt || ev.payload.startedAt;
            const doneClock = formatClockTime(doneIso);
            const elapsedLabel = formatWorkedDuration(
              turnTiming?.durationMs ?? ev.payload.durationMs ?? 0,
            );
            const timingTooltip = [
              startIso
                ? `${zh ? "开始" : "Started"}: ${formatFullTimestamp(startIso)}`
                : "",
              doneIso
                ? `${zh ? "完成" : "Completed"}: ${formatFullTimestamp(doneIso)}`
                : "",
            ]
              .filter(Boolean)
              .join(" · ");
            const costUsd =
              ev.payload.estimatedCostUsd ?? ev.payload.estimatedCostUSD;
            const media = extractMediaFromEvent(ev);
            return (
              <div
                key={ev.id}
                data-event-id={ev.id}
                className={`space-y-1.5 px-1 ${matchRing(ev.id)}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
                  <div className="flex flex-wrap items-center gap-2">
                    <ProviderBadge provider={ev.payload.provider || provider} />
                    {ev.payload.model && (
                      <span className="font-mono-num">{ev.payload.model}</span>
                    )}
                    {doneClock && (
                      <time
                        dateTime={doneIso}
                        data-testid="turn-complete-time"
                        title={timingTooltip}
                        className="font-mono-num text-[10.5px] text-[var(--text-muted)]"
                      >
                        {zh ? "完成" : "Done"} {doneClock}
                        {elapsedLabel
                          ? ` · ${zh ? "耗时 " : ""}${elapsedLabel}`
                          : ""}
                      </time>
                    )}
                  </div>
                  {Boolean(ev.payload.inputTokens || ev.payload.outputTokens) && (
                    <span className="font-mono-num text-[10.5px]">
                      {ev.payload.inputTokens ?? 0} in /{" "}
                      {ev.payload.outputTokens ?? 0} out
                      {costUsd !== undefined && " · ≈ $" + costUsd.toFixed(4)}
                    </span>
                  )}
                </div>
                {cleanText && <Reply text={cleanText} worktreeId={worktreeId} />}
                {ev.payload.invalidQuestion && (
                  <p className="wb-note" role="status">
                    {zh ? "助手的问题不完整或选项有冲突。当前无需作答，可以请助手重新提问。"
                      : "The assistant sent an incomplete or ambiguous question. No answer is pending. You can ask it to try again."}
                  </p>
                )}
                {media.length > 0 && <MediaGallery items={media} />}
                {ev.payload.isPlan &&
                  turnPlan?.bodyId === ev.id &&
                  !turnPlan.steps && <PlanLink plan={turnPlan} />}
                {cleanText && <MessageActions text={cleanText} threadId={threadId} reply={ev} />}
              </div>
            );
          }

          case "checkpoint": {
            const cp =
              ev.payload?.checkpoint ??
              (ev.payload as unknown as Checkpoint | undefined);
            return cp && cp.filesChanged > 0 ? (
              <TurnChanges key={ev.id} checkpoint={cp} />
            ) : null;
          }

          case "handoff":
            if (ev.payload.fromProvider === ev.payload.toProvider) {
              return (
                <p key={ev.id} data-event-id={ev.id} className={"wb-note text-center "+matchRing(ev.id)}>
                  {zh ? "模型已切换至" : "Model changed to"}{" "}
                  {ev.payload.toModel || (zh ? "默认" : "default")}
                </p>
              );
            }
            return (
              <div
                key={ev.id} data-event-id={ev.id}
                className={"flex flex-wrap items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-3 py-2 text-[12px] "+matchRing(ev.id)}
              >
                <ArrowLeftRight className="h-3.5 w-3.5 text-[var(--accent-violet)]" />
                <span className="font-medium text-[var(--text-primary)]">
                  {t("timeline.handoffBadge")}
                </span>
                <ProviderBadge provider={ev.payload.fromProvider} />
                <span className="text-[var(--text-muted)]">→</span>
                <ProviderBadge provider={ev.payload.toProvider} />
              </div>
            );

          case "context_compacted": {
            if ("provider" in ev.payload) {
              return <p key={ev.id} data-event-id={ev.id} className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
                <Layers size={14} />
                {zh ? "Codex 已自动压缩上下文" : "Codex compacted the context"}
              </p>;
            }
            const cmpKey = "cmp:" + ev.id;
            const cmpOpen = expanded.has(cmpKey);
            return (
              <div
                key={ev.id}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[11.5px]"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Action
                    type="button"
                    aria-expanded={cmpOpen}
                    onClick={() => onToggleExpanded(cmpKey)}
                    className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]"
                  >
                    <Layers className="h-3.5 w-3.5 text-[var(--accent-sky)]" />
                    <span>{zh ? "上下文已压缩" : "Context compacted"}</span>
                    <Tag color="primary">{ev.payload.strategy}</Tag>
                    {cmpOpen ? (
                      <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                  </Action>
                  <span className="font-mono-num text-[11px] text-[var(--text-muted)]">
                    {ev.payload.beforeTokens} → {ev.payload.afterTokens} tokens
                  </span>
                </div>
                {cmpOpen && ev.payload.summaryMarkdown && (
                  <pre className="font-mono-num mt-2 max-h-48 overflow-auto rounded-lg bg-[var(--bg-code)] p-2 text-[11px] whitespace-pre-wrap text-[var(--text-secondary)]">
                    {ev.payload.summaryMarkdown}
                  </pre>
                )}
              </div>
            );
          }

          case "context_rebuilt":
            if (ev.payload.reason === "restart" || ev.payload.reason === "clear_history") return (
              <p key={ev.id} data-event-id={ev.id} className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
                <Layers size={14} aria-hidden />
                {ev.payload.reason === "restart"
                  ? (zh ? "已重启助手，保留了会话摘要。" : "Assistant restarted with a conversation summary.")
                  : (zh ? "已重启助手，后续消息不会带入先前对话。" : "Assistant restarted without earlier context.")}
              </p>
            );
            if (ev.payload.reason === "history_window") return (
              <p key={ev.id} data-event-id={ev.id} className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
                <Layers size={14} aria-hidden />
                {zh ? "本次仅发送最近的完整轮次，较早或未完成的消息仍保留在会话中。"
                    : "Earlier turns omitted. Only recent complete turns were sent. Your history is still here."}
              </p>
            );
            return (
              <div
                key={ev.id}
                className="flex items-center justify-between gap-2 rounded-xl border border-[var(--accent-amber)]/35 bg-[var(--accent-amber)]/8 px-3 py-1.5 text-[11.5px] text-[var(--text-primary)]"
              >
                <span className="flex items-center gap-1.5">
                  <Layers className="h-3.5 w-3.5 text-[var(--accent-amber)]" />
                  <span>{zh ? "原生上下文已重建" : "Native context rebuilt"}</span>
                  <span className="text-[var(--text-muted)]">· {ev.payload.reason}</span>
                </span>
              </div>
            );

          case "verification_failed":
            return <VerificationFailure key={ev.id} event={ev}/>;

          case "error":
            if(ev.payload.code==="turn_cancelled")return (
              <div key={ev.id} data-event-id={ev.id} className="text-xs text-[var(--text-secondary)]">{zh?"已停止":"Stopped"}</div>
            );
            return (
              <div
                key={ev.id}
                data-event-id={ev.id}
                className={`rounded-xl border px-3.5 py-2.5 text-[12.5px] ${matchRing(ev.id)} ${
                  ev.payload.quotaExhausted
                    ? "border-[var(--accent-amber)]/45 bg-[var(--accent-amber)]/10 text-[var(--text-primary)]"
                    : "border-[var(--accent-rose)]/45 bg-[var(--accent-rose)]/10 text-[var(--accent-rose)]"
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                    <div>
                      {ev.payload.quotaExhausted && (
                        <div className="font-semibold text-[var(--accent-amber)]">
                          {t("timeline.quotaTitle")}
                        </div>
                      )}
                      <p className="whitespace-pre-wrap">{ev.payload.message}</p>
                      {ev.timestamp && formatClockTime(ev.timestamp) && (
                        <time
                          dateTime={ev.timestamp}
                          title={formatFullTimestamp(ev.timestamp)}
                          className="font-mono-num mt-1 block text-[10.5px] text-[var(--text-muted)]"
                        >
                          {zh ? "结束" : "Ended"} {formatClockTime(ev.timestamp)}
                        </time>
                      )}
                      {ev.payload.quotaExhausted && (
                        <p className="mt-1 text-[11.5px] text-[var(--text-secondary)]">
                          {t("timeline.quotaHint")}
                        </p>
                      )}
                      {ev.payload.quotaExhausted &&
                        Array.isArray(
                          (
                            ev.payload as unknown as {
                              manualAlternatives?: Array<{
                                id: string;
                                name: string;
                                driver: string;
                              }>;
                            }
                          ).manualAlternatives,
                        ) &&
                        (
                          ev.payload as unknown as {
                            manualAlternatives: Array<{
                              id: string;
                              name: string;
                              driver: string;
                            }>;
                          }
                        ).manualAlternatives.length > 0 && (
                          <div className="mt-2 flex flex-wrap items-center gap-1.5">
                            <span className="text-[11px] text-[var(--text-muted)]">
                              {zh
                                ? "手动切换到备用隔离环境:"
                                : "Switch to backup environment:"}
                            </span>
                            {(
                              ev.payload as unknown as {
                                manualAlternatives: Array<{
                                  id: string;
                                  name: string;
                                  driver: string;
                                }>;
                              }
                            ).manualAlternatives.map((alt) => (
                              <Action
                                key={alt.id}
                                type="button"
                                onClick={() =>
                                  void useWorkbenchStore
                                    .getState()
                                    .handoffThread(
                                      threadId,
                                      alt.driver as Parameters<
                                        ReturnType<
                                          typeof useWorkbenchStore.getState
                                        >["handoffThread"]
                                      >[1],
                                      undefined,
                                      undefined,
                                      undefined,
                                      undefined,
                                      undefined,
                                      alt.id,
                                    )
                                }
                                className="rounded-md border border-[var(--accent-amber)]/45 bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                              >
                                {alt.name}
                              </Action>
                            ))}
                          </div>
                        )}
                    </div>
                  </div>
                  {ev.payload.quotaExhausted && (
                    <Action
                      type="button"
                      onClick={() => setModal("handoffOpen", true)}
                      className="prism-focus shrink-0 rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--btn-primary-fg)]"
                    >
                      {t("thread.handoff")}
                    </Action>
                  )}
                </div>
              </div>
            );

          case "system": {
            const sysMsg =
              typeof ev.payload?.message === "string"
                ? ev.payload.message.trim()
                : "";
            if (!sysMsg || sysMsg.startsWith("Thread created")) return null;
            return (
              <div
                key={ev.id}
                className="flex items-center gap-2 px-1 text-[11.5px] text-[var(--text-muted)]"
              >
                <Wrench className="h-3 w-3 shrink-0" />
                <span>{sysMsg}</span>
              </div>
            );
          }

          default: {
            const kind = String((ev as { kind?: unknown }).kind ?? "");
            if (
              !kind ||
              kind === "status_changed" ||
              kind === "assistant_delta"
            ) {
              return null;
            }
            return (
              <div
                key={ev.id}
                className="flex items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-2.5 py-1.5 text-[11px] text-[var(--text-muted)]"
              >
                <Wrench className="h-3 w-3 shrink-0" />
                <span className="font-mono-num truncate">
                  {zh
                    ? `暂不支持的事件类型: ${kind}`
                    : `Unsupported event: ${kind}`}
                </span>
              </div>
            );
          }
        }
      })}
    </div>
  );
}, areTurnGroupRowPropsEqual);

function innerScrollerOwnsDirection(
  target: EventTarget | null,
  container: HTMLElement,
  deltaY: number,
): boolean {
  if (!(target instanceof Element) || !container.contains(target) || deltaY === 0) {
    return false;
  }
  for (
    let el: Element | null = target;
    el && el !== container;
    el = el.parentElement
  ) {
    const style = getComputedStyle(el);
    if (style.overflowY !== "auto" && style.overflowY !== "scroll") continue;
    if (el.scrollHeight <= el.clientHeight + 1) continue;
    const canScroll =
      deltaY < 0
        ? el.scrollTop > 0
        : el.scrollTop < el.scrollHeight - el.clientHeight - 1;
    if (
      canScroll ||
      style.overscrollBehaviorY === "contain" ||
      style.overscrollBehaviorY === "none"
    ) {
      return true;
    }
  }
  return false;
}

function measureMountedTurns(
  view: HTMLDivElement,
  heights: Record<string, number>,
) {
  const nodes = view.querySelectorAll<HTMLElement>("[data-turn-key]");
  for (const node of nodes) {
    const tk = node.dataset.turnKey;
    if (!tk) continue;
    const h = Math.round(node.offsetHeight);
    if (h > 0) heights[tk] = h;
  }
}

function captureTopAnchor(
  view: HTMLDivElement,
): { turnKey: string; offsetTop: number } | null {
  const {top: viewTop,bottom: viewBottom} = view.getBoundingClientRect();
  const nodes = view.querySelectorAll<HTMLElement>("[data-turn-key]");
  for (const node of nodes) {
    const tk = node.dataset.turnKey;
    if (!tk) continue;
    const rect = node.getBoundingClientRect();
    // A large jump can land entirely inside a spacer. Never anchor to the
    // distant live tail in that case, or its new offset undoes Home/PageUp.
    if (rect.top >= viewBottom) return null;
    if (rect.bottom > viewTop + 1) {
      return { turnKey: tk, offsetTop: rect.top - viewTop };
    }
  }
  return null;
}

function escapeAttrValue(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/"/g, '\\"');
}

export function EventTimeline({ thread }: { thread: Thread }) {
  const locale = useWorkbenchStore((s) => s.locale);
  const zh = locale === "zh";
  const permissions = useWorkbenchStore(s=>s.permissions);
  const questions = useWorkbenchStore(s=>s.questions);
  const events = useWorkbenchStore((s) => s.threadEvents[thread.id] ?? EMPTY_EVENTS);
  const stalled = useWorkbenchStore((s) => s.stalledThreads[thread.id]);
  const openFileInEditor = useWorkbenchStore((s) => s.openFileInEditor);
  const toggleInspectorTab = useWorkbenchStore((s) => s.toggleInspectorTab);
  const cancelTurn = useWorkbenchStore((s) => s.cancelTurn);
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const setModal = useWorkbenchStore((s) => s.setModal);
  const viewport = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const host = useWorkbenchStore(s => s.activeNodeId);
  const scope = JSON.stringify([host, thread.worktreeId, thread.id]);
  const [saved] = useState(() => chatPosition(scope));
  const restore = useRef(saved?.turnKey ? saved : undefined);
  const following = useRef(!restore.current);
  const programmaticScrollRef = useRef(false);
  const programmaticModeRef = useRef<ProgrammaticScrollMode>("follow");
  const lastProgrammaticTopRef = useRef(0);
  const prevScrollRef = useRef<{
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
  } | null>(null);
  const smoothTimerRef = useRef<number | null>(null);
  const smoothEndRef = useRef<AbortController | null>(null);
  const dragRef = useRef<AbortController | null>(null);
  const upwardGuardRef = useRef(false);
  const scrollbarHeldRef = useRef(false);
  const scrollbarStartTopRef = useRef(0);
  const touchActiveRef = useRef(false);
  const lastTouchYRef = useRef<number | null>(null);
  const anchorRef = useRef<{ turnKey: string; offsetTop: number } | null>(null);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const turnNodeMapRef = useRef<Map<string, HTMLElement>>(new Map());
  const [showJump, setShowJump] = useState(false);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(!!saved?.unread);
  const [expanded, setExpanded] = useState(() => new Set<string>(saved?.expanded));
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findIdx, setFindIdx] = useState(0);
  const heightsRef = useRef<Record<string, number>>({ ...saved?.heights });
  const pendingScrollEventRef = useRef<string | null>(null);
  const [forceIncludeKeys, setForceIncludeKeys] = useState<string[]>(() =>
    saved?.turnKey ? [saved.turnKey] : [],
  );
  const [scrollWindow, setScrollWindow] = useState(() => ({
    scrollTop: saved?.turnKey ? saved.scrollTop : 0,
    viewportHeight: saved?.viewportHeight ?? 800,
    pinnedToBottom: !saved?.turnKey,
  }));
  const tailId = events.at(-1)?.id;
  const returnState = useRef({expanded, tailId, hasUnreadBelow});
  useLayoutEffect(() => {
    returnState.current = {expanded, tailId, hasUnreadBelow};
  }, [expanded, tailId, hasUnreadBelow]);
  const scrollWindowRef = useRef(scrollWindow);
  scrollWindowRef.current = scrollWindow;

  const activity = useMemo(() => activityRuns(events), [events]);
  const turnGroups = useMemo(() => groupEventsByTurn(events), [events]);
  const eventToTurnKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const g of turnGroups) {
      for (const eid of g.eventIds) map.set(eid, g.turnKey);
    }
    return map;
  }, [turnGroups]);
  const turnKeys = useMemo(() => turnGroups.map((g) => g.turnKey), [turnGroups]);
  const isVirtualizedCandidate = turnGroups.length > VIRTUALIZE_TURN_THRESHOLD;
  const selectionKeys = useTimelineSelection(viewport, isVirtualizedCandidate, thread.id);
  const forceIncludeSet = useMemo(
    () => new Set([...forceIncludeKeys, ...selectionKeys]),
    [forceIncludeKeys, selectionKeys],
  );

  const turnWindow = useMemo(
    () =>
      computeVisibleTurnWindow({
        turnKeys,
        heights: heightsRef.current,
        defaultHeight: 220,
        scrollTop: scrollWindow.scrollTop,
        viewportHeight: scrollWindow.viewportHeight,
        pinnedToBottom: scrollWindow.pinnedToBottom,
        overscanPx: 800,
        alwaysKeepTail: ALWAYS_KEEP_TAIL_TURNS,
        forceIncludeKeys: forceIncludeSet,
      }),
    [
      turnKeys,
      scrollWindow.scrollTop,
      scrollWindow.viewportHeight,
      scrollWindow.pinnedToBottom,
      forceIncludeSet,
    ],
  );

  const syncObservedTurnNodes = useCallback((view: HTMLDivElement) => {
    const observer = resizeObserverRef.current;
    const map = turnNodeMapRef.current;
    const activeKeys = new Set<string>();
    const nodes = view.querySelectorAll<HTMLElement>("[data-turn-key]");
    for (const node of nodes) {
      const tk = node.dataset.turnKey;
      if (!tk) continue;
      activeKeys.add(tk);
      const prev = map.get(tk);
      if (prev !== node) {
        if (prev) observer?.unobserve(prev);
        map.set(tk, node);
        const h = Math.round(node.offsetHeight);
        if (h > 0 && heightsRef.current[tk] === undefined) {
          heightsRef.current[tk] = h;
        }
        observer?.observe(node);
      }
    }
    for (const [tk, oldNode] of map.entries()) {
      if (!activeKeys.has(tk)) {
        observer?.unobserve(oldNode);
        map.delete(tk);
      }
    }
  }, []);

  const findMatches = useMemo(
    () => (findOpen ? findTimelineMatches(events, findQuery, activity.results) : []),
    [events, findOpen, findQuery, activity.results],
  );
  const activeMatchEventId =
    findMatches.length > 0
      ? findMatches[Math.min(findIdx, findMatches.length - 1)]?.eventId ?? ""
      : "";

  // Stable across appends. Re-running the search jump whenever the event
  // index changes pulls the reader back to an old result while streaming.
  const latestIndex = useRef({ eventToTurnKey, activity });
  useLayoutEffect(() => { latestIndex.current = { eventToTurnKey, activity }; }, [eventToTurnKey, activity]);
  const jumpToEvent = useCallback((eventId: string) => {
    const view = viewport.current;
    if (!view || !eventId) return;
    const { eventToTurnKey: keys, activity } = latestIndex.current;
    const target = activity.targets.get(eventId);
    if (target) eventId = target.id;
    const turnKey = keys.get(eventId);
    if (!turnKey) return;
    anchorRef.current = null;
    following.current = false;
    upwardGuardRef.current = true;
    if (target) {
      setExpanded(prev => {
        const next = new Set(prev);
        next.delete("fold:" + target.runId);
        next.add("run:" + target.runId);
        next.add(target.id);
        return next;
      });
    }
    pendingScrollEventRef.current = eventId;
    // Only this target has to survive until the viewport catches up. Keeping
    // every prior turn mounted defeats virtualization after a few searches.
    setForceIncludeKeys([turnKey]);
  }, []);

  useEffect(()=>{
    const view=viewport.current;
    if(!view)return;
    const jump=(ev:Event)=>{
      const item=events.find(e=>e.eventId===(ev as CustomEvent<number>).detail);
      if(!item || !eventToTurnKey.has(item.id))return;
      ev.preventDefault();
      jumpToEvent(item.id);
    };
    view.addEventListener("prismrover-reading-target",jump);
    return ()=>view.removeEventListener("prismrover-reading-target",jump);
  },[jumpToEvent,events,eventToTurnKey]);

  useLayoutEffect(() => {
    const id = pendingScrollEventRef.current;
    const view = viewport.current;
    if (!id || !view) return;
    const key = latestIndex.current.eventToTurnKey.get(id);
    const el = view.querySelector<HTMLElement>('[data-event-id="' + escapeAttrValue(id) + '"]')
      ?? (key && view.querySelector<HTMLElement>('[data-turn-key="' + escapeAttrValue(key) + '"]'));
    if (!el) return;
    pendingScrollEventRef.current = null;
    anchorRef.current = null;
    el.scrollIntoView({ behavior: "auto", block: "center" });
  }, [forceIncludeKeys, turnWindow]);

  useEffect(() => {
    setFindIdx(0);
  }, [findQuery, thread.id]);

  useEffect(() => {
    if (findOpen && activeMatchEventId) {
      jumpToEvent(activeMatchEventId);
    }
  }, [findOpen, activeMatchEventId, jumpToEvent]);

  useEffect(() => {
    const onOpenFind = () => setFindOpen(true);
    window.addEventListener("rover-find-in-thread", onOpenFind);
    return () => {
      window.removeEventListener("rover-find-in-thread", onOpenFind);
    };
  }, []);
  const toggleExpanded = useCallback((id: string, openRun?: boolean) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (openRun !== undefined) {
        next.delete((openRun ? "fold:" : "run:") + id);
        next.add((openRun ? "run:" : "fold:") + id);
      } else if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // One audit entry per decision, including after a history reload.
  const decisions = useMemo(
    () => mergeAuditDecisions(events, permissions, questions),
    [events, permissions, questions],
  );

  const delegationRenderMap = useMemo(
    () => buildDelegationRenderMap(events),
    [events],
  );

  const plans=useMemo(()=>conversationPlans(events),[events]);
  const turnCheckpoints = useMemo(() => {
    const map = new Map<number, Checkpoint>();
    for (const e of events) {
      if (e.kind === "checkpoint") map.set(normalizeTurn(e.turn), e.payload.checkpoint);
    }
    return map;
  }, [events]);

  const turnTimings = useMemo(() => computeTurnTimings(events), [events]);

  const cancelSmoothScroll = useCallback(() => {
    // scrollend can be omitted on interruption or when already at the target.
    // A late event from an old jump must never finish the next jump.
    smoothEndRef.current?.abort();
    smoothEndRef.current = null;
    if (smoothTimerRef.current !== null) {
      window.clearTimeout(smoothTimerRef.current);
      smoothTimerRef.current = null;
    }
    programmaticScrollRef.current = false;
  }, []);

  const detachFollow = useCallback(
    (opts?: { setGuard?: boolean }) => {
      const wasProgrammatic = programmaticScrollRef.current;
      cancelSmoothScroll();
      following.current = false;
      if (opts?.setGuard) {
        upwardGuardRef.current = true;
      }
      const view = viewport.current;
      if (view) {
        if (wasProgrammatic) {
          // Abort any in-flight smooth scroll immediately at the current offset.
          view.scrollTop = view.scrollTop;
        }
        const dist = Math.max(0, view.scrollHeight - view.clientHeight - view.scrollTop);
        setShowJump(dist > JUMP_BUTTON_THRESHOLD);
        prevScrollRef.current = {
          scrollTop: view.scrollTop,
          scrollHeight: view.scrollHeight,
          clientHeight: view.clientHeight,
        };
      }
    },
    [cancelSmoothScroll],
  );

  // The main canvas is keyed by host, checkout and thread. Save before its
  // DOM detaches so a visit to Needs You, another thread, or another view
  // does not discard the reader's location or manual activity choices.
  useLayoutEffect(() => () => {
    const view = viewport.current;
    const last = returnState.current;
    if (view && !restore.current) {
      saveChatPosition(scope, view, following.current, last.expanded,
        heightsRef.current, last.tailId, last.hasUnreadBelow);
    }
    dragRef.current?.abort();
    dragRef.current = null;
    scrollbarHeldRef.current = false;
    cancelSmoothScroll();
  }, [scope, cancelSmoothScroll]);

  useLayoutEffect(() => {
    const view = viewport.current;
    const previous = restore.current;
    if (!previous || !view?.clientHeight || !events.length) return;
    const key = (previous.eventId && eventToTurnKey.get(previous.eventId)) || previous.turnKey;
    if (key && !forceIncludeSet.has(key) && turnKeys.includes(key)) {
      setForceIncludeKeys([key]);
      return;
    }
    restore.current = undefined;
    setForceIncludeKeys([]);
    if (!key || !returnToPosition(view, previous, key)) {
      // An expired position must never redirect to a different conversation.
      following.current = true;
      setScrollWindow({scrollTop:0,viewportHeight:view.clientHeight,pinnedToBottom:true});
      return;
    }
    const {scrollTop, scrollHeight, clientHeight} = view;
    programmaticModeRef.current = "compensate";
    programmaticScrollRef.current = true;
    lastProgrammaticTopRef.current = scrollTop;
    prevScrollRef.current = {scrollTop,scrollHeight,clientHeight};
    const next = { scrollTop, viewportHeight:clientHeight, pinnedToBottom:false };
    scrollWindowRef.current = next;
    setScrollWindow(next);
    setShowJump(scrollHeight - clientHeight - scrollTop > JUMP_BUTTON_THRESHOLD);
    setHasUnreadBelow(previous.unread || previous.tail !== tailId);
    requestAnimationFrame(() => { programmaticScrollRef.current = false; });
  }, [events, eventToTurnKey, forceIncludeSet, tailId, turnKeys]);

  // A stream can grow without changing the number of messages. Follow new
  // content only if the reader is still locked to the bottom (HiDPI safe).
  const follow = useCallback((arrival = false) => {
    const view = viewport.current;
    if (!view || view.clientHeight === 0 || restore.current) return;
    if (following.current) {
      if (scrollbarHeldRef.current || touchActiveRef.current) return;
      const targetTop = Math.max(0, view.scrollHeight - view.clientHeight);
      if (Math.abs(view.scrollTop - targetTop) <= 0.5) {
        prevScrollRef.current = {
          scrollTop: view.scrollTop,
          scrollHeight: view.scrollHeight,
          clientHeight: view.clientHeight,
        };
        return;
      }
      programmaticModeRef.current = "follow";
      programmaticScrollRef.current = true;
      view.scrollTop = view.scrollHeight;
      lastProgrammaticTopRef.current = view.scrollTop;
      prevScrollRef.current = {
        scrollTop: view.scrollTop,
        scrollHeight: view.scrollHeight,
        clientHeight: view.clientHeight,
      };
      requestAnimationFrame(() => {
        if (
          smoothTimerRef.current === null &&
          programmaticModeRef.current === "follow"
        ) {
          programmaticScrollRef.current = false;
        }
      });
    } else if (view.scrollHeight - view.clientHeight - view.scrollTop > JUMP_BUTTON_THRESHOLD) {
      setShowJump(true);
      if (arrival) setHasUnreadBelow(true);
    }
  }, []);
  const jumpToBottom = useCallback(() => {
    const view = viewport.current;
    if (!view) return;
    cancelSmoothScroll();
    anchorRef.current = null;
    upwardGuardRef.current = false;
    following.current = true;
    setShowJump(false);
    setHasUnreadBelow(false);
    if (isVirtualizedCandidate && !scrollWindowRef.current.pinnedToBottom) {
      const nextWin = {
        scrollTop: Math.max(0, view.scrollHeight - view.clientHeight),
        viewportHeight: view.clientHeight || 800,
        pinnedToBottom: true,
      };
      scrollWindowRef.current = nextWin;
      setScrollWindow(nextWin);
    }
    programmaticModeRef.current = "smooth_bottom";
    programmaticScrollRef.current = true;
    const targetTop = Math.max(0, view.scrollHeight - view.clientHeight);
    lastProgrammaticTopRef.current = targetTop;
    const end = new AbortController();
    smoothEndRef.current = end;
    const finish = () => {
      if (end.signal.aborted) return;
      cancelSmoothScroll();
      if (viewport.current) {
        prevScrollRef.current = {
          scrollTop: viewport.current.scrollTop,
          scrollHeight: viewport.current.scrollHeight,
          clientHeight: viewport.current.clientHeight,
        };
      }
    };
    view.addEventListener("scrollend", finish, { once: true, signal: end.signal });
    smoothTimerRef.current = window.setTimeout(finish, 700);
    view.scrollTo({ top: view.scrollHeight, behavior: "smooth" });
  }, [cancelSmoothScroll, isVirtualizedCandidate]);

  // Re-arm follow when the user explicitly submits a new prompt from the local Composer.
  useEffect(() => {
    const onComposerSent = (e: Event) => {
      const detail = (e as CustomEvent<{ threadId?: string }>).detail;
      if (detail?.threadId && detail.threadId !== thread.id) return;
      cancelSmoothScroll();
      anchorRef.current = null;
      upwardGuardRef.current = false;
      following.current = true;
      setShowJump(false);
      setHasUnreadBelow(false);
      if (isVirtualizedCandidate && !scrollWindowRef.current.pinnedToBottom) {
        const nextWin = {
          scrollTop: scrollWindowRef.current.scrollTop,
          viewportHeight:
            viewport.current?.clientHeight || scrollWindowRef.current.viewportHeight,
          pinnedToBottom: true,
        };
        scrollWindowRef.current = nextWin;
        setScrollWindow(nextWin);
      }
      follow();
    };
    window.addEventListener("rover-composer-sent", onComposerSent);
    return () => window.removeEventListener("rover-composer-sent", onComposerSent);
  }, [thread.id, isVirtualizedCandidate, cancelSmoothScroll, follow]);

  // Synchronous DOM anchor preservation before browser paint: whenever a
  // virtualized turn window shifts (e.g., scrolling up into unmeasured turns
  // whose real height differs from the 220px estimate), pin the topmost visible
  // turn to its exact pre-commit pixel offset — eliminating jumps completely.
  useLayoutEffect(() => {
    const view = viewport.current;
    if (!view) return;
    syncObservedTurnNodes(view);
    if (!isVirtualizedCandidate) return;
    measureMountedTurns(view, heightsRef.current);
    const anchor = anchorRef.current;
    anchorRef.current = null;
    if (!anchor || following.current) return;
    const escaped = escapeAttrValue(anchor.turnKey);
    const el = view.querySelector<HTMLElement>(`[data-turn-key="${escaped}"]`);
    if (!el) return;
    const viewTop = view.getBoundingClientRect().top;
    const newOffsetTop = el.getBoundingClientRect().top - viewTop;
    const delta = newOffsetTop - anchor.offsetTop;
    if (Math.abs(delta) >= 0.5) {
      const nextTop = Math.max(0, view.scrollTop + delta);
      programmaticModeRef.current = "compensate";
      programmaticScrollRef.current = true;
      view.scrollTop = nextTop;
      lastProgrammaticTopRef.current = view.scrollTop;
      prevScrollRef.current = {
        scrollTop: view.scrollTop,
        scrollHeight: view.scrollHeight,
        clientHeight: view.clientHeight,
      };
      scrollWindowRef.current = {
        scrollTop: view.scrollTop,
        viewportHeight: view.clientHeight,
        pinnedToBottom: false,
      };
      requestAnimationFrame(() => {
        if (
          smoothTimerRef.current === null &&
          programmaticModeRef.current === "compensate"
        ) {
          programmaticScrollRef.current = false;
        }
      });
    }
  }, [isVirtualizedCandidate, turnWindow, syncObservedTurnNodes]);

  const previousTail = useRef(tailId);
  useLayoutEffect(() => {
    follow(previousTail.current !== tailId && !!previousTail.current);
    previousTail.current = tailId;
  }, [events, tailId, follow]);
  const lastPrompt=events.findLast(e=>e.kind==="user_message");
  const isEmpty = isEmptyTimelineState(thread, events);

  // Single persistent ResizeObserver (never recreated while scrolling through
  // virtualized turns). Handles content growth while following and compensates
  // height changes above the viewport while detached.
  useLayoutEffect(()=>{
    const view=viewport.current;
    if(!view || isEmpty || typeof ResizeObserver === "undefined")return;
    const observer=new ResizeObserver((entries) => {
      const viewTop = view.getBoundingClientRect().top;
      let compensateDelta = 0;
      for (const entry of entries) {
        const target = entry.target as HTMLElement;
        const tk = target.dataset.turnKey;
        if (!tk) continue;
        const nextH = Math.round(target.offsetHeight);
        if (nextH <= 0) continue;
        const prevH = heightsRef.current[tk];
        heightsRef.current[tk] = nextH;
        if (
          prevH !== undefined &&
          prevH !== nextH &&
          !following.current &&
          !anchorRef.current &&
          target.getBoundingClientRect().bottom <= viewTop + 4
        ) {
          compensateDelta += nextH - prevH;
        }
      }
      if (compensateDelta !== 0 && !following.current) {
        const nextTop = Math.max(0, view.scrollTop + compensateDelta);
        programmaticModeRef.current = "compensate";
        programmaticScrollRef.current = true;
        view.scrollTop = nextTop;
        lastProgrammaticTopRef.current = view.scrollTop;
        prevScrollRef.current = {
          scrollTop: view.scrollTop,
          scrollHeight: view.scrollHeight,
          clientHeight: view.clientHeight,
        };
        requestAnimationFrame(() => {
          if (
            smoothTimerRef.current === null &&
            programmaticModeRef.current === "compensate"
          ) {
            programmaticScrollRef.current = false;
          }
        });
      }
      if (following.current && !scrollbarHeldRef.current && !touchActiveRef.current) {
        follow();
      }
    });
    resizeObserverRef.current = observer;
    observer.observe(view);
    // Expanding files, late images and Markdown layout change the content
    // height without resizing the viewport or adding a new chat event.
    if (contentRef.current) observer.observe(contentRef.current, { box: "border-box" });
    syncObservedTurnNodes(view);
    return ()=>{
      resizeObserverRef.current = null;
      turnNodeMapRef.current.clear();
      observer.disconnect();
    };
  },[isEmpty, follow, syncObservedTurnNodes]);
  const agents=useWorkbenchStore(s=>s.agents);
  const label=agents.find(a=>a.id===thread.provider)?.label;
  const findBar = findOpen && (
    <ThreadFindBar
      zh={zh}
      query={findQuery}
      onQueryChange={setFindQuery}
      matchCount={findMatches.length}
      activeIndex={findIdx}
      onNext={() =>
        setFindIdx((idx) => cycleMatchIndex(idx, findMatches.length, 1))
      }
      onPrev={() =>
        setFindIdx((idx) => cycleMatchIndex(idx, findMatches.length, -1))
      }
      onClose={() => {
        setFindOpen(false);
        setFindQuery("");
      }}
    />
  );
  if (isEmpty) {
    return (
      <div className="empty-chat-pane relative flex min-h-0 flex-1 overflow-hidden">
        {findBar}
        <div className="wb-scroll">
          <section className="wb-start empty-chat">
            <PrismBeam />
            <h1>{roleFor(thread.roleId)?.name ?? label ?? formatProviderLabel(thread.provider, agents)}</h1>
            <p>{thread.roleId
              ? zh ? "选择数据或文档，再描述需要核查的问题。" : "Choose your data and describe what to check."
              : zh ? "输入任务开始会话，或先浏览工作区。" : "Start a conversation or explore your workspace."}</p>
            <WorkspaceTools />
          </section>
        </div>
      </div>
    );
  }

  const waiting = thread.status === "blocked" ||
    permissions.some(p => p.threadId === thread.id && p.status === "pending") ||
    questions.some(q => q.threadId === thread.id && q.status === "pending");
  const liveTurnNum = lastPrompt?.turn ?? thread.turnCount;
  const threadIsLive =
    thread.status === "working" || thread.status === "blocked";

  return (
    <div className="relative flex min-h-0 flex-1 overflow-hidden">
      {findBar}
      <div
        ref={viewport}
        data-timeline-for={thread.id}
        role="region"
        aria-label={zh ? "会话记录，当前第 " + liveTurnNum + " 轮" : "Conversation history, turn " + liveTurnNum}
        tabIndex={0}
        onWheel={(e) => {
          const view = viewport.current;
          if (!view || e.ctrlKey || e.metaKey || e.shiftKey || e.deltaY === 0) return;
          // Ignore sideways trackpad swipes over wide code blocks / tables.
          if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
          if (innerScrollerOwnsDirection(e.target, view, e.deltaY)) return;
          if (e.deltaY < 0) {
            if (view.scrollTop > 0) {
              detachFollow({ setGuard: true });
            }
          } else {
            upwardGuardRef.current = false;
          }
        }}
        onTouchStart={(e) => {
          touchActiveRef.current = true;
          lastTouchYRef.current = e.touches[0]?.clientY ?? null;
        }}
        onTouchMove={(e) => {
          const view = viewport.current;
          const y = e.touches[0]?.clientY;
          if (!view || y === undefined) return;
          if (lastTouchYRef.current !== null) {
            const dy = y - lastTouchYRef.current;
            if (dy > 1 && !innerScrollerOwnsDirection(e.target, view, -1)) {
              if (view.scrollTop > 0) {
                detachFollow({ setGuard: true });
              }
            } else if (dy < -2) {
              upwardGuardRef.current = false;
            }
          }
          lastTouchYRef.current = y;
        }}
        onTouchEnd={() => {
          touchActiveRef.current = false;
          lastTouchYRef.current = null;
        }}
        onTouchCancel={() => {
          touchActiveRef.current = false;
          lastTouchYRef.current = null;
        }}
        onPointerDown={(e) => {
          const view = viewport.current;
          if (!view) return;
          const rect = view.getBoundingClientRect();
          const scrollbarWidth = Math.max(20, view.offsetWidth - view.clientWidth);
          const onScrollbar =
            e.target === view && rect.right - e.clientX <= scrollbarWidth;
          if (onScrollbar && !scrollbarHeldRef.current) {
            const drag = new AbortController();
            const pointerId = e.pointerId;
            dragRef.current = drag;
            scrollbarHeldRef.current = true;
            scrollbarStartTopRef.current = view.scrollTop;
            detachFollow({ setGuard: true });
            const release = (event: Event) => {
              if ("pointerId" in event && event.pointerId !== pointerId) return;
              drag.abort();
              dragRef.current = null;
              scrollbarHeldRef.current = false;
              upwardGuardRef.current = false;
              const cur = viewport.current;
              if (!cur) return;
              const dist = Math.max(0, cur.scrollHeight - cur.clientHeight - cur.scrollTop);
              if (
                dist <= FOLLOW_REARM_THRESHOLD &&
                cur.scrollTop > scrollbarStartTopRef.current + 1
              ) {
                following.current = true;
                setShowJump(false);
                setHasUnreadBelow(false);
              }
            };
            const options = { capture: true, signal: drag.signal };
            window.addEventListener("pointerup", release, options);
            window.addEventListener("pointercancel", release, options);
            window.addEventListener("blur", release, { signal: drag.signal });
          }
        }}
        onKeyDown={(e) => {
          const target = e.target as HTMLElement | null;
          if (target?.closest("input, textarea, select, [contenteditable]")) return;
          if (
            e.key === "PageUp" ||
            e.key === "Home" ||
            e.key === "ArrowUp" ||
            (e.key === " " && e.shiftKey)
          ) {
            const view = viewport.current;
            if (view && view.scrollTop > 0 && !innerScrollerOwnsDirection(e.target, view, -1)) {
              detachFollow({ setGuard: true });
            }
          } else if (
            e.key === "PageDown" ||
            e.key === "End" ||
            e.key === "ArrowDown" ||
            (e.key === " " && !e.shiftKey)
          ) {
            upwardGuardRef.current = false;
          }
        }}
        onScroll={({ currentTarget: view }) => {
          const prev = prevScrollRef.current;
          const outcome = evaluateTimelineScroll({
            scrollHeight: view.scrollHeight,
            clientHeight: view.clientHeight,
            scrollTop: view.scrollTop,
            programmaticScroll: programmaticScrollRef.current,
            programmaticMode: programmaticModeRef.current,
            lastProgrammaticTop: lastProgrammaticTopRef.current,
            prevScrollTop: prev?.scrollTop,
            prevScrollHeight: prev?.scrollHeight,
            prevClientHeight: prev?.clientHeight,
            currentlyFollowing: following.current,
            detachGuardActive:
              upwardGuardRef.current ||
              scrollbarHeldRef.current ||
              (touchActiveRef.current && !following.current),
          });
          prevScrollRef.current = {
            scrollTop: view.scrollTop,
            scrollHeight: view.scrollHeight,
            clientHeight: view.clientHeight,
          };
          const distNow = Math.max(0, view.scrollHeight - view.clientHeight - view.scrollTop);
          if (distNow > FOLLOW_REARM_THRESHOLD && !scrollbarHeldRef.current) {
            upwardGuardRef.current = false;
          }
          if (outcome.ignored) {
            programmaticScrollRef.current = outcome.nextProgrammaticScroll;
            if (outcome.clearUnread) setHasUnreadBelow(false);
            return;
          }
          if (!outcome.nextProgrammaticScroll) cancelSmoothScroll();
          programmaticScrollRef.current = outcome.nextProgrammaticScroll;
          following.current = outcome.nextFollowing;
          setShowJump(outcome.showJumpButton);
          if (outcome.clearUnread) setHasUnreadBelow(false);

          if (isVirtualizedCandidate) {
            const cur = scrollWindowRef.current;
            const shouldSync =
              (!following.current &&
                (cur.pinnedToBottom ||
                  Math.abs(cur.scrollTop - view.scrollTop) > 100 ||
                  (view.scrollTop <= 2 && cur.scrollTop > 2) ||
                  Math.abs(cur.viewportHeight - view.clientHeight) > 40)) ||
              (following.current && !cur.pinnedToBottom);
            if (shouldSync) {
              measureMountedTurns(view, heightsRef.current);
              if (!following.current && !anchorRef.current) {
                anchorRef.current = captureTopAnchor(view);
              }
              const nextWin = {
                scrollTop: view.scrollTop,
                viewportHeight: view.clientHeight,
                pinnedToBottom: following.current,
              };
              scrollWindowRef.current = nextWin;
              setScrollWindow(nextWin);
            }
          }
        }}
        data-virtualized={turnWindow.virtualized ? "true" : "false"}
        data-total-turns={turnGroups.length}
        data-rendered-turns={turnWindow.visibleIndices.length}
        className="thread-events bg-[var(--bg-canvas)] flex-1 overflow-y-auto px-4 py-5 sm:px-6 focus:outline-none"
      >
      <div ref={contentRef} className="mx-auto flex max-w-[760px] flex-col">
        {turnWindow.segments.map((seg) => {
          if (seg.type === "spacer") {
            return (
              <div
                key={seg.key}
                aria-hidden="true"
                style={{ height: `${seg.heightPx}px`, flexShrink: 0 }}
              />
            );
          }
          const group = turnGroups[seg.index];
          const matchForTurn =
            activeMatchEventId && group.eventIds.includes(activeMatchEventId)
              ? activeMatchEventId
              : "";
          return (
            <TurnGroupRow
              key={group.turnKey}
              group={group}
              threadId={thread.id}
              worktreeId={thread.worktreeId}
              provider={thread.provider}
              locale={locale}
              isLiveTurn={threadIsLive && liveTurnNum === group.turn}
              activeMatchEventId={matchForTurn}
              activity={activity}
              turnPlan={plans.get(group.turn)}
              turnCheckpoint={turnCheckpoints.get(group.turn)}
              turnTiming={turnTimings.get(group.turn)}
              turnDuration={turnTimings.get(group.turn)?.durationMs ?? 0}
              decisions={decisions}
              delegationRenderMap={delegationRenderMap}
              expanded={expanded}
              onToggleExpanded={toggleExpanded}
              openFileInEditor={openFileInEditor}
              toggleInspectorTab={toggleInspectorTab}
              setModal={setModal}
            />
          );
        })}

        {/* Active streaming delta */}
        <div className="flex flex-col gap-3.5">
        {thread.status==="working" && !waiting && <LiveStatus threadId={thread.id} startedAt={lastPrompt?.timestamp}/>}
        {thread.status === "working" && !waiting && stalled && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--accent-amber)]/40 bg-[var(--accent-amber)]/10 px-3 py-2 text-[12px] text-[var(--text-primary)]"
          >
            <span className="flex items-center gap-2">
              <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--accent-amber)]" />
              <span>
                {zh
                  ? `已超过 ${stalled.silentSec}s 无输出，可能正在等待隐式输入或网络挂起`
                  : `No output for ${stalled.silentSec}s — agent may be stalled or awaiting input`}
              </span>
            </span>
            {!viewOnly && (
              <div className="flex items-center gap-1.5">
                <Action
                  type="button"
                  onClick={() => void cancelTurn()}
                  className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--accent-rose)]/40 bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--accent-rose)] hover:bg-[var(--bg-hover)]"
                >
                  <Square className="h-2.5 w-2.5 fill-current" />
                  <span>{zh ? "中止" : "Stop"}</span>
                </Action>
              </div>
            )}
          </div>
        )}
        <StreamingMessages waiting={waiting} threadId={thread.id} worktreeId={thread.worktreeId} follow={follow} />
        </div>
      </div>
      </div>
      {showJump && (
        <Action
          type="button"
          onClick={jumpToBottom}
          aria-label={zh ? "回到底部" : "Jump to bottom"}
          className="prism-focus absolute bottom-3 left-1/2 z-20 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-[var(--bg-surface)]/95 px-3 py-1 text-[11.5px] font-medium text-[var(--text-primary)] shadow-md backdrop-blur-xs hover:bg-[var(--bg-hover)]"
        >
          {(hasUnreadBelow || thread.status === "working") && (
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 rounded-full bg-[var(--accent-sky)]"
            />
          )}
          <ArrowDown className="h-3 w-3" />
          <span>
            {hasUnreadBelow
              ? zh
                ? "新消息"
                : "New output"
              : zh
                ? "回到底部"
                : "Jump to bottom"}
          </span>
        </Action>
      )}
      <AssistantSelectionBar containerRef={viewport} threadId={thread.id} />
    </div>
  );
}

function MessageText({text,attachments,threadId,interview}:{text:string;attachments?:ContextAttachment[];threadId:string;interview?:boolean}) {
  const commands=useWorkbenchStore(s=>commandsFor(s,threadId));
  const [preview,show]=useState<string>();
  const legacy=text.match(/^Enter interactive Grill-Me interview mode about: ([\s\S]+?)\.\nAsk ONE focused/);
  if (legacy) text="!grill-me "+legacy[1];
  const lines = useMemo(() => restoreMessage({text, attachments:attachments ?? [], grillMe:interview??/[!/]grill-me/.test(text)},commands).doc!.content!, [text,attachments,commands,interview]);
  const selected = preview && attachments?.find(a=>a.refId===preview);

  const renderInline = (nodes?: import("@tiptap/core").JSONContent[]): ReactNode =>
    nodes?.map((part, i) => {
      if (part.type === "hardBreak") return <br key={i} />;
      const attrs = part.attrs;
      if (part.type === "roverRef" && attrs?.refId) {
        const file = attachments?.find((a) => a.refId === attrs.refId);
        if (file) {
          return (
            <Action
              key={i}
              type="button"
              data-rover-ref={file.type}
              title={file.label}
              onClick={() => {
                if (file.type === "file" && file.path)
                  useWorkbenchStore.getState().openFileInEditor(file.path, undefined, file.sourceId);
                else show((v) => (v === file.refId ? undefined : file.refId));
              }}
            >
              {file.label}
            </Action>
          );
        }
      }
      if (part.type === "roverRef" && attrs) {
        return (
          <span key={i} data-rover-ref={attrs.kind}>
            {attrs.label}
          </span>
        );
      }
      let node: ReactNode = part.text;
      for (const mark of part.marks ?? []) {
        if (mark.type === "bold") node = <strong>{node}</strong>;
        if (mark.type === "italic") node = <em>{node}</em>;
        if (mark.type === "code") node = <code className="sent-inline-code">{node}</code>;
        if (mark.type === "strike") node = <del>{node}</del>;
        if (mark.type === "link" && mark.attrs?.href) {
          const href = String(mark.attrs.href);
          node = (
            <a
              href={href}
              onClick={(e) => {
                e.preventDefault();
                void platform.openExternal(href);
              }}
            >
              {node}
            </a>
          );
        }
      }
      return <span key={i}>{node}</span>;
    });

  const renderBlock = (block: import("@tiptap/core").JSONContent, key: number): ReactNode => {
    switch (block.type) {
      case "heading": {
        const lvl = Math.min(Math.max(Number(block.attrs?.level ?? 2), 1), 6);
        return createElement("h" + lvl, { key }, renderInline(block.content));
      }
      case "bulletList":
        return (
          <ul key={key} className="sent-list">
            {(block.content ?? []).map((li, idx) => renderBlock(li, idx))}
          </ul>
        );
      case "orderedList":
        return (
          <ol key={key} className="sent-list sent-olist">
            {(block.content ?? []).map((li, idx) => renderBlock(li, idx))}
          </ol>
        );
      case "listItem":
        return (
          <li key={key}>
            {(block.content ?? []).map((child, idx) => renderBlock(child, idx))}
          </li>
        );
      case "blockquote":
        return (
          <blockquote key={key} className="sent-quote">
            {(block.content ?? []).map((child, idx) => renderBlock(child, idx))}
          </blockquote>
        );
      case "codeBlock": {
        const codeText = (block.content ?? []).map((c) => c.text ?? "").join("");
        return (
          <pre key={key} className="sent-code-block">
            <code>{codeText}</code>
          </pre>
        );
      }
      default: {
        const inner = renderInline(block.content);
        return (
          <div key={key} className="sent-para">
            {inner && Array.isArray(inner) && inner.length ? inner : <br />}
          </div>
        );
      }
    }
  };

  return (
    <div className="sent-rich whitespace-pre-wrap">
      {lines.map((line, n) => renderBlock(line, n))}
      {selected &&
        (selected.type === "extension" && selected.extension ? (
          <Suspense fallback={<small>{selected.label}</small>}>
            <Outlet key={selected.refId} at="reference" event={selected.extension}><small>{selected.label}</small></Outlet>
          </Suspense>
        ) : selected.type === "image" ? (
          <img
            alt={selected.label}
            src={"data:" + selected.mime + ";base64," + selected.content}
          />
        ) : (
          <pre className="max-h-52 overflow-auto whitespace-pre-wrap">
            {selected.snippet || selected.label}
          </pre>
        ))}
    </div>
  );
}
