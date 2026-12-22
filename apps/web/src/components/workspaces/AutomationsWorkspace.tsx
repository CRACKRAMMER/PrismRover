import { useEffect, useState } from "react";
import {
  Clock,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Save,
  Settings,
  Trash2,
  Zap,
} from "lucide-react";
import { Tag } from "@crackrammer/prism-design-react";
import type { AutomationTrigger } from "@prism-rover/protocol";
import { Action, Choice, Field, TextField } from "@/components/ui/Controls";
import { ExpandSidebar, ResumePanel } from "@/components/canvas/WorkspaceStart";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";

const CRON_PRESETS = [
  { labelZh: "每小时整点", labelEn: "Hourly", spec: "0 * * * *" },
  { labelZh: "工作日 09:00", labelEn: "Weekdays 9am", spec: "0 9 * * 1-5" },
  { labelZh: "每天 18:00", labelEn: "Daily 6pm", spec: "0 18 * * *" },
  { labelZh: "每周一 10:00", labelEn: "Monday 10am", spec: "0 10 * * 1" },
];

export function AutomationsWorkspace() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const transport = useWorkbenchStore((s) => s.transport);
  const repos = useWorkbenchStore((s) => s.repos);
  const desk = useWorkbenchStore((s) => s.desk);
  const refreshDesk = useWorkbenchStore((s) => s.refreshDesk);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const openSettings = useWorkbenchStore((s) => s.openSettings);
  const showToast = useWorkbenchStore((s) => s.showToast);

  const triggers = useV2Store((s) => s.automationTriggers);
  const bots = useV2Store((s) => s.bots);
  const refreshTriggers = useV2Store((s) => s.refreshAutomationTriggers);
  const upsertTrigger = useV2Store((s) => s.upsertAutomationTrigger);
  const deleteTrigger = useV2Store((s) => s.deleteAutomationTrigger);
  const refreshBots = useV2Store((s) => s.refreshBots);

  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<AutomationTrigger["kind"]>("cron");
  const [spec, setSpec] = useState("0 9 * * 1-5");
  const [ownerId, setOwnerId] = useState("");
  const [prompt, setPrompt] = useState("");

  useEffect(() => {
    void refreshTriggers();
    void refreshDesk();
    void refreshBots();
  }, [refreshTriggers, refreshDesk, refreshBots]);

  const handleSaveTrigger = async () => {
    if (!name.trim() || !prompt.trim()) return;
    await upsertTrigger({
      id: "trg_" + Math.random().toString(36).slice(2, 10),
      repoId: ownerId || undefined,
      name: name.trim(),
      kind,
      spec: spec.trim(),
      prompt: prompt.trim(),
      provider: "codex",
      enabled: true,
      createdAt: new Date().toISOString(),
    });
    setCreating(false);
    setName("");
    setPrompt("");
  };

  const toggleTrigger = async (tr: AutomationTrigger) => {
    await upsertTrigger({ ...tr, enabled: !tr.enabled });
  };

  const toggleDeskJob = async (jobId: string, currentlyEnabled: boolean) => {
    try {
      await transport.call("desk.edit", {
        action: currentlyEnabled ? "job.pause" : "job.resume",
        id: jobId,
      });
      await refreshDesk();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const deleteDeskJob = async (jobId: string) => {
    try {
      await transport.call("desk.edit", { action: "job.delete", id: jobId });
      await refreshDesk();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const deskJobs = desk?.jobs ?? [];

  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Header */}
      <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 sm:px-5">
        <div className="flex min-w-0 items-center gap-2">
          <ExpandSidebar />
          <Clock className="h-4 w-4 shrink-0 text-[var(--accent-sky)]" />
          <h2 className="truncate text-[13.5px] font-semibold tracking-tight text-[var(--text-primary)]">
            {zh ? "定时与自动化" : "Automations"}
          </h2>
          <span className="hidden text-[11.5px] text-[var(--text-muted)] md:inline">
            {zh
              ? "Cron 定时巡检、事件触发器与会话计划任务"
              : "Cron schedules, event triggers & recurring jobs"}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Action
            type="button"
            title={zh ? "刷新" : "Refresh"}
            onClick={() => {
              void refreshTriggers();
              void refreshDesk();
            }}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </Action>
          <Action
            type="button"
            onClick={() => openSettings("schedules")}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Settings className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">
              {zh ? "高级计划设置" : "Schedule Settings"}
            </span>
          </Action>
          {!viewOnly && (
            <Action
              type="button"
              onClick={() => setCreating((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--btn-primary-fg)]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{zh ? "新建定时触发器" : "New Trigger"}</span>
            </Action>
          )}
          <ResumePanel />
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6">
        <div className="mx-auto max-w-4xl space-y-6">
          {/* Create Cron/Event Trigger Form */}
          {creating && !viewOnly && (
            <section className="space-y-3 rounded-xl border border-[var(--accent-sky)]/45 bg-[var(--bg-surface)] p-4">
              <div className="text-[13px] font-semibold text-[var(--text-primary)]">
                {zh ? "新建定时 / 事件触发器" : "Create Automation Trigger"}
              </div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <Field
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={zh ? "任务名称（如：工作日晨间巡检）" : "Trigger name"}
                  className="sm:col-span-2"
                />
                <Choice
                  value={kind}
                  onChange={(e) =>
                    setKind(e.target.value as AutomationTrigger["kind"])
                  }
                >
                  <option value="cron">{zh ? "Cron 定时" : "Cron Schedule"}</option>
                  <option value="git_hook">Git Hook</option>
                  <option value="file_watch">{zh ? "文件变更" : "File Watch"}</option>
                  <option value="ci_failure">{zh ? "CI 失败" : "CI Failure"}</option>
                  <option value="webhook">Webhook</option>
                </Choice>
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <label className="space-y-1 text-[11.5px] text-[var(--text-secondary)]">
                  <span>
                    {kind === "cron"
                      ? zh
                        ? "5 段 Cron 表达式 (分 时 日 月 周)"
                        : "5-field Cron (min hr dom mon dow)"
                      : zh
                        ? "匹配规则 / 模式"
                        : "Pattern / Spec"}
                  </span>
                  <Field
                    value={spec}
                    onChange={(e) => setSpec(e.target.value)}
                    placeholder="0 9 * * 1-5"
                    className="font-mono-num"
                  />
                </label>

                <label className="space-y-1 text-[11.5px] text-[var(--text-secondary)]">
                  <span>{zh ? "绑定项目或 Bot（可选）" : "Target Repo / Bot (optional)"}</span>
                  <Choice value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
                    <option value="">{zh ? "默认当前活跃线程" : "Default active thread"}</option>
                    {repos.map((r) => (
                      <option key={r.id} value={r.id}>
                        {zh ? "项目 · " : "Repo · "}
                        {r.name}
                      </option>
                    ))}
                    {bots.map((b) => (
                      <option key={b.id} value={`bot:${b.id}`}>
                        Bot · {b.name}
                      </option>
                    ))}
                  </Choice>
                </label>
              </div>

              {kind === "cron" && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="text-[var(--text-muted)]">
                    {zh ? "常用预设：" : "Presets:"}
                  </span>
                  {CRON_PRESETS.map((p) => (
                    <Action
                      key={p.spec}
                      type="button"
                      onClick={() => setSpec(p.spec)}
                      className="font-mono-num rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      {zh ? p.labelZh : p.labelEn} ({p.spec})
                    </Action>
                  ))}
                </div>
              )}

              <TextField
                rows={3}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder={
                  zh
                    ? "触发后自动发送给 Agent 的提示词…"
                    : "Prompt dispatched automatically when triggered…"
                }
              />

              <div className="flex justify-end gap-1.5">
                <Action type="button" onClick={() => setCreating(false)}>
                  {zh ? "取消" : "Cancel"}
                </Action>
                <Action
                  type="button"
                  disabled={!name.trim() || !prompt.trim()}
                  onClick={() => void handleSaveTrigger()}
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--btn-primary-fg)] disabled:opacity-40"
                >
                  <Save className="h-3.5 w-3.5" />
                  <span>{zh ? "保存触发器" : "Save Trigger"}</span>
                </Action>
              </div>
            </section>
          )}

          {/* Section 1: Cron & Event Automation Triggers */}
          <section className="space-y-2.5">
            <div className="flex items-center gap-2">
              <Zap className="h-4 w-4 text-[var(--accent-sky)]" />
              <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                {zh
                  ? `Cron 与事件触发器 (${triggers.length})`
                  : `Cron & Event Triggers (${triggers.length})`}
              </h3>
            </div>
            {triggers.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-[12px] text-[var(--text-muted)]">
                {zh
                  ? "暂无 Cron 或事件触发器。点击右上角「新建定时触发器」，或让 Rover 帮你自动创建。"
                  : "No cron or event triggers yet. Create one above or ask Rover to schedule one."}
              </div>
            ) : (
              <div className="space-y-2">
                {triggers.map((tr) => (
                  <div
                    key={tr.id}
                    className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-[12.5px] text-[var(--text-primary)]">
                          {tr.name}
                        </span>
                        <Tag color={tr.enabled ? "success" : "default"}>
                          {tr.enabled ? (zh ? "已启用" : "Active") : (zh ? "已暂停" : "Paused")}
                        </Tag>
                        <Tag color="primary">
                          <span className="font-mono-num">
                            {tr.kind} · {tr.spec || "*"}
                          </span>
                        </Tag>
                      </div>
                      <p className="text-[12px] text-[var(--text-secondary)]">
                        {tr.prompt}
                      </p>
                      {tr.lastRunAt && (
                        <div className="font-mono-num text-[10.5px] text-[var(--text-muted)]">
                          {zh ? "上次执行：" : "Last run: "}
                          {tr.lastRunAt} {tr.lastStatus ? `(${tr.lastStatus})` : ""}
                        </div>
                      )}
                    </div>
                    {!viewOnly && (
                      <div className="flex shrink-0 items-center gap-1">
                        <Action
                          type="button"
                          title={tr.enabled ? (zh ? "暂停" : "Pause") : (zh ? "启用" : "Resume")}
                          onClick={() => void toggleTrigger(tr)}
                          className="rounded-md p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          {tr.enabled ? (
                            <Pause className="h-3.5 w-3.5" />
                          ) : (
                            <Play className="h-3.5 w-3.5" />
                          )}
                        </Action>
                        <Action
                          type="button"
                          title={zh ? "删除" : "Delete"}
                          onClick={() => void deleteTrigger(tr.id)}
                          className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-rose)]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Action>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Section 2: Session-Bound Desk Schedules */}
          <section className="space-y-2.5 pb-6">
            <div className="flex items-center gap-2">
              <Clock className="h-4 w-4 text-[var(--accent-amber)]" />
              <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                {zh
                  ? `会话级计划任务 (${deskJobs.length})`
                  : `Session Scheduled Jobs (${deskJobs.length})`}
              </h3>
            </div>
            {deskJobs.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-5 text-center text-[12px] text-[var(--text-muted)]">
                {zh
                  ? "暂无会话级定时任务。可在具体会话菜单或「高级计划设置」中创建按日/按周定时任务。"
                  : "No session schedules yet. Add recurring daily/weekly tasks in Schedule Settings."}
              </div>
            ) : (
              <div className="space-y-2">
                {deskJobs.map((job) => (
                  <div
                    key={job.id}
                    className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Action
                          type="button"
                          onClick={() => job.threadId && void selectThread(job.threadId)}
                          className="font-semibold text-[12.5px] text-[var(--text-primary)] hover:underline"
                        >
                          {job.name}
                        </Action>
                        <Tag color={job.enabled ? "success" : "default"}>
                          {job.enabled ? (zh ? "运行中" : "Enabled") : (zh ? "已暂停" : "Paused")}
                        </Tag>
                        <Tag color="primary">
                          <span className="font-mono-num">{job.every}</span>
                        </Tag>
                      </div>
                      <p className="text-[12px] text-[var(--text-secondary)]">
                        {job.text}
                      </p>
                      <div className="font-mono-num text-[10.5px] text-[var(--text-muted)]">
                        {job.next > 0
                          ? `${zh ? "下次执行：" : "Next: "}${new Date(job.next * 1000).toLocaleString()}`
                          : ""}
                        {job.history?.length
                          ? ` · ${job.history.length} ${zh ? "次记录" : "runs"}`
                          : ""}
                      </div>
                    </div>
                    {!viewOnly && (
                      <div className="flex shrink-0 items-center gap-1">
                        <Action
                          type="button"
                          title={job.enabled ? (zh ? "暂停" : "Pause") : (zh ? "恢复" : "Resume")}
                          onClick={() => void toggleDeskJob(job.id, job.enabled)}
                          className="rounded-md p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          {job.enabled ? (
                            <Pause className="h-3.5 w-3.5" />
                          ) : (
                            <Play className="h-3.5 w-3.5" />
                          )}
                        </Action>
                        <Action
                          type="button"
                          title={zh ? "删除" : "Delete"}
                          onClick={() => void deleteDeskJob(job.id)}
                          className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-rose)]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Action>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </main>
  );
}
