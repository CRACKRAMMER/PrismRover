import {roleFor} from "../ui/RolePicker";
import {product as workspaceProduct} from "@/platform/workspaces";
const toolLabel=(tool:string)=>(workspaceProduct.toolLabels as Record<string,string>)[tool.replaceAll("__",".")];
import {Outlet} from "@/platform/Outlet";

import { restoreMessage } from "./PromptExtras";
import { platform } from "@/platform";
import type {ContextAttachment} from "@prism-rover/protocol";
import { Action } from "@/components/ui/Controls";
import { createElement, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowLeftRight,
  ArrowUpRight,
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
  ShieldAlert,
  Sparkles,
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
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

import { PlanCard, PlanLink, conversationPlans, stripQuestionBlock } from "../inspector/PlanPanel";

type Expansion = { open: boolean; toggle: () => void };

import { LiveStatus, MessageActions, ProgressNote, Reply, streamingText } from "./ChatParts";
import { AssistantSelectionBar } from "./AssistantSelectionBar";
import { TimelineMinimap } from "./TimelineMinimap";
import { McpAppFrame } from "./McpAppFrame";
import { ThreadFindBar } from "./ThreadFindBar";
import {
  buildMinimapTicks,
  cycleMatchIndex,
  findTimelineMatches,
} from "./timelineNavigation";

function ToolCallRow({
  callEv,
  resultEv,
  open,
  toggle,
}: {
  callEv: ThreadEvent<"tool_call">;
  resultEv?: ThreadEvent<"tool_result">;
} & Expansion) {
  const openFileInEditor = useWorkbenchStore((s) => s.openFileInEditor);
  const showToast = useWorkbenchStore((s) => s.showToast);
  const openAndRunCommand = useTerminalDrawer((s) => s.openAndRunCommand);
  const [traceMode, setTraceMode] = useState<"output" | "raw">("output");

  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const tool = callEv.payload.toolName;
  const label = zh && toolLabel(tool);
  const names: Record<string, string> = {
    read: "读取文件",
    list: "列出目录",
    search: "搜索",
    exec: "执行命令",
    patch: "编辑文件",
    webSearch: "搜索网页",
  };
  const cleanOutput = resultEv?.payload.output
    ? stripAnsi(resultEv.payload.output)
    : "";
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
    <div className="chat-call">
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 text-[12px]">
        <Action
          type="button"
          aria-expanded={open}
          onClick={toggle}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          {open ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          )}
          {callEv.payload.source === "native" ? (
            <Terminal size={14} className="shrink-0 text-[var(--text-muted)]" />
          ) : (
            <ToolSourceBadge source={callEv.payload.source} />
          )}
          <span className="font-mono-num shrink-0 font-medium text-[var(--text-primary)]">
            {label || (zh ? names[tool] ?? tool : tool)}
          </span>
          <span className="truncate text-[var(--text-secondary)]">
            {label ? tool : callEv.payload.summary === tool ? "" : callEv.payload.summary}
          </span>
        </Action>

        <div className="flex shrink-0 items-center gap-2">
          {callEv.payload.filePath && (
            <Action
              type="button"
              onClick={() => openFileInEditor(callEv.payload.filePath!, callEv.payload.line)}
              className="font-mono-num inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10.5px] text-[var(--accent-sky)] hover:border-[var(--border-strong)]"
            >
              <FileCode2 className="h-3 w-3" />
              <span>
                {callEv.payload.filePath.split("/").pop()}
                {callEv.payload.line ? `:${callEv.payload.line}` : ""}
              </span>
            </Action>
          )}
          {resultEv && (
            <span className="font-mono-num inline-flex items-center gap-1 text-[10.5px] text-[var(--text-muted)]">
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
        <div className="space-y-2 border-t border-[var(--border-subtle)] px-3 py-2.5 text-[11.5px]">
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
                  onClick={() => openAndRunCommand(callEv.payload.command!)}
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
                  {resultEv
                    ? resultEv.payload.ok
                      ? zh
                        ? "已完成"
                        : "Completed"
                      : zh
                        ? "失败"
                        : "Failed"
                    : zh
                      ? "等待结果"
                      : "Waiting for result"}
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
              {(() => {
                const rawRes = resultEv?.payload as
                  | (Record<string, unknown> & {
                      _meta?: { ui?: { resourceUri?: string } };
                      uiHtml?: string;
                    })
                  | undefined;
                const resUri = rawRes?._meta?.ui?.resourceUri;
                const uiHtml = typeof rawRes?.uiHtml === "string" ? rawRes.uiHtml : undefined;
                if (!resUri && !uiHtml) return null;
                return (
                  <McpAppFrame
                    threadId={callEv.threadId}
                    itemId={callEv.payload.callId || callEv.id}
                    server={callEv.payload.source}
                    tool={callEv.payload.toolName}
                    resourceUri={resUri}
                    inlineHtml={uiHtml}
                    turnSeq={callEv.turn}
                  />
                );
              })()}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Compact single-line audit chip in the timeline (pending decisions happen in BottomInteractionDock). */
function PermissionAuditPill({ permission }: { permission: PermissionRequest }) {
  const zh=useWorkbenchStore(s=>s.locale==="zh");
  const title=zh && toolLabel(permission.title) || permission.title;
  const t = useT();
  if (permission.status === "pending") {
    return (
      <div className="flex items-center gap-2 rounded-xl border border-[var(--accent-amber)]/35 bg-[var(--accent-amber)]/8 px-3 py-1.5 text-[12px] text-[var(--accent-amber)]">
        <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate font-medium">
          {t("dock.approval")}: {permission.command || title}
        </span>
      </div>
    );
  }
  const ok = permission.decision !== "deny";
  const label =
    permission.decision === "allow_once"
      ? t("timeline.approvedOnce")
      : permission.decision === "allow_always"
        ? t("timeline.approvedAlways")
        : t("timeline.denied");

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11.5px]">
      <div className="flex min-w-0 items-center gap-2">
        {ok ? (
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--accent-emerald)]" />
        ) : (
          <XCircle className="h-3.5 w-3.5 shrink-0 text-[var(--accent-rose)]" />
        )}
        <span className="truncate text-[var(--text-secondary)]">{title}</span>
        {permission.command && (
          <code className="font-mono-num truncate rounded bg-[var(--bg-code)] px-1.5 py-px text-[11px] text-[var(--text-primary)]">
            {permission.command}
          </code>
        )}
      </div>
      <div className="flex items-center gap-1.5 text-[11px]">
        <span className={ok ? "text-[var(--accent-emerald)]" : "text-[var(--accent-rose)]"}>{label}</span>
        {permission.reason && <span className="text-[var(--text-muted)]">· {permission.reason}</span>}
      </div>
    </div>
  );
}

function QuestionAuditPill({ question }: { question: QuestionRequest }) {
  const t = useT();
  if (question.status === "pending") {
    return (
      <div className="flex items-center gap-2 rounded-xl border border-[var(--accent-violet)]/35 bg-[var(--accent-violet)]/8 px-3 py-1.5 text-[12px] text-[var(--accent-violet)]">
        <Sparkles className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate font-medium">
          {question.title || t("dock.grillMe")}: {question.questions[0]?.prompt}
        </span>
      </div>
    );
  }
  const summary = question.answers
    ? Object.values(question.answers)
        .flat()
        .join(", ")
    : "";
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11.5px]">
      <div className="flex min-w-0 items-center gap-2">
        <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--accent-violet)]" />
        <span className="truncate font-medium text-[var(--text-primary)]">{question.questions[0]?.prompt}</span>
      </div>
      <span className="truncate text-[var(--text-secondary)]">
        {question.status === "cancelled" ? t("dock.skip") : summary}
      </span>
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
        {diff?.files?.map(file=><Action type="button" key={file.path} title={file.path} className="turn-file" onClick={()=>void viewCheckpointDiff(checkpoint,file.path)}>
          <FileCode2 size={15}/><span>{file.path}</span><ChangeCount {...file}/>
        </Action>)}
      </div>}
    </div>
  );
}

function ChangeCount({additions,deletions}:{additions:number;deletions:number}) {
 return <span className="turn-count font-mono-num"><span className="text-[var(--accent-emerald)]">+{additions}</span><span className="text-[var(--accent-rose)]">−{deletions}</span></span>
}

// Read old events without rewriting the database. A cooked PTY can print the
// bracketed-paste delimiters literally, including the injected handoff.
function displayReply(raw:string){
  let text=raw.trim();
  if(/^(?:\^\[|\x1b)\[200~/.test(text)){
    const end=/(?:\^\[|\x1b)\[201~/.exec(text);
    if(!end)return "";
    text=text.slice(end.index+end[0].length).trim();
  }
  if(/^\[Handoff Context\]\s*Handoff from /.test(text)||/^\[Mode: Plan only [^\n]+\]\s*Enter interactive Grill-Me/.test(text))return "";
  if(/(?:\^\[|\x1b)\[200~/.test(text)&&/Handoff instructions:|\[Turn \d+ · Assistant\]|Interview me about this topic/.test(text))return null;
  return stripQuestionBlock(text);
}

const EMPTY_EVENTS: ThreadEvent[] = [];
const EMPTY_DELTAS: Record<string, string> = {};

// Subscribe here so each incoming chunk only renders the live tail of the thread.
function StreamingMessages({ threadId, worktreeId, follow }: { threadId: string; worktreeId: string; follow: () => void }) {
  const t = useT();
  const deltas = useWorkbenchStore((s) => s.streamingDeltas[threadId] ?? EMPTY_DELTAS);
  useLayoutEffect(follow, [deltas, follow]);

  return Object.entries(deltas).map(([id, text]) => {
    if (id.startsWith("call-") || !text) return null;
    const visible = streamingText(text);
    if(!visible.trim())return null;
    return (
      <div key={id} className="streaming-reply space-y-1.5 px-1" aria-busy="true">
        <div className="flex items-center gap-1.5 text-[11px] text-[var(--accent-sky)]">
          <Clock className="h-3 w-3 animate-pulse" />
          <span>{t("timeline.streaming")}</span>
        </div>
        <Reply text={visible} worktreeId={worktreeId}/>
      </div>
    );
  });
}

import {WorkspaceTools} from "./WorkspaceStart";
import {PrismBeam} from "@/components/ui/PrismLogo";

const AT_BOTTOM_THRESHOLD = 24;

export function EventTimeline({ thread }: { thread: Thread }) {
  const t = useT();
  const permissions = useWorkbenchStore(s=>s.permissions);
  const questions = useWorkbenchStore(s=>s.questions);
  const events = useWorkbenchStore((s) => s.threadEvents[thread.id] ?? EMPTY_EVENTS);
  const stalled = useWorkbenchStore((s) => s.stalledThreads[thread.id]);
  const openFileInEditor = useWorkbenchStore((s) => s.openFileInEditor);
  const toggleInspectorTab = useWorkbenchStore((s) => s.toggleInspectorTab);
  const cancelTurn = useWorkbenchStore((s) => s.cancelTurn);
  const handoffToTerminal = useWorkbenchStore((s) => s.handoffToTerminal);
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const setModal = useWorkbenchStore((s) => s.setModal);
  const viewport = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const programmaticScrollRef = useRef(false);
  const lastProgrammaticTopRef = useRef(0);
  const [isAtBottom, setIsAtBottom] = useState(true);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);
  const [expanded, setExpanded] = useState(() => new Set<string>());
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findIdx, setFindIdx] = useState(0);

  const minimapTicks = useMemo(() => buildMinimapTicks(events), [events]);
  const findMatches = useMemo(
    () => (findOpen ? findTimelineMatches(events, findQuery) : []),
    [events, findOpen, findQuery],
  );
  const activeMatchEventId =
    findMatches.length > 0
      ? findMatches[Math.min(findIdx, findMatches.length - 1)]?.eventId ?? ""
      : "";

  const jumpToEvent = useCallback((eventId: string) => {
    const view = viewport.current;
    if (!view || !eventId) return;
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(eventId)
        : eventId.replace(/"/g, '\\"');
    const el = view.querySelector<HTMLElement>(`[data-event-id="${escaped}"]`);
    if (el) {
      following.current = false;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, []);

  useEffect(() => {
    setFindIdx(0);
  }, [findQuery, thread.id]);

  useEffect(() => {
    if (findOpen && activeMatchEventId) {
      jumpToEvent(activeMatchEventId);
    }
  }, [findOpen, activeMatchEventId, jumpToEvent]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
        const activeEl = document.activeElement as HTMLElement | null;
        if (activeEl?.closest(".terminal-drawer, [role='dialog'], .monaco-editor")) {
          return;
        }
        e.preventDefault();
        setFindOpen(true);
      }
    };
    const onOpenFind = () => setFindOpen(true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("rover-find-in-thread", onOpenFind);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("rover-find-in-thread", onOpenFind);
    };
  }, []);
  function expansion(id: string): Expansion {
    return {
      open: expanded.has(id),
      toggle: () => setExpanded(previous => {
        const next = new Set(previous);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
    };
  }

  // One audit entry per decision, including after a history reload.
  const decisions = useMemo(() => {
    const approvals = new Map(permissions.map((p) => [p.id, p]));
    const answers = new Map(questions.map((q) => [q.id, q]));
    const requested = new Set<string>();
    for (const e of events) {
      if (e.kind === "permission_requested") requested.add("p:" + e.payload.permission.id);
      if (e.kind === "question_requested") requested.add("q:" + e.payload.question.id);
      if (e.kind === "permission_resolved") approvals.set(e.payload.permission.id, e.payload.permission);
      if (e.kind === "question_resolved") answers.set(e.payload.question.id, e.payload.question);
    }
    return { approvals, answers, requested };
  }, [events, permissions, questions]);

  const toolResults = useMemo(() => {
    const map = new Map<string, ThreadEvent<"tool_result">>();
    for (const e of events) {
      if (e.kind === "tool_result") map.set(e.payload.callId, e);
    }
    return map;
  }, [events]);

  const plans=useMemo(()=>conversationPlans(events),[events]);
  const turnCheckpoints = useMemo(() => {
    const map = new Map<number, Checkpoint>();
    for (const e of events) {
      if (e.kind === "checkpoint") map.set(e.turn, e.payload.checkpoint);
    }
    return map;
  }, [events]);

  const turnDurations = useMemo(() => {
    const map = new Map<number, number>();
    for (const e of events) {
      if (e.kind === "assistant_message" && e.payload.durationMs) {
        map.set(e.turn, e.payload.durationMs);
      } else if (e.kind === "tool_result" && e.payload.durationMs) {
        map.set(e.turn, (map.get(e.turn) ?? 0) + e.payload.durationMs);
      } else if (e.kind === "reasoning" && e.payload.durationMs) {
        map.set(e.turn, (map.get(e.turn) ?? 0) + e.payload.durationMs);
      }
    }
    return map;
  }, [events]);

  const formatWorked = (ms: number) => {
    if (!ms || ms < 1000) return ms > 0 ? `${ms}ms` : "";
    const secs = Math.round(ms / 1000);
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return m > 0 ? `${m}m ${s}s` : `${s}s`;
  };

  const activity=useMemo(()=>{
    const groups=new Map<number,ThreadEvent<"tool_call"|"reasoning">[]>();
    for(const e of events){
      if(e.kind!=="tool_call"&&e.kind!=="reasoning")continue;
      if(e.kind==="reasoning"&&e.payload.phase==="plan")continue;
      const group=groups.get(e.turn)??[];
      group.push(e);groups.set(e.turn,group);
    }
    return groups;
  },[events]);

  // A stream can grow without changing the number of messages. Follow new
  // content only if the reader was near the end before the update (HiDPI safe).
  const follow = useCallback(() => {
    const view = viewport.current;
    if (!view) return;
    if (following.current) {
      programmaticScrollRef.current = true;
      view.scrollTop = view.scrollHeight;
      lastProgrammaticTopRef.current = view.scrollTop;
      requestAnimationFrame(() => {
        programmaticScrollRef.current = false;
      });
    } else if (view.scrollHeight - view.clientHeight - view.scrollTop > AT_BOTTOM_THRESHOLD) {
      setHasUnreadBelow(true);
    }
  }, []);
  const jumpToBottom = useCallback(() => {
    const view = viewport.current;
    if (!view) return;
    following.current = true;
    setIsAtBottom(true);
    setHasUnreadBelow(false);
    programmaticScrollRef.current = true;
    lastProgrammaticTopRef.current = Math.max(0, view.scrollHeight - view.clientHeight);
    view.scrollTo({ top: view.scrollHeight, behavior: "smooth" });
    window.setTimeout(() => {
      programmaticScrollRef.current = false;
    }, 260);
  }, []);
  useLayoutEffect(follow, [events, follow]);
  const lastPrompt=events.findLast(e=>e.kind==="user_message");
  useLayoutEffect(()=>{
    const view=viewport.current;
    if(!view)return;
    const observer=new ResizeObserver(follow);
    observer.observe(view);
    // Expanding files, late images and Markdown layout change the content
    // height without resizing the viewport or adding a new chat event.
    if (view.firstElementChild) observer.observe(view.firstElementChild, { box: "border-box" });
    return ()=>observer.disconnect();
  },[!!lastPrompt,follow]);
  const zh=useWorkbenchStore(s=>s.locale==="zh");
  const label=useWorkbenchStore(s=>s.agents.find(a=>a.id===thread.provider)?.label);
  if (!thread.turnCount && thread.status==="idle" && events.every(e=>e.kind==="handoff" || (e.kind==="system" && e.payload.message.startsWith("Thread created")))){
    return <div className="wb-scroll"><section className="wb-start empty-chat">
      <PrismBeam/>
      <h1>{roleFor(thread.roleId)?.name??label??thread.provider}</h1>
      <p>{thread.roleId ? (zh?"选择数据或文档，再描述需要核查的问题。":"Choose your data and describe what to check.") : zh?"输入任务开始会话，或先浏览工作区。":"Start a conversation or explore your workspace."}</p>
      <WorkspaceTools/>
    </section></div>
  }

  const matchRing = (id: string) =>
    activeMatchEventId === id
      ? "rounded-xl ring-1 ring-[var(--accent-sky)] ring-offset-2 ring-offset-[var(--bg-canvas)]"
      : "";

  return (
    <div className="relative flex min-h-0 flex-1 overflow-hidden">
      {findOpen && (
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
      )}
      <div
        ref={viewport}
        onScroll={({ currentTarget: view }) => {
          const dist = view.scrollHeight - view.clientHeight - view.scrollTop;
          const atBottom = dist <= AT_BOTTOM_THRESHOLD;
          // Never ignore an authentic upward user scroll even during the same rAF as follow().
          if (
            programmaticScrollRef.current &&
            (atBottom || view.scrollTop >= lastProgrammaticTopRef.current - 2)
          ) {
            return;
          }
          programmaticScrollRef.current = false;
          following.current = atBottom;
          setIsAtBottom(atBottom);
          if (atBottom) setHasUnreadBelow(false);
        }}
        className="thread-events bg-[var(--bg-canvas)] flex-1 overflow-y-auto px-4 py-5 sm:px-6"
      >
      <div className="mx-auto flex max-w-[760px] flex-col gap-3.5">
        {events.map((ev) => {
          switch (ev.kind) {
            case "user_message":
              return (
                <div key={ev.id} data-event-id={ev.id} className={`sent-prompt flex flex-col items-end ${matchRing(ev.id)}`}>
                  {ev.payload.triggerProvenance && (
                    <div className="mb-1 flex w-full items-center gap-1.5 px-1 text-[11px] text-[var(--text-muted)]">
                      <Zap className="h-3 w-3 text-[var(--accent-sky)]" />
                      <span className="truncate">{ev.payload.triggerProvenance}</span>
                    </div>
                  )}
                  <div className="max-w-[85%] rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-4 py-2.5 text-[13.5px] text-[var(--text-primary)]">
                    {ev.payload.attachments && ev.payload.attachments.some(a=>!a.refId) && (
                      <div className="mb-1.5 flex flex-wrap gap-1.5">
                        {ev.payload.attachments.filter(a=>!a.refId).map((att, idx) => (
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
                    <MessageText text={ev.payload.text} attachments={ev.payload.attachments}/>
                  </div>
                  <MessageActions text={ev.payload.text} prompt={ev} threadId={thread.id}/>
                </div>
              );

            case "reasoning":
            case "tool_call": {
              if(ev.kind==="reasoning"&&ev.payload.phase==="plan"){
                const plan=plans.get(ev.turn);
                return plan?.bodyId===ev.id && !plan.steps ? <PlanLink key={ev.id} plan={plan}/> : null;
              }
              const items=activity.get(ev.turn)!;
              if(items[0]!==ev)return null;
              const live=(lastPrompt?.turn??thread.turnCount)===ev.turn && (thread.status==="working" || thread.status==="blocked");
              const tools=items.filter(e=>e.kind==="tool_call");
              const failed=tools.some(e=>toolResults.get(e.payload.callId)?.payload.ok===false);
              const group=expansion("turn:"+ev.turn);
              const compact=items.length>1&&!live;
              const cp = turnCheckpoints.get(ev.turn);
              const workedStr = formatWorked(turnDurations.get(ev.turn) ?? 0);
              return <section className={`chat-process ${matchRing(ev.id)}`} key={ev.id} data-event-id={ev.id}>
                {compact&&<Action className="process-summary" type="button" aria-expanded={group.open} onClick={group.toggle}>
                  <ListChecks size={15}/>
                  <span>
                    {workedStr
                      ? (zh ? `已运行 ${workedStr}` : `Worked for ${workedStr}`)
                      : (zh ? "执行过程" : "Activity")}
                  </span>
                  {tools.length>0&&<span className="font-mono-num">· {zh?tools.length+" 次工具":tools.length+" tools"}</span>}
                  {cp && cp.filesChanged > 0 && (
                    <span className="font-mono-num">
                      · {zh ? `${cp.filesChanged} 个文件` : `${cp.filesChanged} files`} · <span className="text-[var(--accent-emerald)]">+{cp.additions}</span> <span className="text-[var(--accent-rose)]">−{cp.deletions}</span>
                    </span>
                  )}
                  {failed&&<AlertCircle size={14} className="text-[var(--accent-rose)]"/>}
                  {group.open?<ChevronDown size={14}/>:<ChevronRight size={14}/>}
                </Action>}
                {(!compact||group.open)&&<div className="process-steps">{items.map(item=>item.kind==="reasoning"?
                  <ProgressNote key={item.id} ev={item}/>:
                  <ToolCallRow key={item.id} {...expansion(item.id)} callEv={item} resultEv={toolResults.get(item.payload.callId)}/>
                )}</div>}
              </section>
            }

            case "plan":
              if(plans.get(ev.turn)?.steps!==ev)return null;
              return <div key={ev.id} className="wrap-anywhere">
                <PlanCard ev={ev} />
                <PlanLink plan={plans.get(ev.turn)}/>
              </div>;

            case "tool_result":
              return <Outlet at="chat" event={ev} key={ev.id}/>;

            case "permission_requested":
              return <PermissionAuditPill key={ev.id} permission={decisions.approvals.get(ev.payload.permission.id) ?? ev.payload.permission} />;

            case "permission_resolved":
              return decisions.requested.has("p:" + ev.payload.permission.id)
                ? null
                : <PermissionAuditPill key={ev.id} permission={ev.payload.permission} />;

            case "question_requested":
              return <QuestionAuditPill key={ev.id} question={decisions.answers.get(ev.payload.question.id) ?? ev.payload.question} />;

            case "question_resolved":
              if (decisions.requested.has("q:" + ev.payload.question.id)) return null;
              return <QuestionAuditPill key={ev.id} question={ev.payload.question} />;

            case "assistant_message": {
              const cleanText = displayReply(ev.payload.text);
              if(cleanText===null)return <p className="wb-note" key={ev.id}>{zh?"已隐藏旧版终端的混合回显":"Legacy terminal redraws hidden"}</p>;
              if (!cleanText) return null;
              if(/─{12,}/.test(cleanText)&&/Waiting\s*for\s*startup|prover-question|EnterinteractiveGrill/i.test(cleanText))return <details key={ev.id} className="wb-note"><summary>{zh?"旧版终端回显":"Legacy terminal echo"}</summary><pre className="whitespace-pre-wrap">{cleanText}</pre></details>;
              return (
                <div key={ev.id} data-event-id={ev.id} className={`space-y-1.5 px-1 ${matchRing(ev.id)}`}>
                  <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
                    <div className="flex items-center gap-2">
                      <ProviderBadge provider={thread.provider} />
                      {ev.payload.model && <span className="font-mono-num">{ev.payload.model}</span>}
                    </div>
                    {(ev.payload.inputTokens || ev.payload.outputTokens) && (
                      <span className="font-mono-num text-[10.5px]">
                        {ev.payload.inputTokens ?? 0} in / {ev.payload.outputTokens ?? 0} out
                        {ev.payload.estimatedCostUSD!==undefined&&" · ≈ $"+ev.payload.estimatedCostUSD.toFixed(4)}
                      </span>
                    )}
                  </div>
                  <Reply text={cleanText} worktreeId={thread.worktreeId}/>
                  {ev.payload.isPlan && plans.get(ev.turn)?.bodyId===ev.id && !plans.get(ev.turn)?.steps && <PlanLink plan={plans.get(ev.turn)}/>}
                  <MessageActions text={cleanText} threadId={thread.id} reply={ev}/>
                </div>
              );
            }

            case "checkpoint": {
              const cp = ev.payload?.checkpoint ?? (ev.payload as unknown as Checkpoint | undefined);
              return cp && cp.filesChanged > 0 ? <TurnChanges key={ev.id} checkpoint={cp} /> : null;
            }

            case "handoff":
              if(ev.payload.fromProvider===ev.payload.toProvider) return <p key={ev.id} className="wb-note text-center">{zh?"模型已切换至":"Model changed to"} {ev.payload.toModel||(zh?"默认":"default")}</p>;
              return (
                <div
                  key={ev.id}
                  className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-3 py-2 text-[12px]"
                >
                  <ArrowLeftRight className="h-3.5 w-3.5 text-[var(--accent-violet)]" />
                  <span className="font-medium text-[var(--text-primary)]">{t("timeline.handoffBadge")}</span>
                  <ProviderBadge provider={ev.payload.fromProvider} />
                  <span className="text-[var(--text-muted)]">→</span>
                  <ProviderBadge provider={ev.payload.toProvider} />
                  {ev.payload.summary && (
                    <span className="truncate text-[11.5px] text-[var(--text-secondary)]">· {ev.payload.summary}</span>
                  )}
                </div>
              );

            case "context_compacted": {
              const exp = expansion("cmp:" + ev.id);
              return (
                <div
                  key={ev.id}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[11.5px]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Action
                      type="button"
                      aria-expanded={exp.open}
                      onClick={exp.toggle}
                      className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]"
                    >
                      <Layers className="h-3.5 w-3.5 text-[var(--accent-sky)]" />
                      <span>{zh ? "上下文已压缩" : "Context compacted"}</span>
                      <Tag color="primary">{ev.payload.strategy}</Tag>
                      {exp.open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                    </Action>
                    <span className="font-mono-num text-[11px] text-[var(--text-muted)]">
                      {ev.payload.beforeTokens} → {ev.payload.afterTokens} tokens
                    </span>
                  </div>
                  {exp.open && ev.payload.summaryMarkdown && (
                    <pre className="font-mono-num mt-2 max-h-48 overflow-auto rounded-lg bg-[var(--bg-code)] p-2 text-[11px] whitespace-pre-wrap text-[var(--text-secondary)]">
                      {ev.payload.summaryMarkdown}
                    </pre>
                  )}
                </div>
              );
            }

            case "context_rebuilt":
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
              return (
                <div
                  key={ev.id}
                  className="rounded-xl border border-[var(--accent-rose)]/40 bg-[var(--accent-rose)]/8 px-3.5 py-2.5 text-[12px]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 font-semibold text-[var(--accent-rose)]">
                      <AlertCircle className="h-4 w-4 shrink-0" />
                      <span>{zh ? "验证门禁未通过" : "Verification gates failed"}</span>
                    </span>
                    {ev.payload.suggestedPrompt && (
                      <Action
                        type="button"
                        onClick={() => void useWorkbenchStore.getState().sendPrompt(ev.payload.suggestedPrompt!, "execute")}
                        className="rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11px] font-medium text-[var(--btn-primary-fg)]"
                      >
                        {zh ? "一键让 Agent 修复" : "Auto-Fix with Agent"}
                      </Action>
                    )}
                  </div>
                  <div className="mt-1.5 space-y-1">
                    {ev.payload.report.checks.map((c, idx) => (
                      <div key={idx} className="font-mono-num flex items-center justify-between text-[11px]">
                        <span className={c.passed ? "text-[var(--accent-emerald)]" : "text-[var(--accent-rose)]"}>
                          {c.passed ? "✓" : "✗"} {c.name}
                        </span>
                        <span className="text-[var(--text-muted)]">{c.durationMs}ms</span>
                      </div>
                    ))}
                  </div>
                </div>
              );

            case "error":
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
                          <div className="font-semibold text-[var(--accent-amber)]">{t("timeline.quotaTitle")}</div>
                        )}
                        <p className="whitespace-pre-wrap">{ev.payload.message}</p>
                        {ev.payload.quotaExhausted && (
                          <p className="mt-1 text-[11.5px] text-[var(--text-secondary)]">{t("timeline.quotaHint")}</p>
                        )}
                        {ev.payload.quotaExhausted &&
                          Array.isArray((ev.payload as unknown as { manualAlternatives?: Array<{ id: string; name: string; driver: string }> }).manualAlternatives) &&
                          (ev.payload as unknown as { manualAlternatives: Array<{ id: string; name: string; driver: string }> }).manualAlternatives.length > 0 && (
                            <div className="mt-2 flex flex-wrap items-center gap-1.5">
                              <span className="text-[11px] text-[var(--text-muted)]">
                                {zh ? "手动切换到备用隔离环境:" : "Switch to backup environment:"}
                              </span>
                              {(ev.payload as unknown as { manualAlternatives: Array<{ id: string; name: string; driver: string }> }).manualAlternatives.map((alt) => (
                                <Action
                                  key={alt.id}
                                  type="button"
                                  onClick={() =>
                                    void useWorkbenchStore
                                      .getState()
                                      .handoffThread(
                                        thread.id,
                                        alt.driver as Parameters<ReturnType<typeof useWorkbenchStore.getState>["handoffThread"]>[1],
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
              const sysMsg = typeof ev.payload?.message === "string" ? ev.payload.message : "";
              if (!sysMsg || sysMsg.startsWith("Thread created (")) return null;
              return (
                <div key={ev.id} className="flex items-center gap-2 px-1 text-[11.5px] text-[var(--text-muted)]">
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
                    {zh ? `暂不支持的事件类型: ${kind}` : `Unsupported event: ${kind}`}
                  </span>
                </div>
              );
            }
          }
        })}

        {/* Active streaming delta */}
        {thread.status==="working"&&<LiveStatus threadId={thread.id}/>}
        {thread.status === "working" && stalled && (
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
                {["codex", "claude_code", "opencode", "gemini_cli", "gemini"].includes(
                  thread.provider,
                ) && (
                  <Action
                    type="button"
                    onClick={() => void handoffToTerminal(thread.id)}
                    className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <ArrowUpRight className="h-3 w-3" />
                    <span>{zh ? "终端接续" : "CLI Terminal"}</span>
                  </Action>
                )}
              </div>
            )}
          </div>
        )}
        <StreamingMessages threadId={thread.id} worktreeId={thread.worktreeId} follow={follow} />
      </div>
      </div>
      {!isAtBottom && (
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
      <TimelineMinimap
        ticks={minimapTicks}
        viewportRef={viewport}
        onJump={jumpToEvent}
      />
    </div>
  );
}

function MessageText({text,attachments}:{text:string;attachments?:ContextAttachment[]}) {
  const [preview,show]=useState<string>();
  const legacy=text.match(/^Enter interactive Grill-Me interview mode about: ([\s\S]+?)\.\nAsk ONE focused/);
  if (legacy) text="!grill-me "+legacy[1];
  const lines = useMemo(() => restoreMessage({text, attachments:attachments ?? [], grillMe:/[!/]grill-me/.test(text)}).doc!.content!, [text,attachments]);
  const selected = preview && attachments?.find(a=>a.refId===preview);
  return <div className="whitespace-pre-wrap leading-relaxed">{lines.map((line,n) => {
    const content = line.content?.map((part,i) => {
      const attrs = part.attrs;
      if (attrs?.refId) {
        const file = attachments?.find(a=>a.refId===attrs.refId);
        if (file) return <Action key={i} type="button" data-rover-ref={file.type} title={file.label}
          onClick={()=>{
            if(file.type==="file"&&file.path)useWorkbenchStore.getState().openFileInEditor(file.path,undefined,file.sourceId);
            else show(v=>v===file.refId?undefined:file.refId)
          }}>{file.label}</Action>;
      }
      if (attrs) return <span key={i} data-rover-ref={attrs.kind}>{attrs.label}</span>;
      let node: ReactNode = part.text?.split(/(\/[a-zA-Z][\w.:-]*)(?=\s|$)/g).map((piece,index,parts) =>
        index%2===0||/[^\s\p{Script=Han}]$/u.test(parts[index-1]??"") ? piece :
          <span key={index} data-rover-ref="skill">{piece.slice(1)}</span>
      );
      for(const mark of part.marks ?? []) {
        if(mark.type==="bold") node=<strong>{node}</strong>;
        if(mark.type==="italic") node=<em>{node}</em>;
        if(mark.type==="link") {
          const href = mark.attrs!.href;
          node=<a href={href} onClick={e=>{e.preventDefault();void platform.openExternal(href)}}>{node}</a>;
        }
      }
      return <span key={i}>{node}</span>;
    });
    return createElement(line.type==="heading" ? "h"+line.attrs!.level : "div",{key:n},content?.length ? content : <br/>);
  })}{selected && (selected.type==="image" ? <img alt={selected.label} src={"data:"+selected.mime+";base64,"+selected.content}/> :
    <pre className="max-h-52 overflow-auto whitespace-pre-wrap">{selected.snippet||selected.label}</pre>)}</div>;
}
