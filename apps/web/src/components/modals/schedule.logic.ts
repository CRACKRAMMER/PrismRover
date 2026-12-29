import type { Schedule } from "@prism-rover/protocol";

const labels: Record<string, [string, string]> = {
  missed: ["错过执行时间", "Missed"],
  skipped_missed: ["错过执行时间，已跳过", "Missed and skipped"],
  retry: ["等待补跑", "Retry queued"],
  superseded: ["安排已变更，未执行", "Schedule changed"],
  claimed: ["准备执行", "Preparing"],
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
  return (
    labels[result.split(":", 1)[0]]?.[zh ? 0 : 1] ??
    (zh ? "请查看执行记录" : "Check run details")
  );
}
export function scheduleStatus(job: Schedule, zh: boolean) {
  if (job.targetStatus === "requiresBinding")
    return zh ? "请重新确认执行目标" : "Review target";
  if (job.running) return runLabel("claimed", zh);
  if (job.enabled) return zh ? "已启用" : "Active";
  const last = job.history?.[0];
  if (
    last &&
    (last.result === "review" ||
      (job.every === "once" && (last.nominalAt || last.at) === job.next))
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
