import { agentAvailable } from "@/store/agentAvailability";
import { Reply } from "../canvas/ChatParts";
import { useDocuments } from "@/store/documents";
import { Action } from "../ui/Controls";
import { CheckCircle2, ListChecks } from "lucide-react";
import type { ThreadEvent } from "@prism-rover/protocol";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

const PROVER_QUESTION_FENCE = /```prover-question[\s\S]*?```/g;

export function stripQuestionBlock(text: string): string {
  return text
    .replace(PROVER_QUESTION_FENCE, (block) => {
      try {
        const value = JSON.parse(
          block.slice(block.indexOf("\n") + 1, -3).trim(),
        );
        return value.prompt || value.questions?.length ? "" : block;
      } catch {
        return block;
      }
    })
    .trim();
}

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

type Plan = { turn: number; steps?: ThreadEvent<"plan">; body?: string };

// Planning is an input mode, not evidence that a plan was returned. Keep the
// last step snapshot of each turn alongside any explicitly identified plan.
export function conversationPlans(events: ThreadEvent[] = []) {
  const plans = new Map<number, Plan>();
  for (const ev of events) {
    const turn = ev.turn;
    if (ev.kind === "plan" && ev.payload.steps?.some((s) => s.title.trim())) {
      plans.set(turn, { ...plans.get(turn), turn, steps: ev });
      continue;
    }
    const text =
      ev.kind === "reasoning" && ev.payload.phase === "plan"
        ? ev.payload.content
        : ev.kind === "assistant_message" && ev.payload.isPlan
          ? ev.payload.text
          : "";
    if (text?.trim())
      plans.set(turn, { ...plans.get(turn), turn, body: text.trim() });
  }
  return plans;
}

function planTitle(plan: Plan, zh: boolean) {
  const name =
    plan.body
      ?.split("\n")[0]
      .replace(/^#+\s*/, "")
      .trim() || plan.steps?.payload.steps[0]?.title;
  return (
    (zh ? "计划 " : "Plan ") +
    plan.turn +
    (name ? " · " + name.slice(0, 72) : "")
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
  return (
    <article className="h-full overflow-auto p-4 space-y-4 wrap-anywhere">
      <small className="text-[var(--text-muted)]">
        {thread.title} · {zh ? `第 ${turn} 轮` : `Turn ${turn}`}
      </small>
      {plan.steps && <PlanCard ev={plan.steps} />}
      {plan.body && <Reply text={plan.body} worktreeId={thread.worktreeId} />}
    </article>
  );
}

export function PlanPanel() {
  const canCompose = useWorkbenchStore(
    (s) =>
      s.access === "control" &&
      !!s.activeWorktreeId &&
      (!!s.activeThreadId ||
        s.agents.some((a) => agentAvailable(a, s.activeWorktreeId))),
  );
  const events = useWorkbenchStore((s) =>
    s.activeThreadId ? s.threadEvents[s.activeThreadId] : undefined,
  );
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const plans = conversationPlans(events);
  const open = useWorkbenchStore((s) => s.openPlan);
  return (
    <section className="h-full overflow-auto p-4 text-sm wrap-anywhere">
      <h2 className="mb-4 flex items-center gap-2 font-semibold">
        <ListChecks size={17} />
        {zh ? "执行计划" : "Execution plan"}
      </h2>
      {canCompose && (
        <Action
          className="wb-secondary mb-4"
          onClick={() => {
            const s = useWorkbenchStore.getState();
            if (window.innerWidth < 768) useDocuments.getState().focus();
            useWorkbenchStore.setState({
              planRequest: JSON.stringify([
                s.activeNodeId,
                s.activeWorktreeId,
                s.activeThreadId,
              ]),
              mobileTab: "chat",
            });
          }}
        >
          {zh ? "规划下一条消息" : "Plan next message"}
        </Action>
      )}
      {!plans.size && (
        <p className="text-[var(--text-muted)]">
          {zh ? "当前会话暂无计划。" : "No plan yet."}
        </p>
      )}
      {[...plans.values()].reverse().map((plan) => {
        const label = planTitle(plan, zh);
        return (
          <Action
            key={plan.turn}
            className="model-row flex gap-2 items-center"
            onClick={() => open(plan.turn, label)}
          >
            <ListChecks size={16} />
            <span className="truncate">{label}</span>
          </Action>
        );
      })}
    </section>
  );
}
