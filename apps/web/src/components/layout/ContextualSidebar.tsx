import {connectedHost} from "@/store/hostStatus.logic";
import { useEffect } from "react";
import {
  Activity,
  BarChart3,
  Bot,
  Clock,
  DollarSign,
  GitBranch,
  Layers,
  Network,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  Workflow,
} from "lucide-react";
import { workspaceNavigation } from "@/store/workspaceNavigation";
import { Action } from "@/components/ui/Controls";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";
import {
  computeBudgetProgress,
  formatCompactTokens,
  formatUsd,
} from "@/components/workspaces/usageAnalytics.logic";

/**
 * Contextual left-sidebar body shown when the user switches out of the Chats
 * workbench into Automations, Swarm, or Total Usage, replacing the irrelevant
 * repo/thread tree with mode-specific navigation and live status.
 */
export function ContextualSidebar({
  onNavigate,
}: {
  onNavigate?: () => void;
}) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const workspaceView = useWorkbenchStore((s) => s.workspaceView);
  const automationsTab = useWorkbenchStore((s) => s.automationsTab);
  const setAutomationsTab = useWorkbenchStore((s) => s.setAutomationsTab);
  const openSettings = useWorkbenchStore((s) => s.openSettings);
  const transport = useWorkbenchStore((s) => s.transport);
  const desk = useWorkbenchStore((s) => s.desk);

  const bots = useV2Store((s) => s.bots);
  const automationTriggers = useV2Store((s) => s.automationTriggers);
  const summaryNode=useWorkbenchStore(connectedHost);
  const usageSummary=useV2Store(s=>summaryNode&&s.usageHost===summaryNode?s.usageSummary:null);
  const refreshUsageSummary = useV2Store((s) => s.refreshUsageSummary);

  const useNav = workspaceNavigation(transport);
  const swarms = useNav(s => s.sessions);
  const loadingSwarms = useNav(s => s.loading);
  const current = useNav(s => s.focus.id);
  const {selectSwarm, selectBot} = useNav.getState();

  useEffect(() => {
    if (workspaceView === "usage") {
      void refreshUsageSummary();
    }
  }, [workspaceView, refreshUsageSummary]);

  if (workspaceView === "automations") {
    const triggerCount = (desk?.jobs?.length ?? 0) + automationTriggers.length;
    const items = [
      {
        id: "bots" as const,
        icon: Bot,
        label: zh ? "Bots 角色" : "Bots",
        desc: zh ? "专属岗位助理与看板" : "Persona agents & boards",
        count: bots.length,
      },
      {
        id: "triggers" as const,
        icon: Clock,
        label: zh ? "定时与事件触发" : "Triggers & Schedules",
        desc: zh ? "Cron、CI/PR 与 Webhook" : "Cron, CI/PR & webhooks",
        count: triggerCount,
      },
      {
        id: "workflows" as const,
        icon: Workflow,
        label: zh ? "工作流" : "Workflows",
        desc: zh ? "可恢复多步编排与审批" : "Resumable multi-step pipelines",
      },
    ];
    return (
      <div
        data-testid="contextual-sidebar-automations"
        className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 py-2"
      >
        <div className="px-1.5 text-[10.5px] font-semibold tracking-wide text-[var(--text-muted)] uppercase">
          {zh ? "自动化中心" : "Automations"}
        </div>
        <div className="space-y-1">
          {items.map((item) => {
            const Icon = item.icon;
            const active = automationsTab === item.id;
            return (
              <Action
                key={item.id}
                type="button"
                aria-current={active ? "page" : undefined}
                onClick={() => {
                  setAutomationsTab(item.id);
                  onNavigate?.();
                }}
                className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors ${
                  active
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs ring-1 ring-[var(--border-subtle)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <Icon
                    size={14}
                    className={
                      active
                        ? "shrink-0 text-[var(--accent-sky)]"
                        : "shrink-0 text-[var(--text-muted)]"
                    }
                  />
                  <div className="min-w-0">
                    <div className="truncate text-[12px] font-medium">
                      {item.label}
                    </div>
                    <div className="truncate text-[10px] text-[var(--text-muted)]">
                      {item.desc}
                    </div>
                  </div>
                </div>
                {item.count !== undefined && item.count > 0 && (
                  <span className="font-mono-num shrink-0 rounded-full bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                    {item.count}
                  </span>
                )}
              </Action>
            );
          })}
        </div>

        {bots.length > 0 && (
          <div className="mt-2 space-y-1">
            <div className="px-1.5 text-[10.5px] font-semibold tracking-wide text-[var(--text-muted)] uppercase">
              {zh ? "已配置 Bots" : "Configured Bots"}
            </div>
            {bots.slice(0, 12).map((b) => (
              <Action
                key={b.id}
                type="button"
                onClick={() => {
                  setAutomationsTab("bots");
                  selectBot(b.id);
                  onNavigate?.();
                }}
                className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <Bot size={12.5} className="shrink-0 text-[var(--accent-violet)]" />
                  <span className="truncate">{b.name}</span>
                </span>
                <span className="truncate text-[10px] text-[var(--text-muted)]">
                  {b.provider}
                </span>
              </Action>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (workspaceView === "swarm") {
    const activeSwarms = swarms.filter(
      (s) => s.status === "active" || s.status === "paused",
    );
    const pastSwarms = swarms.filter(
      (s) => s.status !== "active" && s.status !== "paused",
    );
    return (
      <div
        data-testid="contextual-sidebar-swarm"
        className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 py-2"
      >
        <div className="flex items-center justify-between px-1.5">
          <span className="text-[10.5px] font-semibold tracking-wide text-[var(--text-muted)] uppercase">
            {zh ? "多框架蜂群" : "Swarms"}
          </span>
          {loadingSwarms && (
            <RefreshCw size={11} className="animate-spin text-[var(--text-muted)]" />
          )}
        </div>
        {swarms.length === 0 ? (
          <div className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-4 text-center text-[11px] text-[var(--text-muted)]">
            {zh
              ? "在右侧创建跨框架蜂群，协调 Codex / Claude / API 并行协作。"
              : "Create a cross-framework swarm on the right to coordinate parallel agents."}
          </div>
        ) : (
          <div className="space-y-2">
            {activeSwarms.length > 0 && (
              <div className="space-y-1">
                <div className="px-1.5 text-[10px] font-medium text-[var(--accent-emerald)]">
                  {zh ? `进行中 (${activeSwarms.length})` : `Active (${activeSwarms.length})`}
                </div>
                {activeSwarms.map((sw) => (
                  <Action
                    key={sw.id}
                    aria-current={current === sw.id ? "page" : undefined}
                    type="button"
                    onClick={() => {
                      selectSwarm(sw.id);
                      onNavigate?.();
                    }}
                    className="flex w-full flex-col gap-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-left hover:bg-[var(--bg-hover)]"
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="flex min-w-0 items-center gap-1.5 text-[12px] font-medium text-[var(--text-primary)]">
                        <Network size={12} className="shrink-0 text-[var(--accent-sky)]" />
                        <span className="truncate">{sw.title}</span>
                      </span>
                      <span className="font-mono-num text-[10px] text-[var(--accent-emerald)]">
                        {sw.usedTurns}/{sw.maxTurns}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 text-[10px] text-[var(--text-muted)]">
                      <span className="flex items-center gap-0.5 truncate">
                        <GitBranch size={10} />
                        {sw.targetBranch || sw.status}
                      </span>
                      <span className="shrink-0">{sw.status}</span>
                    </div>
                  </Action>
                ))}
              </div>
            )}
            {pastSwarms.length > 0 && (
              <div className="space-y-1">
                <div className="px-1.5 text-[10px] font-medium text-[var(--text-muted)]">
                  {zh ? `历史记录 (${pastSwarms.length})` : `History (${pastSwarms.length})`}
                </div>
                {pastSwarms.slice(0, 12).map((sw) => (
                  <Action
                    key={sw.id}
                    aria-current={current === sw.id ? "page" : undefined}
                    type="button"
                    onClick={() => {
                      selectSwarm(sw.id);
                      onNavigate?.();
                    }}
                    className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <span className="truncate">{sw.title}</span>
                    <span className="shrink-0 text-[10px] text-[var(--text-muted)]">
                      {sw.status}
                    </span>
                  </Action>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  if (workspaceView === "usage") {
    const todayCost = usageSummary?.dailyEstimatedCostUsd ?? 0;
    const dailyBudget = usageSummary?.dailyBudgetUsd ?? 0;
    const budget = computeBudgetProgress(todayCost, dailyBudget);
    const totalTokens =
      (usageSummary?.totalInputTokens ?? 0) +
      (usageSummary?.totalOutputTokens ?? 0);

    const jumpSection = (testId: string) => {
      document
        .querySelector(`[data-testid="${testId}"]`)
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
      onNavigate?.();
    };

    return (
      <div
        data-testid="contextual-sidebar-usage"
        className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-2 py-2"
      >
        <div className="px-1.5 text-[10.5px] font-semibold tracking-wide text-[var(--text-muted)] uppercase">
          {zh ? "总用量概览" : "Usage Overview"}
        </div>

        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 space-y-2">
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-[var(--text-muted)]">
              {zh ? "今日费用" : "Today"}
            </span>
            <span className="font-mono-num font-semibold text-[var(--text-primary)]">
              {usageSummary?formatUsd(todayCost):"—"}
              {budget.hasBudget ? ` / ${formatUsd(dailyBudget)}` : ""}
            </span>
          </div>
          {budget.hasBudget && (
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-elevated)]">
              <div
                className={`h-full rounded-full ${
                  budget.tone === "rose"
                    ? "bg-[var(--accent-rose)]"
                    : budget.tone === "amber"
                      ? "bg-[var(--accent-amber)]"
                      : "bg-[var(--accent-emerald)]"
                }`}
                style={{ width: `${Math.min(100, budget.pct)}%` }}
              />
            </div>
          )}
          <div className="flex items-center justify-between text-[10.5px] text-[var(--text-muted)]">
            <span>{zh ? "累计 Token" : "Total tokens"}</span>
            <span className="font-mono-num text-[var(--text-secondary)]">
              {usageSummary?formatCompactTokens(totalTokens):"—"}
            </span>
          </div>
        </div>

        <div className="space-y-1">
          <div className="px-1.5 text-[10.5px] font-semibold tracking-wide text-[var(--text-muted)] uppercase">
            {zh ? "页面导航" : "Sections"}
          </div>
          {[
            {
              id: "usage-trend-chart",
              icon: BarChart3,
              label: zh ? "消费趋势图" : "Trend chart",
            },
            {
              id: "usage-breakdown-tabs",
              icon: Layers,
              label: zh ? "5 维拆解分析" : "5-way breakdown",
            },
            {
              id: "usage-quota-card",
              icon: ShieldAlert,
              label: zh ? "被动限流配额" : "Rate-limit quota",
            },
            {
              id: "usage-ledger-table",
              icon: Activity,
              label: zh ? "调用明细流水" : "Turn ledger",
            },
          ].map((sec) => {
            const Icon = sec.icon;
            return (
              <Action
                key={sec.id}
                type="button"
                onClick={() => jumpSection(sec.id)}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <Icon size={13} className="shrink-0 text-[var(--text-muted)]" />
                <span className="truncate">{sec.label}</span>
              </Action>
            );
          })}
        </div>

        <div className="mt-1 space-y-1">
          <Action
            type="button"
            onClick={() => {
              openSettings("policy");
              onNavigate?.();
            }}
            className="flex w-full items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-left text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <DollarSign size={13} className="shrink-0 text-[var(--accent-emerald)]" />
            <span className="truncate">
              {zh ? "日预算与策略设置" : "Budget & policy"}
            </span>
          </Action>
          <Action
            type="button"
            onClick={() => {
              openSettings("models");
              onNavigate?.();
            }}
            className="flex w-full items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-left text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <SlidersHorizontal size={13} className="shrink-0 text-[var(--accent-sky)]" />
            <span className="truncate">
              {zh ? "API 单价与辅助模型" : "API pricing & utility model"}
            </span>
          </Action>
        </div>
      </div>
    );
  }

  return null;
}
