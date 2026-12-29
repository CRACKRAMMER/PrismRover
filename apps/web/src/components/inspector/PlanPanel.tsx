import { useState } from "react";
import { conversationPlans, planTitle, type Plan } from "../canvas/workspaceOverview.logic";
export { conversationPlans } from "../canvas/workspaceOverview.logic";
import { Reply } from "../canvas/ChatParts";
import { Action } from "../ui/Controls";
import { CheckCircle2, ListChecks } from "lucide-react";
import type { ThreadEvent } from "@prism-rover/protocol";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
export { stripQuestionBlock } from "../canvas/eventTimeline.logic";

export function PlanCard({ ev }: { ev: ThreadEvent<"plan"> }) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  return (
    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-3">
      <div className="mb-2 flex items-center gap-2 text-[12px] font-semibold text-[var(--text-primary)]">
        <ListChecks className="h-3.5 w-3.5 text-[var(--accent-sky)]" />
        <span className="min-w-0 flex-1">{ev.payload.title}</span>
        <span>
          {ev.payload.steps.filter((step) => step.status === "done").length} /{" "}
          {ev.payload.steps.length}
        </span>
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
              {step.status === "skipped" && (zh ? " · 已跳过" : " · Skipped")}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function PlanLink({ plan }: { plan: Plan | undefined }) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  if (!plan) return null;
  const { turn } = plan;
  const label = planTitle(plan, zh);
  return (
    <Action
      type="button"
      className="chat-plan-link"
      onClick={() => useWorkbenchStore.getState().openPlan(turn, label)}
    >
      <ListChecks size={15} />
      <span className="truncate">{label}</span>↗
    </Action>
  );
}

export function PlanDocument({
  threadId,
  turn,
}: {
  threadId: string;
  turn: number;
}) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const [submitting, setSubmitting] = useState(false);
  const active = useWorkbenchStore((s) => s.activeThreadId === threadId);
  const transport = useWorkbenchStore((s) => s.transport);
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const events = useWorkbenchStore((s) => s.threadEvents[threadId]);
  const thread = useWorkbenchStore((s) =>
    s.threads.find((t) => t.id === threadId),
  );
  const plan = conversationPlans(events).get(turn);
  if (!thread || !plan)
    return (
      <p className="doc-empty">
        {zh ? "来源计划已不可用。" : "The original plan is unavailable."}
      </p>
    );
  const latest = thread.turnCount === turn;
  const canApprove = !viewOnly && plan.body && latest && active;
  const busy = thread.status !== "idle" || submitting;
  const approvePlan = async () => {
    const s = useWorkbenchStore.getState();
    // Never select asynchronously and send to whichever session won the race.
    const current = s.threads.find(t => t.id === threadId);
    const currentPlan = conversationPlans(s.threadEvents[threadId]).get(turn);
    if (!canApprove || busy || s.transport !== transport || s.activeThreadId !== threadId ||
        current?.turnCount !== turn || current.status !== "idle" ||
        currentPlan?.bodyId !== plan.bodyId || currentPlan?.body !== plan.body) return;
    setSubmitting(true);
    try {
      await s.sendPrompt(
        zh
          ? "已确认第 " + turn + " 轮实施计划，请开始按步骤执行并验证。"
          : "Approved the Turn " + turn + " implementation plan. Please execute step by step and verify.",
        "execute",
      );
    } finally {
      setSubmitting(false);
    }
  };
  return (
    <article
      className="h-full overflow-auto p-5 space-y-4 wrap-anywhere"
      data-testid="plan-document-view"
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide text-[var(--accent-sky)]">
            <ListChecks className="h-3.5 w-3.5" />
            <span>{plan.body ? (zh ? "实施计划文档" : "Implementation Plan") : (zh ? "执行进度" : "Progress")}</span>
          </div>
          <p className="mt-0.5 truncate text-[12px] text-[var(--text-muted)]">
            {thread.title} · {zh ? `第 ${turn} 轮` : `Turn ${turn}`}
          </p>
        </div>
        {!active && (
          <Action type="button" onClick={() => {
            const s = useWorkbenchStore.getState();
            if (s.transport === transport) void s.selectThread(threadId);
          }}>{zh ? "返回来源会话" : "Go to conversation"}</Action>
        )}
        {canApprove && (
          <Action
            type="button"
            disabled={busy}
            onClick={() => void approvePlan()}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--btn-primary-bg)] px-3 text-[12px] font-medium text-[var(--btn-primary-fg)] hover:opacity-90 disabled:opacity-40"
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            <span>{zh ? "批准并执行" : "Approve & Execute"}</span>
          </Action>
        )}
      </header>
      {plan.steps && <PlanCard ev={plan.steps} />}
      {plan.body && <Reply text={plan.body} worktreeId={thread.worktreeId} />}
    </article>
  );
}
