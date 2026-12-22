import { useCallback, useEffect, useState } from "react";
import {
  CheckCircle2,
  Clock,
  GitBranch,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  XCircle,
} from "lucide-react";
import type { DurableWorkflowRunView, DurableWorkflowView } from "@prism-rover/protocol";
import { Action, Field } from "@/components/ui/Controls";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

export function WorkflowsPanel() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const readOnly = useWorkbenchStore((s) => s.access === "view");
  const repos = useWorkbenchStore((s) => s.repos);
  const activeWorktreeId = useWorkbenchStore((s) => s.activeWorktreeId);
  const showToast = useWorkbenchStore((s) => s.showToast);

  const [workflows, setWorkflows] = useState<DurableWorkflowView[]>([]);
  const [runs, setRuns] = useState<DurableWorkflowRunView[]>([]);
  const [loading, setLoading] = useState(false);
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [verifyCmd, setVerifyCmd] = useState("cargo test");
  const [needApproval, setNeedApproval] = useState(true);
  const [signalNote, setSignalNote] = useState<Record<string, string>>({});

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const transport = useWorkbenchStore.getState().transport;
      const [wfRes, runRes] = await Promise.all([
        transport.call("workflow.list", undefined),
        transport.call("workflow.runs", { limit: 30 }),
      ]);
      setWorkflows(wfRes.workflows ?? []);
      setRuns(runRes.runs ?? []);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const createPreset = async () => {
    if (!name.trim() || readOnly) return;
    const steps: DurableWorkflowView["steps"] = [
      { id: "wt", kind: "worktree_create", title: zh ? "创建隔离 Worktree" : "Create Worktree" },
      {
        id: "agent",
        kind: "agent_prompt",
        title: zh ? "Agent 执行任务" : "Agent Execute",
        prompt: prompt.trim() || name.trim(),
        provider: "codex",
      },
    ];
    if (verifyCmd.trim()) {
      steps.push({
        id: "verify",
        kind: "shell_verify",
        title: zh ? "验证测试" : "Verify Tests",
        command: verifyCmd.trim(),
      });
    }
    if (needApproval) {
      steps.push({
        id: "approve",
        kind: "human_signal",
        title: zh ? "人工确认提交" : "Human Sign-Off",
        prompt: zh ? "检查变更与测试结果后批准提交？" : "Approve diff & commit?",
        signalName: "approve_commit",
        signalTimeoutHours: 72,
      });
    }
    steps.push({
      id: "commit",
      kind: "git_commit",
      title: zh ? "自动提交变更" : "Commit Changes",
      commitMessage: `chore(workflow): ${name.trim()}`,
    });

    try {
      await useWorkbenchStore.getState().transport.call("workflow.upsert", {
        name: name.trim(),
        description: prompt.trim(),
        repoId: repos[0]?.id ?? "",
        baseBranch: repos[0]?.defaultBranch ?? "main",
        steps,
        enabled: true,
      });
      setName("");
      setPrompt("");
      showToast(zh ? "已保存持久化工作流" : "Durable workflow saved", "success");
      await refresh();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const startWorkflow = async (workflowId: string) => {
    try {
      await useWorkbenchStore.getState().transport.call("workflow.start", {
        workflowId,
        worktreeId: activeWorktreeId ?? undefined,
      });
      showToast(zh ? "工作流已启动" : "Workflow started", "info");
      await refresh();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const resolveSignal = async (runId: string, approved: boolean) => {
    try {
      await useWorkbenchStore.getState().transport.call("workflow.signal", {
        runId,
        approved,
        response: signalNote[runId] ?? "",
      });
      showToast(
        approved
          ? zh
            ? "已批准，工作流继续执行"
            : "Approved; workflow resumed"
          : zh
            ? "已拒绝并终止该次运行"
            : "Rejected & cancelled run",
        approved ? "success" : "info",
      );
      await refresh();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  return (
    <div className="space-y-4 text-xs">
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 space-y-2.5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
            <GitBranch size={14} className="text-[var(--accent-sky)]" />
            <span>
              {zh
                ? "持久化可恢复工作流 (Durable Workflows)"
                : "Durable Resumable Workflows"}
            </span>
          </div>
          <Action
            type="button"
            disabled={loading}
            onClick={() => void refresh()}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px]"
          >
            {loading ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
            <span>{zh ? "刷新" : "Refresh"}</span>
          </Action>
        </div>
        <p className="text-[11px] text-[var(--text-muted)]">
          {zh
            ? "每一步状态持久化至 SQLite：支持人工信号挂起（最长 7 天），宿主机重启后自动从断点续跑而不重复执行已完成步骤。"
            : "Step-checkpointed in SQLite: supports DurableDeferred human signals (up to 7 days) and resumes cleanly across daemon restarts."}
        </p>

        {!readOnly && (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Field
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={zh ? "工作流名称（如：夜间测试修复）" : "Workflow name"}
              className="prism-focus rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px]"
            />
            <Field
              value={verifyCmd}
              onChange={(e) => setVerifyCmd(e.target.value)}
              placeholder={zh ? "验证命令（可选，如 cargo test）" : "Verify command (optional)"}
              className="font-mono-num prism-focus rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px]"
            />
            <Field
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder={zh ? "Agent 执行指令" : "Agent prompt"}
              className="prism-focus rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] sm:col-span-2"
            />
            <div className="flex items-center justify-between sm:col-span-2">
              <label className="inline-flex items-center gap-2 text-[11px] text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={needApproval}
                  onChange={(e) => setNeedApproval(e.target.checked)}
                />
                <span>{zh ? "提交前挂起等待人工审批信号 (DurableDeferred)" : "Wait for human approval signal before commit"}</span>
              </label>
              <Action
                type="button"
                disabled={!name.trim()}
                onClick={() => void createPreset()}
                className="inline-flex items-center gap-1 rounded-md bg-[var(--btn-primary-bg)] px-3 py-1.5 text-[11px] text-[var(--btn-primary-fg)] disabled:opacity-50"
              >
                <Plus size={12} />
                <span>{zh ? "新建工作流" : "Create workflow"}</span>
              </Action>
            </div>
          </div>
        )}
      </div>

      {/* Saved Workflow Definitions */}
      {workflows.length > 0 && (
        <div className="space-y-2">
          {workflows.map((wf) => (
            <div
              key={wf.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3"
            >
              <div>
                <div className="font-medium text-[var(--text-primary)]">{wf.name}</div>
                <div className="font-mono-num text-[10.5px] text-[var(--text-muted)]">
                  {wf.steps.map((s) => s.kind).join(" → ")}
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <Action
                  type="button"
                  disabled={readOnly}
                  onClick={() => void startWorkflow(wf.id)}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] text-[var(--accent-emerald)] hover:bg-[var(--bg-hover)]"
                >
                  <Play size={11.5} />
                  <span>{zh ? "启动" : "Run"}</span>
                </Action>
                <Action
                  type="button"
                  disabled={readOnly}
                  onClick={async () => {
                    await useWorkbenchStore.getState().transport.call("workflow.delete", { id: wf.id });
                    await refresh();
                  }}
                  className="rounded-md border border-[var(--border-subtle)] p-1.5 text-[var(--accent-rose)] hover:bg-[var(--accent-rose)]/10"
                >
                  <Trash2 size={11.5} />
                </Action>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Active & Recent Runs */}
      {runs.length > 0 && (
        <div className="space-y-2">
          <div className="text-[11px] font-medium text-[var(--text-muted)]">
            {zh ? "运行记录与挂起审批" : "Workflow Runs & Pending Signals"}
          </div>
          {runs.map(({ run, steps }) => (
            <div
              key={run.id}
              className={`rounded-lg border p-3 space-y-2 ${
                run.status === "waiting_signal"
                  ? "border-[var(--accent-amber)]/50 bg-[var(--accent-amber)]/6"
                  : "border-[var(--border-subtle)] bg-[var(--bg-canvas)]"
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                  {run.status === "completed" ? (
                    <CheckCircle2 size={13} className="text-[var(--accent-emerald)]" />
                  ) : run.status === "failed" || run.status === "cancelled" ? (
                    <XCircle size={13} className="text-[var(--accent-rose)]" />
                  ) : (
                    <Clock size={13} className="text-[var(--accent-amber)]" />
                  )}
                  <span>{run.workflowName || run.workflowId}</span>
                  <span className="font-mono-num rounded bg-[var(--bg-surface)] px-1.5 py-px text-[10px] text-[var(--text-muted)]">
                    {run.status}
                  </span>
                </div>
                <span className="font-mono-num text-[10.5px] text-[var(--text-muted)]">
                  {run.id}
                </span>
              </div>

              <div className="flex flex-wrap gap-1.5">
                {steps.map((st) => (
                  <span
                    key={st.stepIndex}
                    className={`font-mono-num rounded border px-1.5 py-0.5 text-[10px] ${
                      st.status === "completed"
                        ? "border-[var(--accent-emerald)]/40 text-[var(--accent-emerald)]"
                        : st.status === "waiting_signal"
                          ? "border-[var(--accent-amber)]/40 text-[var(--accent-amber)]"
                          : st.status === "failed"
                            ? "border-[var(--accent-rose)]/40 text-[var(--accent-rose)]"
                            : "border-[var(--border-subtle)] text-[var(--text-muted)]"
                    }`}
                  >
                    {st.stepIndex + 1}. {st.title} ({st.status})
                  </span>
                ))}
              </div>

              {run.status === "waiting_signal" && !readOnly && (
                <div className="space-y-2 rounded-md border border-[var(--accent-amber)]/30 bg-[var(--bg-surface)] p-2.5">
                  <div className="font-medium text-[var(--accent-amber)]">
                    {zh ? "挂起等待人工信号: " : "Waiting for human signal: "}
                    {run.signalPrompt || run.waitingSignal}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Field
                      value={signalNote[run.id] ?? ""}
                      onChange={(e) =>
                        setSignalNote((prev) => ({ ...prev, [run.id]: e.target.value }))
                      }
                      placeholder={zh ? "附言（可选）" : "Note (optional)"}
                      className="prism-focus flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-[11px]"
                    />
                    <Action
                      type="button"
                      onClick={() => void resolveSignal(run.id, true)}
                      className="rounded-md bg-[var(--accent-emerald)] px-2.5 py-1 text-[11px] font-medium text-white"
                    >
                      {zh ? "批准续跑" : "Approve & Resume"}
                    </Action>
                    <Action
                      type="button"
                      onClick={() => void resolveSignal(run.id, false)}
                      className="rounded-md border border-[var(--accent-rose)]/40 px-2.5 py-1 text-[11px] text-[var(--accent-rose)]"
                    >
                      {zh ? "拒绝" : "Reject"}
                    </Action>
                  </div>
                </div>
              )}

              {run.lastError && (
                <div className="font-mono-num text-[10.5px] text-[var(--accent-rose)]">
                  {run.lastError}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
