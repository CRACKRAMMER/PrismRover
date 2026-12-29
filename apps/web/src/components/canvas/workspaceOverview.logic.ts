import { isDelegatedThread } from "./needsYou.logic";
import type {
  ThreadEvent,
  Thread,
  PortForward,
  PtySession,
  Worktree,
  GitDiffResult,
} from "@prism-rover/protocol";
import {
  buildDelegationRenderMap,
  type DelegationCardModel,
} from "./delegationCard.logic";

export type Plan = {
  turn: number;
  steps?: ThreadEvent<"plan">;
  body?: string;
  bodyId?: string;
};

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
      plans.set(turn, {
        ...plans.get(turn),
        turn,
        body: text.trim(),
        bodyId: ev.id,
      });
  }
  return plans;
}

export function planTitle(plan: Plan, zh: boolean) {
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

// The owner stream is already scoped by host and conversation. Never enumerate
// another conversation just because it shares a project, folder or group.
export function currentChildren(events: ThreadEvent[]) {
  const latest = new Map<string, DelegationCardModel>();
  for (const item of buildDelegationRenderMap(
    events,
  ).primaryByEventId.values()) {
    latest.delete(item.threadId);
    latest.set(item.threadId, item);
  }
  return Array.from(latest.values()).reverse();
}
export function workspaceActivity(
  key: string,
  sessions: PtySession[],
  forwards: PortForward[],
) {
  return {
    terminals: sessions.filter(
      (p) =>
        p.worktreeId === key && p.status === "running" && !p.internalMirror,
    ),
    ports: forwards.filter(
      (p) => p.worktreeId === key && p.status === "active",
    ),
  };
}
export function changeTotals(
  worktree: Worktree | undefined,
  diff: GitDiffResult | undefined,
) {
  if (!worktree) return;
  const base = diff?.worktreeId === worktree.id && diff.baseRef === "HEAD" && !diff.staged && !diff.ignoreWhitespace ? diff : undefined;
  const plus = base?.totalAdditions ?? worktree.additions;
  const minus = base?.totalDeletions ?? worktree.deletions;
  if (plus > 0 || minus > 0)
    return { plus: Math.max(0, plus || 0), minus: Math.max(0, minus || 0) };
}

export function handoffIdentity(thread: Thread | undefined, control: boolean, pending: boolean): string | null {
  if (!thread || !control || pending || thread.status === "working" || thread.status === "blocked" ||
    (thread.lifecycle && thread.lifecycle !== "active") || thread.sideChatParentId || isDelegatedThread(thread) ||
    !["codex","claude_code","opencode"].includes(thread.provider)) return null;
  return JSON.stringify([thread.id, thread.provider, thread.turnCount, thread.instanceId, thread.worktreeId, thread.model, thread.profileId, thread.stateVersion]);
}
