import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRightLeft,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  FileCode2,
  GitCommitHorizontal,
  ListChecks,
  Loader2,
  MessageSquareCode,
  RotateCcw,
  ShieldAlert,
  Terminal,
  Wrench,
  XCircle,
} from "lucide-react";
import type { Checkpoint, PermissionRequest, Thread, ThreadEvent } from "@prism-rover/protocol";
import { ProviderBadge, ToolSourceBadge } from "@/components/ui/Badges";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

function InlineMarkdown({ text }: { text: string }) {
  // Minimal inline code & bold renderer (zero XSS via React nodes)
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return (
    <>
      {parts.map((part, idx) => {
        if (part.startsWith("`") && part.endsWith("`")) {
          return (
            <code
              key={idx}
              className="font-mono-num rounded border border-[#27272A] bg-[#09090B] px-1 py-px text-[11.5px] text-sky-300"
            >
              {part.slice(1, -1)}
            </code>
          );
        }
        if (part.startsWith("**") && part.endsWith("**")) {
          return (
            <strong key={idx} className="font-semibold text-zinc-100">
              {part.slice(2, -2)}
            </strong>
          );
        }
        return <span key={idx}>{part}</span>;
      })}
    </>
  );
}

function ReasoningCard({ summary, content, durationMs }: { summary: string; content: string; durationMs: number }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded border border-[#27272A] bg-[#111114]">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-[11.5px] text-zinc-400 hover:text-zinc-200"
      >
        <div className="flex min-w-0 items-center gap-2">
          {open ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
          <Brain className="h-3.5 w-3.5 shrink-0 text-violet-400" />
          <span className="font-medium text-zinc-300">{t("timeline.reasoning")}</span>
          <span className="truncate text-zinc-500">· {summary}</span>
        </div>
        <span className="font-mono-num flex shrink-0 items-center gap-1 text-[10.5px] text-zinc-500">
          <Clock className="h-3 w-3" />
          {(durationMs / 1000).toFixed(1)}s
        </span>
      </button>
      {open && (
        <div className="border-t border-[#27272A] bg-[#09090B]/60 px-3 py-2 whitespace-pre-wrap text-[12px] leading-relaxed text-zinc-400">
          {content}
        </div>
      )}
    </div>
  );
}

function ToolCallCard({
  ev,
  result,
  liveOutput,
}: {
  ev: ThreadEvent<"tool_call">;
  result?: ThreadEvent<"tool_result">;
  liveOutput?: string;
}) {
  const openFileInEditor = useWorkbenchStore((s) => s.openFileInEditor);
  const [open, setOpen] = useState(Boolean(liveOutput));
  const { payload } = ev;
  const output = result ? result.payload.output : liveOutput;
  const running = !result && liveOutput !== undefined;

  useEffect(() => {
    if (liveOutput) setOpen(true);
  }, [liveOutput]);

  return (
    <div className="rounded border border-[#27272A] bg-[#111114]">
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 text-[11.5px]">
        <button
          type="button"
          onClick={() => output && setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          {output ? (
            open ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
            )
          ) : (
            <Wrench className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
          )}
          <ToolSourceBadge source={payload.source} />
          <span className="font-mono-num font-medium text-zinc-200">{payload.toolName}</span>
          <span className="truncate text-zinc-400">{payload.summary}</span>
        </button>

        <div className="flex shrink-0 items-center gap-2">
          {payload.filePath && (
            <button
              type="button"
              onClick={() => openFileInEditor(payload.filePath!, payload.line)}
              className="font-mono-num inline-flex items-center gap-1 rounded border border-[#27272A] bg-[#18181B] px-1.5 py-0.5 text-[10.5px] text-sky-300 hover:border-sky-500/40"
            >
              <FileCode2 className="h-3 w-3" />
              <span>
                {payload.filePath.split("/").pop()}
                {payload.line ? `:${payload.line}` : ""}
              </span>
            </button>
          )}
          {running && <Loader2 className="h-3.5 w-3.5 animate-spin text-[#38BDF8]" />}
          {result && (
            <span className="font-mono-num flex items-center gap-1 text-[10.5px] text-zinc-500">
              {result.payload.ok ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-[#10B981]" />
              ) : (
                <XCircle className="h-3.5 w-3.5 text-[#F43F5E]" />
              )}
              {result.payload.durationMs !== undefined && `${result.payload.durationMs}ms`}
            </span>
          )}
        </div>
      </div>

      {payload.command && (
        <div className="font-mono-num border-t border-[#27272A]/70 bg-[#09090B] px-3 py-1 text-[11px] text-zinc-300">
          <span className="mr-1.5 text-zinc-500">$</span>
          {payload.command}
        </div>
      )}

      {open && output && (
        <pre className="font-mono-num max-h-52 overflow-auto border-t border-[#27272A] bg-[#09090B] px-3 py-2 text-[11px] leading-relaxed text-zinc-300">
          {output}
        </pre>
      )}
    </div>
  );
}

function PermissionCard({ permission }: { permission: PermissionRequest }) {
  const t = useT();
  const resolvePermission = useWorkbenchStore((s) => s.resolvePermission);
  const [denying, setDenying] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  const act = async (decision: "allow_once" | "allow_always" | "deny") => {
    setBusy(true);
    try {
      await resolvePermission(permission.id, decision, decision === "deny" ? reason.trim() || undefined : undefined);
      setDenying(false);
      setReason("");
    } finally {
      setBusy(false);
    }
  };

  if (permission.status === "resolved") {
    const label =
      permission.decision === "allow_once"
        ? t("timeline.approvedOnce")
        : permission.decision === "allow_always"
          ? t("timeline.approvedAlways")
          : t("timeline.denied");
    const ok = permission.decision !== "deny";
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-[#27272A] bg-[#111114] px-3 py-2 text-[11.5px]">
        <div className="flex items-center gap-2">
          {ok ? <CheckCircle2 className="h-3.5 w-3.5 text-[#10B981]" /> : <XCircle className="h-3.5 w-3.5 text-[#F43F5E]" />}
          <span className="font-medium text-zinc-300">{permission.title}</span>
          {permission.command && (
            <code className="font-mono-num rounded bg-[#09090B] px-1.5 py-0.5 text-[11px] text-zinc-300">{permission.command}</code>
          )}
        </div>
        <div className="flex items-center gap-2 text-[11px]">
          <span className={ok ? "text-[#10B981]" : "text-[#F43F5E]"}>{label}</span>
          {permission.reason && <span className="text-zinc-400">· {permission.reason}</span>}
        </div>
      </div>
    );
  }

  return (
    <div className="rounded border border-[#F59E0B]/55 bg-[#F59E0B]/[0.06] p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          <ShieldAlert className="h-4 w-4 shrink-0 text-[#F59E0B]" />
          <div>
            <div className="flex items-center gap-2 text-[12px] font-semibold text-[#F59E0B]">
              <span>{t("timeline.approvalRequired")}</span>
              <ToolSourceBadge source={permission.source} />
            </div>
            <p className="mt-0.5 text-[12px] text-zinc-200">{permission.description ?? permission.title}</p>
          </div>
        </div>
      </div>

      {permission.command && (
        <div className="font-mono-num mt-2.5 flex items-center gap-2 rounded border border-[#27272A] bg-[#09090B] px-3 py-2 text-[12px] text-zinc-100">
          <Terminal className="h-3.5 w-3.5 shrink-0 text-[#F59E0B]" />
          <span className="select-all">$ {permission.command}</span>
        </div>
      )}

      {permission.diffPreview && (
        <pre className="font-mono-num mt-2 max-h-40 overflow-auto rounded border border-[#27272A] bg-[#09090B] p-2 text-[11px] text-zinc-300">
          {permission.diffPreview}
        </pre>
      )}

      {denying ? (
        <div className="mt-3 space-y-2">
          <input
            type="text"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void act("deny");
            }}
            placeholder={t("timeline.denyReasonPlaceholder")}
            autoFocus
            className="prism-focus w-full rounded border border-[#27272A] bg-[#09090B] px-2.5 py-1.5 text-[12px] text-zinc-100 placeholder:text-zinc-500"
          />
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void act("deny")}
              className="prism-focus rounded border border-[#F43F5E]/50 bg-[#F43F5E]/15 px-3 py-1 text-[11.5px] font-medium text-[#F43F5E] hover:bg-[#F43F5E]/25 disabled:opacity-50"
            >
              {t("timeline.confirmDeny")}
            </button>
            <button
              type="button"
              onClick={() => setDenying(false)}
              className="rounded border border-[#27272A] bg-[#18181B] px-2.5 py-1 text-[11.5px] text-zinc-300 hover:text-zinc-100"
            >
              {t("modal.cancel")}
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void act("allow_once")}
            className="prism-focus inline-flex items-center gap-1.5 rounded bg-zinc-100 px-3 py-1.5 text-[11.5px] font-semibold text-[#09090B] hover:bg-white disabled:opacity-50"
          >
            <Check className="h-3.5 w-3.5" />
            <span>{t("timeline.allowOnce")}</span>
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void act("allow_always")}
            className="prism-focus rounded border border-[#10B981]/40 bg-[#10B981]/12 px-3 py-1.5 text-[11.5px] font-medium text-[#10B981] hover:bg-[#10B981]/20 disabled:opacity-50"
          >
            {t("timeline.allowAlways")}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => setDenying(true)}
            className="prism-focus rounded border border-[#F43F5E]/40 bg-[#F43F5E]/10 px-3 py-1.5 text-[11.5px] font-medium text-[#F43F5E] hover:bg-[#F43F5E]/20 disabled:opacity-50"
          >
            {t("timeline.denyWithReason")}
          </button>
        </div>
      )}
    </div>
  );
}

function CheckpointDivider({ checkpoint, index }: { checkpoint: Checkpoint; index: number }) {
  const t = useT();
  const viewCheckpointDiff = useWorkbenchStore((s) => s.viewCheckpointDiff);
  const rollbackCheckpoint = useWorkbenchStore((s) => s.rollbackCheckpoint);
  const [confirming, setConfirming] = useState(false);

  return (
    <div className="my-2">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-[#27272A] bg-[#18181B]/70 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <GitCommitHorizontal className="h-3.5 w-3.5 shrink-0 text-violet-400" />
          <span className="font-mono-num text-[11px] font-semibold text-zinc-200">
            {t("timeline.checkpoint")} #{index}
          </span>
          <span className="font-mono-num rounded bg-[#09090B] px-1.5 py-px text-[10px] text-zinc-400">
            {checkpoint.commitSha.slice(0, 7)}
          </span>
          <span className="truncate text-[11.5px] text-zinc-400">{checkpoint.summary}</span>
          <span className="font-mono-num shrink-0 text-[10.5px]">
            <span className="text-[#10B981]">+{checkpoint.additions}</span>{" "}
            <span className="text-[#F43F5E]">-{checkpoint.deletions}</span>
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => void viewCheckpointDiff(checkpoint)}
            className="prism-focus rounded border border-[#27272A] bg-[#111114] px-2 py-1 text-[11px] font-medium text-zinc-200 hover:border-[#3F3F46] hover:text-white"
          >
            {t("timeline.viewTurnDiff")}
          </button>
          {confirming ? (
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  setConfirming(false);
                  void rollbackCheckpoint(checkpoint.threadId, checkpoint.id);
                }}
                className="prism-focus rounded border border-[#F59E0B]/50 bg-[#F59E0B]/15 px-2 py-1 text-[11px] font-semibold text-[#F59E0B] hover:bg-[#F59E0B]/25"
              >
                {t("timeline.rollbackConfirmAction")}
              </button>
              <button
                type="button"
                onClick={() => setConfirming(false)}
                className="rounded border border-[#27272A] px-2 py-1 text-[11px] text-zinc-400 hover:text-zinc-200"
              >
                {t("modal.cancel")}
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirming(true)}
              className="prism-focus inline-flex items-center gap-1 rounded border border-[#27272A] bg-[#111114] px-2 py-1 text-[11px] text-zinc-300 hover:border-[#F59E0B]/40 hover:text-[#F59E0B]"
            >
              <RotateCcw className="h-3 w-3" />
              <span>{t("timeline.rollback")}</span>
            </button>
          )}
        </div>
      </div>
      {confirming && (
        <p className="mt-1 px-2 text-[11px] text-[#F59E0B]">{t("timeline.rollbackConfirmBody")}</p>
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
  const setInspectorTab = useWorkbenchStore((s) => s.setInspectorTab);
  const bottomRef = useRef<HTMLDivElement>(null);

  // Pair tool_result events with their tool_call by callId
  const toolResults = useMemo(() => {
    const map = new Map<string, ThreadEvent<"tool_result">>();
    for (const e of events) {
      if (e.kind === "tool_result") map.set(e.payload.callId, e);
    }
    return map;
  }, [events]);

  // Active streaming assistant message deltas (keys not starting with call-)
  const liveMessages = useMemo(
    () => Object.entries(deltas).filter(([k, v]) => !k.startsWith("call-") && v.length > 0),
    [deltas],
  );

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [events.length, liveMessages.length]);

  let cpCounter = 0;

  return (
    <div className="flex-1 overflow-y-auto px-3.5 py-3 sm:px-5">
      <div className="mx-auto flex max-w-3xl flex-col gap-2.5">
        {events.map((ev) => {
          switch (ev.kind) {
            case "user_message":
              return (
                <div key={ev.id} className="rounded border border-[#27272A] bg-[#18181B] px-3.5 py-2.5">
                  <div className="mb-1 flex items-center justify-between gap-2 text-[10.5px] text-zinc-400">
                    <span className="font-semibold text-zinc-200">You</span>
                    {ev.payload.mode && (
                      <span className="font-mono-num rounded border border-[#27272A] bg-[#09090B] px-1.5 py-px uppercase text-zinc-400">
                        {ev.payload.mode}
                      </span>
                    )}
                  </div>
                  {ev.payload.attachments && ev.payload.attachments.length > 0 && (
                    <div className="mb-2 flex flex-wrap gap-1.5">
                      {ev.payload.attachments.map((att, idx) => (
                        <button
                          key={idx}
                          type="button"
                          onClick={() => {
                            if (att.type === "diff_comment") setInspectorTab("diff");
                            else if (att.path) openFileInEditor(att.path, att.lineStart);
                          }}
                          className="font-mono-num inline-flex items-center gap-1 rounded border border-[#27272A] bg-[#111114] px-2 py-0.5 text-[10.5px] text-sky-300 hover:border-sky-500/40"
                        >
                          {att.type === "diff_comment" ? (
                            <MessageSquareCode className="h-3 w-3 text-violet-400" />
                          ) : att.type === "terminal" ? (
                            <Terminal className="h-3 w-3 text-amber-400" />
                          ) : (
                            <FileCode2 className="h-3 w-3 text-sky-400" />
                          )}
                          <span>@{att.type === "diff_comment" ? "diff_comment" : att.type}</span>
                          <span className="text-zinc-300">{att.label}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  <p className="whitespace-pre-wrap text-[13px] leading-relaxed text-zinc-100">{ev.payload.text}</p>
                </div>
              );

            case "reasoning":
              return (
                <ReasoningCard
                  key={ev.id}
                  summary={ev.payload.summary}
                  content={ev.payload.content}
                  durationMs={ev.payload.durationMs}
                />
              );

            case "plan":
              return (
                <div key={ev.id} className="rounded border border-[#27272A] bg-[#111114] px-3.5 py-2.5">
                  <div className="mb-2 flex items-center gap-1.5 text-[11.5px] font-semibold text-zinc-200">
                    <ListChecks className="h-3.5 w-3.5 text-sky-400" />
                    <span>{ev.payload.title || t("timeline.plan")}</span>
                  </div>
                  <ul className="space-y-1">
                    {ev.payload.steps.map((step) => (
                      <li key={step.id} className="flex items-center gap-2 text-[12px]">
                        {step.status === "done" ? (
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[#10B981]" />
                        ) : step.status === "in_progress" ? (
                          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#38BDF8]" />
                        ) : (
                          <Circle className="h-3.5 w-3.5 shrink-0 text-zinc-600" />
                        )}
                        <span className={step.status === "done" ? "text-zinc-400 line-through" : "text-zinc-200"}>
                          {step.title}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              );

            case "tool_call":
              return (
                <ToolCallCard
                  key={ev.id}
                  ev={ev}
                  result={toolResults.get(ev.payload.callId)}
                  liveOutput={deltas[ev.payload.callId]}
                />
              );

            case "tool_result":
              return null; // rendered inside matching ToolCallCard

            case "permission_requested":
              return <PermissionCard key={ev.id} permission={ev.payload.permission} />;

            case "permission_resolved":
            case "status_changed":
              return null;

            case "assistant_message":
              return (
                <div key={ev.id} className="rounded border border-[#27272A]/80 bg-[#111114] px-3.5 py-2.5">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <ProviderBadge provider={thread.provider} full />
                      {ev.payload.model && (
                        <span className="font-mono-num text-[10.5px] text-zinc-500">{ev.payload.model}</span>
                      )}
                    </div>
                    {(ev.payload.inputTokens || ev.payload.outputTokens) && (
                      <span className="font-mono-num text-[10px] text-zinc-500">
                        {ev.payload.inputTokens ?? 0} in / {ev.payload.outputTokens ?? 0} out
                      </span>
                    )}
                  </div>
                  <div className="whitespace-pre-wrap text-[13px] leading-relaxed text-zinc-200">
                    <InlineMarkdown text={ev.payload.text} />
                  </div>
                </div>
              );

            case "checkpoint":
              cpCounter += 1;
              return <CheckpointDivider key={ev.id} checkpoint={ev.payload.checkpoint} index={cpCounter} />;

            case "handoff":
              return (
                <div key={ev.id} className="rounded border border-violet-500/30 bg-violet-500/[0.06] px-3.5 py-2.5">
                  <div className="mb-1 flex items-center gap-2 text-[11.5px] font-semibold text-violet-300">
                    <ArrowRightLeft className="h-3.5 w-3.5" />
                    <span>{t("timeline.handoffBadge")}</span>
                    <ProviderBadge provider={ev.payload.fromProvider} />
                    <span>→</span>
                    <ProviderBadge provider={ev.payload.toProvider} />
                  </div>
                  <p className="text-[12px] text-zinc-300">{ev.payload.summary}</p>
                </div>
              );

            case "error":
              if (ev.payload.quotaExhausted) {
                const handoffThread = useWorkbenchStore.getState().handoffThread;
                const targets = ev.payload.suggestedProviders?.length
                  ? ev.payload.suggestedProviders
                  : (["codex", "claude_code", "api"] as const).filter((p) => p !== thread.provider);
                return (
                  <div
                    key={ev.id}
                    className="space-y-2 rounded border border-[#F59E0B]/50 bg-[#F59E0B]/10 px-3.5 py-2.5 text-[12px]"
                  >
                    <div className="flex items-center justify-between gap-2 text-[#F59E0B]">
                      <div className="flex items-center gap-1.5 font-semibold">
                        <AlertTriangle className="h-4 w-4 shrink-0" />
                        <span>{t("timeline.quotaTitle")}</span>
                      </div>
                      {ev.payload.retryAfter && (
                        <span className="font-mono-num text-[10.5px] text-amber-200/80">
                          retry-after: {ev.payload.retryAfter}
                        </span>
                      )}
                    </div>
                    <p className="text-[12px] text-zinc-200">{ev.payload.message}</p>
                    <p className="text-[11px] text-zinc-400">{t("timeline.quotaHint")}</p>
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {targets.map((prov) => (
                        <button
                          key={prov}
                          type="button"
                          onClick={() => void handoffThread(thread.id, prov, undefined, "Continue seamlessly after HTTP 429 quota exhaustion")}
                          className="inline-flex items-center gap-1.5 rounded border border-[#F59E0B]/40 bg-[#18181B] px-2.5 py-1 text-[11px] font-medium text-zinc-100 hover:border-[#F59E0B]"
                        >
                          <ArrowRightLeft className="h-3 w-3 text-[#F59E0B]" />
                          <span>Handoff →</span>
                          <ProviderBadge provider={prov} />
                        </button>
                      ))}
                    </div>
                  </div>
                );
              }
              return (
                <div
                  key={ev.id}
                  className="flex items-center gap-2 rounded border border-[#F43F5E]/40 bg-[#F43F5E]/10 px-3 py-2 text-[12px] text-[#F43F5E]"
                >
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span>{ev.payload.message}</span>
                </div>
              );

            case "system":
              return (
                <div
                  key={ev.id}
                  className="font-mono-num px-2 py-1 text-center text-[11px] text-zinc-500"
                >
                  {ev.payload.message}
                </div>
              );

            default:
              return null;
          }
        })}

        {/* Live streaming assistant delta */}
        {liveMessages.map(([id, text]) => (
          <div key={id} className="rounded border border-[#38BDF8]/35 bg-[#111114] px-3.5 py-2.5">
            <div className="mb-1.5 flex items-center gap-2">
              <ProviderBadge provider={thread.provider} full />
              <span className="inline-flex items-center gap-1 text-[10.5px] text-[#38BDF8]">
                <span className="h-1.5 w-1.5 rounded-full dot-working" />
                {t("timeline.streaming")}
              </span>
            </div>
            <div className="whitespace-pre-wrap text-[13px] leading-relaxed text-zinc-200">
              <InlineMarkdown text={text} />
              <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-[#38BDF8] align-middle" />
            </div>
          </div>
        ))}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
