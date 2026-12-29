import type {
  AutomationTrigger,
  RpcResult,
  Schedule,
  SwarmSession,
  WorkflowActivity,
  WorkflowClockStatus,
} from "@prism-rover/protocol";
import { runLabel } from "../modals/schedule.logic";

export type RunKind = "workflow" | "swarm" | "trigger" | "job" | "clock";
export type Priority = "waiting" | "failed" | "active" | "paused" | "finished" | "sent" | "next";
export type ActivityRow = {
  type: RunKind;
  id: string;
  key: string;
  priority: Priority;
  time: number;
  title: string;
  detail: string;
  state: string;
  repoId?: string;
  thread?: string;
};
export type ActivityIndex = RpcResult<"workflow.activity"> & {
  swarms: SwarmSession[];
  clocks: WorkflowClockStatus[];
};
export const emptyActivity: ActivityIndex = { runs: [], definitions: [], swarms: [], clocks: [] };
const rank: Record<Priority, number> = {
  waiting: 0,
  failed: 1,
  active: 2,
  paused: 3,
  finished: 4,
  sent: 4,
  next: 5,
};
const stamp = (at: string) => Date.parse(at) || 0;
function status(result: string): Priority {
  switch (result.split(":")[0]) {
    case "review":
    case "requires_binding":
      return "waiting";
    case "failed":
    case "tree_error":
    case "policy":
    case "unavailable":
    case "rejected":
    case "dispatch_error":
      return "failed";
    // A delivery receipt is not a live agent state. The dispatch history
    // never gets another update when the receiving conversation completes.
    case "queued":
    case "accepted":
    case "dispatched":
      return "sent";
    case "started":
    case "claimed":
    case "retry":
      return "active";
    case "cancelled":
    case "completed":
    case "busy":
    case "missed":
    case "skipped_missed":
    case "superseded":
      return "finished";
    default:
      return "paused";
  }
}
export function workflowRow(r: WorkflowActivity, zh: boolean): ActivityRow {
  const states: Record<WorkflowActivity["status"], [Priority, string]> = {
    waiting_signal: ["waiting", zh ? "待确认" : "Needs review"],
    failed: ["failed", zh ? "失败" : "Failed"],
    running: ["active", zh ? "运行中" : "Running"],
    completed: ["finished", zh ? "已完成" : "Completed"],
    cancelled: ["finished", zh ? "已停止" : "Stopped"],
  };
  const [priority, state] = states[r.status] ?? ["paused", zh ? "待核实" : "Check status"];
  const step = Math.max(1, r.currentStep + 1);
  return {
    type: "workflow",
    id: r.id,
    key: "flow:" + r.id,
    priority,
    state,
    repoId: r.repoId,
    title: r.workflowName,
    time: stamp(r.updatedAt),
    detail: [
      zh ? "工作流" : "Workflow",
      r.definitionVersion && "v" + r.definitionVersion,
      priority !== "finished" && (zh ? "第 " + step + " 步" : "Step " + step),
    ]
      .filter(Boolean)
      .join(" · "),
  };
}

export function activityRows(
  index: ActivityIndex,
  triggers: AutomationTrigger[],
  jobs: Schedule[],
  zh: boolean,
) {
  const rows = index.runs.map((r) => workflowRow(r, zh));
  const next: ActivityRow[] = [];
  const later = (
    type: RunKind,
    id: string,
    title: string,
    detail: string,
    time: number,
    repoId?: string,
  ) => {
    if (Number.isFinite(time) && time > 0)
      next.push({
        type,
        id,
        key: "next:" + type + ":" + id,
        priority: "next",
        title,
        detail,
        time: time * 1000,
        state: zh ? "定时" : "Scheduled",
        repoId,
      });
  };
  for (const s of index.swarms) {
    const labels: Record<SwarmSession["status"], [Priority, string]> = {
      active: ["active", zh ? "协作中" : "Active"],
      paused: ["paused", zh ? "已暂停" : "Paused"],
      aborted: ["finished", zh ? "已停止" : "Stopped"],
      completed: ["finished", zh ? "已完成" : "Completed"],
    };
    const [priority, state] = labels[s.status] ?? ["paused", zh ? "待核实" : "Check status"];
    rows.push({
      type: "swarm",
      id: s.id,
      key: "swarm:" + s.id,
      title: s.title,
      state,
      priority,
      repoId: s.repoId,
      time: stamp(s.updatedAt),
      detail: "Swarm · " + s.usedTurns + " / " + s.maxTurns + (zh ? " 轮" : " turns"),
    });
  }
  for (const trigger of triggers) {
    const { id, repoId, name, enabled, nextDue, lastStatus, lastRunAt } = trigger;
    if (enabled && trigger.targetStatus !== "requiresBinding" && nextDue)
      later("trigger", id, name, zh ? "定时触发器" : "Time trigger", nextDue, repoId);
    // No lastRunAt for a preflight failure or a skipped clock tick. The
    // host may still supply the *previous* delivery time; never pair the two.
    const code = trigger.targetStatus === "requiresBinding" ? "requires_binding" : lastStatus;
    if (code) {
      const delivered =
        lastRunAt && code !== "skipped_missed" && !code.startsWith("requires_binding");
      rows.push({
        type: "trigger",
        id,
        key: "trigger:" + id,
        title: name,
        repoId,
        priority: status(code),
        time: delivered ? stamp(lastRunAt) : 0,
        detail: zh ? "触发器 · 最近状态" : "Trigger · Latest",
        state: runLabel(code, zh),
      });
    }
  }
  for (const job of jobs) {
    const detail = zh ? "会话定时任务" : "Chat schedule";
    if (job.enabled && job.targetStatus !== "requiresBinding" && !job.running)
      later("job", job.id, job.name, detail, job.next, job.repoId);
    const seen = new Set<string>();
    for (const [i, h] of (job.history ?? []).entries()) {
      // The host returns newest first. Only a stable run ID proves two
      // receipts describe the same attempt; timestamps have second precision.
      if (h.runId && seen.has(h.runId)) continue;
      if (h.runId) seen.add(h.runId);
      const key = JSON.stringify([job.id, h.runId || [h.at, i]]);
      rows.push({
        type: "job",
        id: job.id,
        title: job.name,
        detail,
        key,
        repoId: job.repoId,
        time: h.at * 1000,
        priority: status(h.result),
        state: runLabel(h.result, zh),
        thread: h.threadId,
      });
    }
  }
  const byId = new Map(index.definitions.map((w) => [w.id, w]));
  for (const c of index.clocks) {
    const definition = byId.get(c.workflowId);
    const name = definition?.name || (zh ? "定时工作流" : "Scheduled workflow");
    if (c.state === "active" && c.next[0])
      later(
        "clock",
        c.workflowId,
        name,
        zh ? "工作流" : "Workflow",
        c.next[0].utc,
        definition?.repoId,
      );
    else if (c.state === "needsReview")
      rows.push({
        type: "clock",
        id: c.workflowId,
        key: "clock:" + c.workflowId,
        title: name,
        priority: "waiting",
        detail: zh ? "工作流定时规则" : "Workflow schedule",
        state: zh ? "需复核" : "Review",
        time: c.updated * 1000,
        repoId: definition?.repoId,
      });
  }
  rows.sort(
    (a, b) => rank[a.priority] - rank[b.priority] || b.time - a.time || a.key.localeCompare(b.key),
  );
  next.sort((a, b) => a.time - b.time || a.key.localeCompare(b.key));
  return { rows, next };
}
