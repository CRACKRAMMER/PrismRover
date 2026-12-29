import type { Desk, Schedule, ScheduleDestination, Thread, Worktree } from "@prism-rover/protocol";

const labels: Record<string, [string, string]> = {
  missed: ["错过执行时间", "Missed"],
  skipped_missed: ["错过执行时间，已跳过", "Missed and skipped"],
  retry: ["等待补跑", "Retry queued"],
  superseded: ["安排已变更，未执行", "Schedule changed"],
  claimed: ["准备执行", "Preparing"],
  dispatched: ["已投递", "Dispatched"],
  dispatch_error: ["分派失败", "Dispatch failed"],
  accepted: ["会话已接收", "Accepted"],
  queued: ["已排队", "Queued"],
  started: ["执行中", "Running"],
  completed: ["已完成", "Completed"],
  cancelled: ["已停止", "Stopped"],
  failed: ["执行失败", "Failed"],
  review: ["请核对上次执行", "Check last run"],
  busy: ["工作区忙，已跳过", "Skipped while busy"],
  rejected: ["启动被拒绝", "Start rejected"],
  tree_error: ["创建工作树失败", "Worktree creation failed"],
  policy: ["策略禁止自动执行", "Blocked by policy"],
  unavailable: ["会话或工作树不可用", "Session or checkout unavailable"],
  requires_binding: ["请确认执行目标", "Review target"],
};
export function runLabel(result: string, zh: boolean) {
  const code = result.split(":", 1)[0];
  return Object.hasOwn(labels, code)
    ? labels[code][zh ? 0 : 1]
    : zh
      ? "请查看执行记录"
      : "Check run details";
}
export function scheduleStatus(job: Schedule, zh: boolean) {
  if (job.targetStatus === "requiresBinding") return zh ? "请重新确认执行目标" : "Review target";
  if (job.running) return runLabel("claimed", zh);
  if (job.enabled) return zh ? "已启用" : "Active";
  const last = job.history?.[0];
  if (
    last &&
    (last.result === "review" || (job.every === "once" && (last.nominalAt || last.at) === job.next))
  )
    return runLabel(last.result, zh);
  return zh ? "已暂停" : "Paused";
}
export function manualAction(job: Schedule, now: number) {
  if (job.running || job.targetStatus !== "bound") return;
  const last = job.history?.[0];
  if (
    job.every === "once" &&
    job.next <= now &&
    last &&
    !last.manual &&
    ["missed", "skipped_missed"].includes(last.result)
  )
    return "missed";
  if (job.enabled) return "run";
}

// Persist only the fields the owner is editing. A history entry or an old
// "enabled" flag in a copied job must never be treated as authorization.
export type ScheduleDraft = Pick<
  Schedule,
  "id" | "revision" | "name" | "mode" | "every" | "text" | "next" | "catchUp" | "threadId"
> & {
  target: string;
  // A comparison value only. A missing preview on an older draft requires review.
  receiverHash?: string;
};
export const lastScheduleTime = 4_102_444_800;
export function acceptsSchedule(value: object): value is ScheduleDraft {
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    /^[A-Za-z0-9_-]{1,96}$/.test(v.id) &&
    (v.revision === undefined
      ? v.id.startsWith("job_")
      : Number.isSafeInteger(v.revision) && Number(v.revision) >= 0) &&
    typeof v.name === "string" &&
    typeof v.text === "string" &&
    typeof v.threadId === "string" &&
    (v.receiverHash === undefined || v.receiverHash === "" || validReceiver(v.receiverHash)) &&
    typeof v.target === "string" &&
    typeof v.catchUp === "boolean" &&
    typeof v.next === "number" &&
    Number.isSafeInteger(v.next) &&
    v.next >= 0 &&
    v.next <= lastScheduleTime &&
    (v.every === "once" || v.every === "daily" || v.every === "weekly") &&
    (v.mode === "session" || v.mode === "tree" || v.mode === "reuse")
  );
}
export function localScheduleTime(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > lastScheduleTime) return "";
  const d = new Date(seconds * 1000);
  return new Date(d.valueOf() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

export function scheduleSources(threads: Thread[], trees: Worktree[], desk?: Desk) {
  if (!desk) return [];
  const available = new Map(trees.filter((w) => w.status === "ready").map((w) => [w.id, w.repoId]));
  return threads.filter(
    (t) =>
      t.provider !== "agy" &&
      t.policy !== "turbo" &&
      !!t.repoId &&
      available.get(t.worktreeId) === t.repoId &&
      (t.provider !== "api" || !!t.profileId) &&
      !t.sideChatParentId &&
      !t.roleId?.startsWith("delegate:") &&
      !t.roleId?.startsWith("consult:") &&
      (!t.lifecycle || t.lifecycle === "active") &&
      !desk.sessions[t.id]?.state,
  );
}

export function validReceiver(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export function destinationHost(baseUrl?: string) {
  if (!baseUrl) return "";
  try {
    const endpoint = new URL(baseUrl);
    return ["https:", "http:"].includes(endpoint.protocol) ? endpoint.host : "";
  } catch {
    return "";
  }
}

export function scheduleTarget(source: Thread | undefined, tree: Worktree | undefined) {
  if (!source || tree?.id !== source.worktreeId) return "";
  return JSON.stringify([
    source.id,
    source.repoId,
    source.worktreeId,
    tree.branch,
    tree.createdAt,
    source.provider,
    source.profileId,
    source.instanceId,
    source.model,
    source.reasoningEffort,
    source.policy,
  ]);
}

// The display can lag behind a provider update. Never pair a fresh hash with
// stale labels, or let an older host authorize a preview it cannot attest.
export function matchesScheduleDestination(
  destination: ScheduleDestination | undefined,
  source: Thread | undefined,
  tree: Worktree | undefined,
  profileRevision: string | undefined,
  instanceRevision: string | undefined,
): boolean {
  if (!destination || !source || !tree || tree.id !== source.worktreeId) return false;
  if ((source.profileId && !profileRevision) || (source.instanceId && !instanceRevision)) return false;
  return (
    destination.threadId === source.id &&
    destination.repoId === source.repoId &&
    destination.worktreeId === tree.id &&
    destination.branch === tree.branch &&
    destination.createdAt === tree.createdAt &&
    destination.provider === source.provider &&
    destination.profileId === (source.profileId ?? "") &&
    destination.profileRevision === (profileRevision ?? "") &&
    destination.instanceId === (source.instanceId ?? "") &&
    destination.instanceRevision === (instanceRevision ?? "") &&
    destination.model === (source.model ?? "") &&
    destination.reasoningEffort === (source.reasoningEffort ?? "") &&
    destination.policy === source.policy
  );
}

export function scheduleProblem(
  v: ScheduleDraft,
  desk: Desk | undefined,
  source: Thread | undefined,
  tree: Worktree | undefined,
  now: number,
  review: string | undefined,
) {
  const current = desk?.jobs.find((j) => j.id === v.id);
  if (!desk || current?.revision !== v.revision || current?.running) return "stale";
  if (!source || !tree || source.id !== v.threadId) return "source";
  if (
    v.mode === "tree" &&
    (!tree.branch || tree.branch.startsWith("HEAD @ ") || tree.kind === "folder")
  )
    return "tree";
  if (review === undefined) return "checking";
  if (!validReceiver(review)) return "unavailable";
  if (!v.target || v.target !== scheduleTarget(source, tree) || v.receiverHash !== review)
    return "changed";
  if (!v.name.trim() || !v.text.trim()) return "required";
  if (!Number.isSafeInteger(v.next) || v.next <= now || v.next > lastScheduleTime) return "time";
  const encoder = new TextEncoder();
  if (encoder.encode(v.name).length > 240 || encoder.encode(v.text).length > 48_000) return "size";
}

export function scheduleWrite(v: ScheduleDraft, source: Thread) {
  const job: Schedule = {
    id: v.id,
    threadId: source.id,
    revision: v.revision,
    name: v.name.trim(),
    text: v.text,
    mode: v.mode,
    next: v.next,
    every: v.every,
    enabled: true,
    catchUp: v.catchUp,
    provider: source.provider,
    model: source.model,
    instanceId: source.instanceId,
    profileId: source.profileId,
    reasoningEffort: source.reasoningEffort,
    repoId: source.repoId,
    worktreeId: source.worktreeId,
  };
  return {
    action: "job.save",
    receiverHash: v.receiverHash,
    id: v.revision === undefined ? "" : v.id,
    expectedRevision: v.revision,
    job,
  };
}
