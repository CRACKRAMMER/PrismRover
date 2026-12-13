import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowLeftRight,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  FileCode2,
  GitCommitHorizontal,
  ListChecks,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Terminal,
  Wrench,
  XCircle,
} from "lucide-react";
import type {
  Checkpoint,
  PermissionRequest,
  QuestionRequest,
  Thread,
  ThreadEvent,
} from "@prism-rover/protocol";
import { ProviderBadge, ToolSourceBadge } from "@/components/ui/Badges";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

const PROVER_QUESTION_FENCE = /```prover-question[\s\S]*?```/g;

function stripQuestionBlock(text: string): string {
  return text.replace(PROVER_QUESTION_FENCE, "").trim();
}

function ReasoningBlock({ ev }: { ev: ThreadEvent<"reasoning"> }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const secs = (ev.payload.durationMs / 1000).toFixed(1);
  return (
    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
      >
        <div className="flex min-w-0 items-center gap-2">
          {open ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
          <Brain className="h-3.5 w-3.5 shrink-0 text-[var(--accent-violet)]" />
          <span className="truncate font-medium">
            {t("timeline.reasoning")} · {ev.payload.summary}
          </span>
        </div>
        <span className="font-mono-num shrink-0 text-[11px] text-[var(--text-muted)]">{secs}s</span>
      </button>
      {open && (
        <div className="border-t border-[var(--border-subtle)] px-3.5 py-2.5 text-[12px] whitespace-pre-wrap text-[var(--text-secondary)]">
          {ev.payload.content}
        </div>
      )}
    </div>
  );
}

function PlanCard({ ev }: { ev: ThreadEvent<"plan"> }) {
  return (
    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-3">
      <div className="mb-2 flex items-center gap-2 text-[12px] font-semibold text-[var(--text-primary)]">
        <ListChecks className="h-3.5 w-3.5 text-[var(--accent-sky)]" />
        <span>{ev.payload.title}</span>
      </div>
      <ul className="space-y-1.5">
        {ev.payload.steps.map((step) => (
          <li key={step.id} className="flex items-center gap-2 text-[12.5px]">
            {step.status === "done" ? (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--accent-emerald)]" />
            ) : step.status === "in_progress" ? (
              <span className="dot-working h-2.5 w-2.5 shrink-0 rounded-full" />
            ) : (
              <span className="h-2.5 w-2.5 shrink-0 rounded-full border border-[var(--border-strong)]" />
            )}
            <span
              className={
                step.status === "done"
                  ? "text-[var(--text-muted)] line-through"
                  : step.status === "in_progress"
                    ? "font-medium text-[var(--text-primary)]"
                    : "text-[var(--text-secondary)]"
              }
            >
              {step.title}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ToolCallRow({
  callEv,
  resultEv,
}: {
  callEv: ThreadEvent<"tool_call">;
  resultEv?: ThreadEvent<"tool_result">;
}) {
  const openFileInEditor = useWorkbenchStore((s) => s.openFileInEditor);
  const [open, setOpen] = useState(false);

  return (
    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 text-[12px]">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          {open ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          )}
          <ToolSourceBadge source={callEv.payload.source} />
          <span className="font-mono-num shrink-0 font-medium text-[var(--text-primary)]">{callEv.payload.toolName}</span>
          <span className="truncate text-[var(--text-secondary)]">{callEv.payload.summary}</span>
        </button>

        <div className="flex shrink-0 items-center gap-2">
          {callEv.payload.filePath && (
            <button
              type="button"
              onClick={() => openFileInEditor(callEv.payload.filePath!, callEv.payload.line)}
              className="font-mono-num inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10.5px] text-[var(--accent-sky)] hover:border-[var(--border-strong)]"
            >
              <FileCode2 className="h-3 w-3" />
              <span>
                {callEv.payload.filePath.split("/").pop()}
                {callEv.payload.line ? `:${callEv.payload.line}` : ""}
              </span>
            </button>
          )}
          {resultEv && (
            <span className="font-mono-num inline-flex items-center gap-1 text-[10.5px] text-[var(--text-muted)]">
              {resultEv.payload.ok ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-[var(--accent-emerald)]" />
              ) : (
                <XCircle className="h-3.5 w-3.5 text-[var(--accent-rose)]" />
              )}
              {resultEv.payload.durationMs !== undefined && <span>{resultEv.payload.durationMs}ms</span>}
            </span>
          )}
        </div>
      </div>

      {open && (
        <div className="space-y-2 border-t border-[var(--border-subtle)] px-3 py-2.5 text-[11.5px]">
          {callEv.payload.command && (
            <div className="font-mono-num flex items-center gap-1.5 rounded-lg bg-[var(--bg-code)] px-2.5 py-1.5 text-[var(--text-primary)]">
              <Terminal className="h-3 w-3 text-[var(--text-muted)]" />
              <span>$ {callEv.payload.command}</span>
            </div>
          )}
          {resultEv && (
            <pre className="font-mono-num max-h-52 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-2.5 text-[11px] whitespace-pre-wrap text-[var(--text-secondary)]">
              {resultEv.payload.output}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

/** Compact single-line audit chip in the timeline (pending decisions happen in BottomInteractionDock). */
function PermissionAuditPill({ permission }: { permission: PermissionRequest }) {
  const t = useT();
  if (permission.status === "pending") {
    return (
      <div className="flex items-center gap-2 rounded-xl border border-[var(--accent-amber)]/35 bg-[var(--accent-amber)]/8 px-3 py-1.5 text-[12px] text-[var(--accent-amber)]">
        <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate font-medium">
          {t("dock.approval")}: {permission.command || permission.title}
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
        <span className="truncate text-[var(--text-secondary)]">{permission.title}</span>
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

function CheckpointDivider({ checkpoint, threadId }: { checkpoint: Checkpoint; threadId: string }) {
  const t = useT();
  const viewCheckpointDiff = useWorkbenchStore((s) => s.viewCheckpointDiff);
  const rollbackCheckpoint = useWorkbenchStore((s) => s.rollbackCheckpoint);
  const [confirming, setConfirming] = useState(false);

  return (
    <div className="my-1">
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-dashed border-[var(--border-strong)] bg-[var(--bg-elevated)]/40 px-3 py-1.5 text-[11px]">
        <GitCommitHorizontal className="h-3.5 w-3.5 shrink-0 text-[var(--accent-sky)]" />
        <span className="font-mono-num font-medium text-[var(--text-primary)]">
          {t("timeline.checkpoint")} #{checkpoint.turn}
        </span>
        <span className="truncate text-[var(--text-secondary)]">{checkpoint.summary}</span>
        <span className="font-mono-num text-[10.5px]">
          <span className="text-[var(--accent-emerald)]">+{checkpoint.additions}</span>{" "}
          <span className="text-[var(--accent-rose)]">-{checkpoint.deletions}</span>
        </span>
        <div className="ml-auto flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => void viewCheckpointDiff(checkpoint)}
            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {t("timeline.viewTurnDiff")}
          </button>
          {confirming ? (
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  setConfirming(false);
                  void rollbackCheckpoint(threadId, checkpoint.id);
                }}
                className="rounded-lg bg-[var(--accent-amber)] px-2 py-0.5 text-[11px] font-medium text-white"
              >
                {t("timeline.rollbackConfirmAction")}
              </button>
              <button
                type="button"
                onClick={() => setConfirming(false)}
                className="rounded-lg px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                {t("modal.cancel")}
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirming(true)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent-amber)]/50 hover:text-[var(--accent-amber)]"
            >
              <RotateCcw className="h-3 w-3" />
              <span>{t("timeline.rollback")}</span>
            </button>
          )}
        </div>
      </div>
      {confirming && (
        <p className="mt-1 px-2 text-[11px] text-[var(--accent-amber)]">{t("timeline.rollbackConfirmBody")}</p>
      )}
    </div>
  );
}

const EMPTY_EVENTS: ThreadEvent[] = [];
const EMPTY_DELTAS: Record<string, string> = {};

export function EventTimeline({ thread }: { thread: Thread }) {
  const t = useT();
  const events = useWorkbenchStore((s) => s.threadEvents[thread.id] ?? EMPTY_EVENTS);
  const deltas = useWorkbenchStore((s) => s.streamingDeltas[thread.id] ?? EMPTY_DELTAS);
  const openFileInEditor = useWorkbenchStore((s) => s.openFileInEditor);
  const toggleInspectorTab = useWorkbenchStore((s) => s.toggleInspectorTab);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const bottomRef = useRef<HTMLDivElement>(null);

  const toolResults = useMemo(() => {
    const map = new Map<string, ThreadEvent<"tool_result">>();
    for (const e of events) {
      if (e.kind === "tool_result") map.set(e.payload.callId, e);
    }
    return map;
  }, [events]);

  const liveMessages = useMemo(
    () => Object.entries(deltas).filter(([k, v]) => !k.startsWith("call-") && v.length > 0),
    [deltas],
  );

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [events.length, liveMessages.length]);

  return (
    <div className="flex-1 overflow-y-auto px-4 py-5 sm:px-6">
      <div className="mx-auto flex max-w-3xl flex-col gap-3.5">
        {events.map((ev) => {
          switch (ev.kind) {
            case "user_message":
              return (
                <div key={ev.id} className="flex justify-end">
                  <div className="max-w-[85%] rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-4 py-2.5 text-[13.5px] text-[var(--text-primary)]">
                    {ev.payload.attachments && ev.payload.attachments.length > 0 && (
                      <div className="mb-1.5 flex flex-wrap gap-1.5">
                        {ev.payload.attachments.map((att, idx) => (
                          <button
                            key={idx}
                            type="button"
                            onClick={() => {
                              if (att.type === "file" && att.path) openFileInEditor(att.path, att.lineStart);
                              else if (att.type === "terminal") toggleInspectorTab("pty");
                            }}
                            className="font-mono-num inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[11px] text-[var(--accent-sky)]"
                          >
                            <span>@{att.type === "file" ? att.path ?? att.label : att.label}</span>
                          </button>
                        ))}
                      </div>
                    )}
                    <p className="whitespace-pre-wrap leading-relaxed">{ev.payload.text}</p>
                  </div>
                </div>
              );

            case "reasoning":
              return <ReasoningBlock key={ev.id} ev={ev} />;

            case "plan":
              return <PlanCard key={ev.id} ev={ev} />;

            case "tool_call":
              return <ToolCallRow key={ev.id} callEv={ev} resultEv={toolResults.get(ev.payload.callId)} />;

            case "tool_result":
              return null;

            case "permission_requested":
              return <PermissionAuditPill key={ev.id} permission={ev.payload.permission} />;

            case "permission_resolved":
              return null;

            case "question_requested":
              return <QuestionAuditPill key={ev.id} question={ev.payload.question} />;

            case "question_resolved":
              return <QuestionAuditPill key={ev.id} question={ev.payload.question} />;

            case "assistant_message": {
              const cleanText = stripQuestionBlock(ev.payload.text);
              if (!cleanText) return null;
              return (
                <div key={ev.id} className="space-y-1.5 px-1">
                  <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
                    <div className="flex items-center gap-2">
                      <ProviderBadge provider={thread.provider} />
                      {ev.payload.model && <span className="font-mono-num">{ev.payload.model}</span>}
                    </div>
                    {(ev.payload.inputTokens || ev.payload.outputTokens) && (
                      <span className="font-mono-num text-[10.5px]">
                        {ev.payload.inputTokens ?? 0} in / {ev.payload.outputTokens ?? 0} out
                      </span>
                    )}
                  </div>
                  <div className="text-[13.5px] leading-relaxed whitespace-pre-wrap text-[var(--text-primary)]">
                    {cleanText}
                  </div>
                </div>
              );
            }

            case "checkpoint":
              return <CheckpointDivider key={ev.id} checkpoint={ev.payload.checkpoint} threadId={thread.id} />;

            case "handoff":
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

            case "error":
              return (
                <div
                  key={ev.id}
                  className={`rounded-xl border px-3.5 py-2.5 text-[12.5px] ${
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
                      </div>
                    </div>
                    {ev.payload.quotaExhausted && (
                      <button
                        type="button"
                        onClick={() => setModal("handoffOpen", true)}
                        className="prism-focus shrink-0 rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--btn-primary-fg)]"
                      >
                        {t("thread.handoff")}
                      </button>
                    )}
                  </div>
                </div>
              );

            case "system":
              return (
                <div key={ev.id} className="flex items-center gap-2 px-1 text-[11.5px] text-[var(--text-muted)]">
                  <Wrench className="h-3 w-3 shrink-0" />
                  <span>{ev.payload.message}</span>
                </div>
              );

            default:
              return null;
          }
        })}

        {/* Active streaming delta */}
        {liveMessages.map(([id, text]) => (
          <div key={id} className="space-y-1 px-1">
            <div className="flex items-center gap-1.5 text-[11px] text-[var(--accent-sky)]">
              <Clock className="h-3 w-3 animate-pulse" />
              <span>{t("timeline.streaming")}</span>
            </div>
            <div className="text-[13.5px] leading-relaxed whitespace-pre-wrap text-[var(--text-primary)]">{text}</div>
          </div>
        ))}

        <div ref={bottomRef} />
      </div>
    </div>
  );
}
