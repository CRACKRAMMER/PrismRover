import type {
  WorkflowClockSettings,
  WorkflowSource,
  WorkflowStepSpec,
} from "@prism-rover/protocol";

export type Frequency = "weekly" | "daily" | "once" | "cron" | "head" | "file";
export type Form = {
  frequency: Frequency;
  at: string;
  days: number[];
  time: string;
  zone: string;
  expression: string;
  path: string;
} & Omit<WorkflowClockSettings, "source">;

export const canSchedule = (steps: WorkflowStepSpec[]) =>
  steps.length > 0 &&
  steps.every((s) => s.flow && (s.flow.action || s.kind === "human_signal"));
export function formFor(zone: string, prior?: WorkflowClockSettings): Form {
  const src = prior?.source;
  const f: Form = {
    frequency: src?.kind ?? "weekly",
    zone: src && "zone" in src ? src.zone : zone,
    path: src?.kind === "file" ? src.path : "",
    at: src?.kind === "once" ? src.at : "",
    days: [1],
    time: "09:00",
    expression: src?.kind === "cron" ? src.expression : "0 9 * * 1",
    missed: prior?.missed ?? "skip",
    maxRunsPerHour: prior?.maxRunsPerHour ?? 4,
    maxModelCallsPerHour: prior?.maxModelCallsPerHour ?? 4,
    // Never carry a grant to a different checkout, version or budget.
    releases: [],
  };
  const m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|[0-6](?:,[0-6])*)$/.exec(
    f.expression,
  );
  if (src?.kind === "cron" && m) {
    f.time = [m[2], m[1]].map((t) => t.padStart(2, "0")).join(":");
    f.frequency = m[3] === "*" ? "daily" : "weekly";
    if (f.frequency === "weekly") f.days = m[3].split(",").map(Number);
  }
  return f;
}
export function settings(f: Form): WorkflowClockSettings | undefined {
  const {
    frequency,
    zone,
    days,
    at,
    path,
    expression,
    missed,
    maxRunsPerHour,
    maxModelCallsPerHour,
  } = f;
  if (
    !Number.isInteger(maxRunsPerHour) ||
    !Number.isInteger(maxModelCallsPerHour) ||
    maxRunsPerHour < 1 ||
    maxRunsPerHour > 60 ||
    maxModelCallsPerHour < 1 ||
    maxModelCallsPerHour > 12
  )
    return;
  const event = frequency === "head" || frequency === "file";
  if (!event && !zone.trim()) return;
  let source: WorkflowSource;
  if (frequency === "head") source = { kind: frequency };
  else if (frequency === "file") {
    if (!path.trim()) return;
    source = { kind: frequency, path: path.trim() };
  } else if (frequency === "once") {
    if (!at) return;
    source = { kind: frequency, at, zone: zone.trim() };
  } else {
    let rule = expression.trim();
    if (frequency !== "cron") {
      if (
        !/^([0-1]\d|2[0-3]):[0-5]\d$/.test(f.time) ||
        (frequency === "weekly" && !days.length)
      )
        return;
      const [h, m] = f.time.split(":").map(Number);
      rule = [
        m,
        h,
        "*",
        "*",
        frequency === "daily" ? "*" : [...days].sort().join(","),
      ].join(" ");
    }
    if (!rule) return;
    source = { kind: "cron", expression: rule, zone: zone.trim() };
  }
  return {
    source,
    missed: event ? "skip" : missed,
    maxRunsPerHour,
    maxModelCallsPerHour,
    releases: frequency === "once" ? [] : [...f.releases],
  };
}
export function noteFor(note: string, zh: boolean): string {
  const messages: Record<string, [string, string]> = {
    change: ["已检测到变化", "Change detected"],
    onTime: ["按时触发", "On time"],
    latest: ["已补跑最近一次", "Latest slot recovered"],
    skipped: ["已跳过错过的时段", "Missed slot skipped"],
    limit: ["已达触发限额", "Trigger limit reached"],
    busy: ["上次仍在运行，已跳过", "Skipped while busy"],
    changed: ["流程有变动，需重新确认", "Review the changed workflow"],
    binding: ["工作区或接收方有变动", "Check workspace and recipients"],
    dstGap: ["夏令时跳过一个时段", "DST gap skipped"],
  };
  return messages[note]?.[zh ? 0 : 1] ?? "";
}
