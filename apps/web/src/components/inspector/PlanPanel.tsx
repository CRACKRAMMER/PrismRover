import { agentAvailable } from "@/store/agentAvailability";
import { Reply, streamingText } from "../canvas/ChatParts";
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

// ACP publishes full snapshots. Other agents may only return text in Plan mode.
export function PlanPanel() {
  const canCompose = useWorkbenchStore(
    (s) =>
      s.access === "control" &&
      !!s.activeWorktreeId &&
      (!!s.activeThreadId || s.agents.some((a) => agentAvailable(a, s.activeWorktreeId))),
  );
  const id = useWorkbenchStore((s) => s.activeThreadId);
  const worktreeId = useWorkbenchStore((s) => s.activeWorktreeId) ?? "";
  const events = useWorkbenchStore((s) =>
    id ? s.threadEvents[id] : undefined,
  );
  const deltas = useWorkbenchStore((s) =>
    id ? s.streamingDeltas[id] : undefined,
  );
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const plan = events?.findLast((e) => e.kind === "plan");
  const request = events?.findLast(
    (e) => e.kind === "user_message" && e.payload.mode === "plan",
  );
  const snapshot =
    plan && plan.turn >= (request?.turn ?? -1) ? plan : undefined;
  const replies =
    request && !snapshot
      ? events?.filter(
          (e) => e.turn === request.turn && e.kind === "assistant_message",
        )
      : [];
  const live =
    request && !snapshot && events?.at(-1)?.turn === request.turn
      ? streamingText(
          Object.entries(deltas ?? {})
            .filter(([key]) => !key.startsWith("call-"))
            .map(([, text]) => text)
            .join(""),
        )
      : "";
  return (
    <section
      className="h-full overflow-auto p-4 text-sm wrap-anywhere"
      key={id}
    >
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
      {snapshot?.kind === "plan" ? (
        <PlanCard ev={snapshot} />
      ) : request?.kind === "user_message" ? (
        <>
          <p className="mb-4 text-[var(--text-muted)]">
            {request.payload.text}
          </p>
          {replies?.map(
            (e) =>
              e.kind === "assistant_message" && (
                <Reply
                  key={e.id}
                  text={stripQuestionBlock(e.payload.text)}
                  worktreeId={worktreeId}
                />
              ),
          )}
          {live && <Reply text={live} worktreeId={worktreeId} />}
          {!live && !replies?.length && (
            <p>{zh ? "尚未收到计划。" : "No plan received yet."}</p>
          )}
        </>
      ) : (
        <p className="text-[var(--text-muted)]">
          {zh
            ? "当前会话暂无计划。在输入框按 Shift + Tab 切换规划模式。"
            : "No plan yet. Press Shift + Tab in the composer to toggle Plan mode."}
        </p>
      )}
    </section>
  );
}
