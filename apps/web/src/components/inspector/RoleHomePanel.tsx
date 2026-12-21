import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  CircleDashed,
  Loader2,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Zap,
} from "lucide-react";
import { Tag } from "@crackrammer/prism-design-react";
import type { OrchestratorTask } from "@prism-rover/protocol";
import { Action, Field } from "@/components/ui/Controls";
import { roleFor } from "@/components/ui/RolePicker";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";

function Section({
  title,
  count,
  defaultOpen = true,
  accent,
  children,
}: {
  title: string;
  count: number;
  defaultOpen?: boolean;
  accent?: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className="border-b border-[var(--border-subtle)] py-2 last:border-b-0">
      <Action
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-left text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span className="flex items-center gap-1.5">
          {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          <span>{title}</span>
        </span>
        {count > 0 && (
          <Tag
            color={accent === "amber" ? "warning" : accent === "sky" ? "primary" : "default"}
          >
            {count}
          </Tag>
        )}
      </Action>
      {open && <div className="mt-1 space-y-1 px-1">{children}</div>}
    </section>
  );
}

/**
 * Orca-fusion adaptive Role / Bot Home panel:
 * Needs you · In progress · Planned · Closed · Automations.
 * Works identically for Coding Orchestrator threads AND derived Platform 1.4
 * products such as BI Harness (where `codingAgents: false`).
 */
export function RoleHomePanel() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const activeThread = useWorkbenchStore((s) =>
    s.threads.find((t) => t.id === s.activeThreadId),
  );
  const threads = useWorkbenchStore((s) => s.threads);
  const permissions = useWorkbenchStore((s) => s.permissions);
  const questions = useWorkbenchStore((s) => s.questions);
  const desk = useWorkbenchStore((s) => s.desk);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const resolvePermission = useWorkbenchStore((s) => s.resolvePermission);
  const viewOnly = useWorkbenchStore((s) => s.access === "view");

  const needsYou = useV2Store((s) => s.needsYou);
  const tasks = useV2Store((s) => s.orchestratorTasks);
  const triggers = useV2Store((s) => s.automationTriggers);
  const refreshNeedsYou = useV2Store((s) => s.refreshNeedsYou);
  const refreshTasks = useV2Store((s) => s.refreshOrchestratorTasks);
  const upsertTask = useV2Store((s) => s.upsertOrchestratorTask);
  const refreshTriggers = useV2Store((s) => s.refreshAutomationTriggers);

  const [newTitle, setNewTitle] = useState("");
  const [adding, setAdding] = useState(false);

  const role = roleFor(activeThread?.roleId);
  const roleId = activeThread?.roleId ?? "";

  useEffect(() => {
    void refreshNeedsYou();
    void refreshTasks(roleId || undefined);
    void refreshTriggers(activeThread?.repoId);
  }, [roleId, activeThread?.repoId, refreshNeedsYou, refreshTasks, refreshTriggers]);

  const pendingPerms = permissions.filter((p) => p.status === "pending");
  const pendingQuestions = questions.filter((q) => q.status === "pending");
  const workingThreads = threads.filter((t) => t.status === "working");

  const needsYouTasks = tasks.filter((t) => t.status === "needs_you");
  const inProgressTasks = tasks.filter((t) => t.status === "in_progress");
  const plannedTasks = tasks.filter((t) => t.status === "planned");
  const closedTasks = tasks.filter((t) => t.status === "closed");

  const needsCount =
    pendingPerms.length + pendingQuestions.length + needsYouTasks.length +
    needsYou.filter((i) => i.kind === "quota_429" || i.kind === "verification_failed").length;

  const cycleTaskStatus = (task: OrchestratorTask) => {
    const order: OrchestratorTask["status"][] = [
      "planned",
      "in_progress",
      "needs_you",
      "closed",
    ];
    const next = order[(order.indexOf(task.status) + 1) % order.length];
    void upsertTask({
      ...task,
      status: next,
      updatedAt: new Date().toISOString(),
    });
  };

  const handleAddTask = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = newTitle.trim();
    if (!title) return;
    setAdding(true);
    try {
      const now = new Date().toISOString();
      await upsertTask({
        id: "task_" + Math.random().toString(36).slice(2, 10),
        roleId: roleId || undefined,
        threadId: activeThread?.id,
        worktreeId: activeThread?.worktreeId,
        status: "planned",
        title,
        priority: 1,
        createdAt: now,
        updatedAt: now,
      });
      setNewTitle("");
    } finally {
      setAdding(false);
    }
  };

  const jobs = desk?.jobs ?? [];

  return (
    <div className="flex h-full flex-col overflow-y-auto px-2.5 py-2.5 text-[12.5px]">
      {/* Role / Orchestrator Header */}
      <div className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-elevated)] text-[var(--accent-sky)]">
            <Bot className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <div className="truncate font-semibold text-[var(--text-primary)]">
              {role?.name ?? (zh ? "工作台总览" : "Workbench Home")}
            </div>
            <div className="font-mono-num text-[11px] text-[var(--text-muted)]">
              {needsCount} {zh ? "待处理" : "needs you"} · {workingThreads.length + inProgressTasks.length}{" "}
              {zh ? "进行中" : "working"}
            </div>
          </div>
        </div>
        <Action
          type="button"
          title={zh ? "刷新状态" : "Refresh"}
          onClick={() => {
            void refreshNeedsYou();
            void refreshTasks(roleId || undefined);
            void refreshTriggers(activeThread?.repoId);
          }}
          className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </Action>
      </div>

      {/* Needs you */}
      <Section
        title={zh ? "需要你处理" : "Needs you"}
        count={needsCount}
        accent="amber"
        defaultOpen
      >
        {pendingPerms.map((p) => (
          <div
            key={p.id}
            className="flex flex-col gap-1.5 rounded-lg border border-[var(--accent-amber)]/35 bg-[var(--accent-amber)]/8 px-2.5 py-2"
          >
            <div className="flex items-start justify-between gap-2">
              <Action
                type="button"
                onClick={() => void selectThread(p.threadId)}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[12px] font-medium text-[var(--text-primary)] hover:underline"
              >
                <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-[var(--accent-amber)]" />
                <span className="truncate">{p.title || p.command}</span>
              </Action>
              {!viewOnly && (
                <Action
                  type="button"
                  onClick={() => void resolvePermission(p.id, "allow_once")}
                  className="shrink-0 rounded-md bg-[var(--btn-primary-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--btn-primary-fg)]"
                >
                  {zh ? "放行" : "Allow"}
                </Action>
              )}
            </div>
            {p.command && (
              <code className="font-mono-num truncate rounded bg-[var(--bg-code)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                $ {p.command}
              </code>
            )}
          </div>
        ))}
        {pendingQuestions.map((q) => (
          <Action
            key={q.id}
            type="button"
            onClick={() => void selectThread(q.threadId)}
            className="flex w-full items-center gap-2 rounded-lg border border-[var(--accent-violet)]/35 bg-[var(--accent-violet)]/8 px-2.5 py-1.5 text-left text-[12px] hover:bg-[var(--accent-violet)]/14"
          >
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--accent-violet)]" />
            <span className="truncate text-[var(--text-primary)]">
              {q.questions[0]?.prompt || q.title}
            </span>
          </Action>
        ))}
        {needsYou
          .filter((i) => i.kind === "quota_429" || i.kind === "verification_failed")
          .map((item) => (
            <Action
              key={item.id}
              type="button"
              onClick={() => void selectThread(item.threadId)}
              className="flex w-full items-center gap-2 rounded-lg border border-[var(--accent-rose)]/35 bg-[var(--accent-rose)]/8 px-2.5 py-1.5 text-left text-[12px]"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--accent-rose)]" />
              <span className="truncate text-[var(--text-primary)]">{item.title}</span>
            </Action>
          ))}
        {needsYouTasks.map((task) => (
          <Action
            key={task.id}
            type="button"
            onClick={() => cycleTaskStatus(task)}
            className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--bg-hover)]"
          >
            <span className="flex min-w-0 items-center gap-2">
              <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-amber)]" />
              <span className="truncate text-[var(--text-primary)]">{task.title}</span>
            </span>
            {task.sourceRef && (
              <span className="font-mono-num shrink-0 text-[10.5px] text-[var(--text-muted)]">
                {task.sourceRef}
              </span>
            )}
          </Action>
        ))}
        {needsCount === 0 && (
          <div className="px-2 py-1 text-[11.5px] text-[var(--text-muted)]">
            {zh ? "当前无阻塞或待审批项" : "All clear — nothing waiting on you"}
          </div>
        )}
      </Section>

      {/* In progress */}
      <Section
        title={zh ? "进行中" : "In progress"}
        count={workingThreads.length + inProgressTasks.length}
        accent="sky"
        defaultOpen
      >
        {workingThreads.map((th) => (
          <Action
            key={th.id}
            type="button"
            onClick={() => void selectThread(th.id)}
            className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--bg-hover)]"
          >
            <span className="flex min-w-0 items-center gap-2">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent-sky)]" />
              <span className="truncate text-[var(--text-primary)]">{th.title}</span>
            </span>
            <span className="font-mono-num shrink-0 text-[10.5px] text-[var(--text-muted)]">
              +{th.additions} −{th.deletions}
            </span>
          </Action>
        ))}
        {inProgressTasks.map((task) => (
          <Action
            key={task.id}
            type="button"
            onClick={() => cycleTaskStatus(task)}
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--bg-hover)]"
          >
            <Clock className="h-3.5 w-3.5 shrink-0 text-[var(--accent-sky)]" />
            <span className="truncate text-[var(--text-primary)]">{task.title}</span>
          </Action>
        ))}
      </Section>

      {/* Planned */}
      <Section title={zh ? "计划中" : "Planned"} count={plannedTasks.length} defaultOpen>
        {plannedTasks.map((task) => (
          <Action
            key={task.id}
            type="button"
            onClick={() => cycleTaskStatus(task)}
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--bg-hover)]"
          >
            <CircleDashed className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
            <span className="truncate text-[var(--text-secondary)]">{task.title}</span>
          </Action>
        ))}
        {!viewOnly && (
          <form onSubmit={(e) => void handleAddTask(e)} className="mt-1.5 flex items-center gap-1">
            <Field
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder={zh ? "添加待办任务…" : "Add planned task…"}
              className="min-w-0 flex-1 text-[12px]"
            />
            <Action
              type="submit"
              disabled={adding || !newTitle.trim()}
              aria-label={zh ? "添加任务" : "Add task"}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
            >
              <Plus className="h-3.5 w-3.5" />
            </Action>
          </form>
        )}
      </Section>

      {/* Closed */}
      {closedTasks.length > 0 && (
        <Section title={zh ? "已完成" : "Closed"} count={closedTasks.length} defaultOpen={false}>
          {closedTasks.slice(0, 12).map((task) => (
            <Action
              key={task.id}
              type="button"
              onClick={() => cycleTaskStatus(task)}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
            >
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--accent-emerald)]" />
              <span className="truncate line-through">{task.title}</span>
            </Action>
          ))}
        </Section>
      )}

      {/* Automations */}
      <Section
        title={zh ? "自动化与定时任务" : "Automations"}
        count={jobs.length + triggers.length}
        defaultOpen
      >
        {jobs.map((job) => (
          <div
            key={job.id}
            className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-[12px] hover:bg-[var(--bg-hover)]"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <Clock className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              <span className="truncate text-[var(--text-primary)]">{job.name}</span>
            </span>
            <span className="font-mono-num shrink-0 text-[10.5px] text-[var(--text-muted)]">
              {job.every}
            </span>
          </div>
        ))}
        {triggers.map((tr) => (
          <div
            key={tr.id}
            className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-[12px] hover:bg-[var(--bg-hover)]"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <Zap className="h-3.5 w-3.5 shrink-0 text-[var(--accent-sky)]" />
              <span className="truncate text-[var(--text-primary)]">{tr.name}</span>
            </span>
            <span className="font-mono-num shrink-0 text-[10.5px] text-[var(--text-muted)]">
              {tr.kind} · {tr.spec}
            </span>
          </div>
        ))}
        {jobs.length === 0 && triggers.length === 0 && (
          <div className="px-2 py-1 text-[11.5px] text-[var(--text-muted)]">
            {zh ? "暂无自动化触发器" : "No schedules or triggers configured"}
          </div>
        )}
      </Section>
    </div>
  );
}
