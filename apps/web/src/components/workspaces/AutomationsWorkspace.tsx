import { TriggerPanel } from "@/components/automation/TriggerPanel";
import { useEffect } from "react";
import { Bot, Clock, GitBranch, RefreshCw, Zap } from "lucide-react";
import { Action } from "@/components/ui/Controls";
import { ExpandSidebar, ResumePanel } from "@/components/canvas/WorkspaceStart";
import { Schedules } from "@/components/modals/SessionSettings";
import {useWorkflowTarget} from "../automation/workflowInbox";
import { WorkflowsPanel } from "@/components/modals/WorkflowsPanel";
import { BotsWorkspace } from "./BotsWorkspace";
import { useWorkbenchStore, type AutomationsTab } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";

type AutomationsSubTab = AutomationsTab;

export function AutomationsWorkspace() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const desk = useWorkbenchStore((s) => s.desk);
  const refreshDesk = useWorkbenchStore((s) => s.refreshDesk);
  const target = useWorkflowTarget();
  const subTab = useWorkbenchStore((s) => s.automationsTab);
  const setSubTab = useWorkbenchStore((s) => s.setAutomationsTab);

  const triggers = useV2Store((s) => s.automationTriggers);
  const bots = useV2Store((s) => s.bots);
  const refreshTriggers = useV2Store((s) => s.refreshAutomationTriggers);
  const refreshBots = useV2Store((s) => s.refreshBots);

  useEffect(() => {
    void refreshTriggers();
    void refreshDesk();
    void refreshBots();
  }, [refreshTriggers, refreshDesk, refreshBots]);


  const deskJobsCount = desk?.jobs?.length ?? 0;

  const subTabs: Array<{
    id: AutomationsSubTab;
    label: string;
    icon: typeof Bot;
    count?: number;
  }> = [
    {
      id: "bots",
      label: zh ? "Bots 角色" : "Bots",
      icon: Bot,
      count: bots.length,
    },
    {
      id: "triggers",
      label: zh ? "定时与事件触发器" : "Triggers & Schedules",
      icon: Zap,
      count: triggers.length + deskJobsCount,
    },
    {
      id: "workflows",
      label: zh ? "工作流" : "Workflows",
      icon: GitBranch,
    },
  ];

  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Header + 3 Sub-Tabs */}
      {!(target && subTab === "workflows") && <header className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1 sm:px-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <ExpandSidebar />
          <Clock className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          <h2 className="shrink-0 text-[13px] font-semibold tracking-tight text-[var(--text-primary)]">
            {zh ? "定时与自动化" : "Automations"}
          </h2>

          <div
            role="tablist"
            data-testid="automations-subtabs"
            aria-label={zh ? "自动化模块切换" : "Automations sections"}
            className="inline-flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5"
          >
            {subTabs.map((item) => {
              const Icon = item.icon;
              const active = subTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  data-testid={`automations-subtab-${item.id}`}
                  aria-selected={active}
                  onClick={() => setSubTab(item.id)}
                  className={`prism-focus inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                    active
                      ? "bg-[var(--bg-canvas)] text-[var(--text-primary)] shadow-xs"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span>{item.label}</span>
                  {item.count !== undefined && (
                    <span className="font-mono-num rounded bg-[var(--bg-elevated)] px-1 text-[10px] text-[var(--text-muted)]">
                      {item.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {subTab === "triggers" && (
            <>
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
            </>
          )}
          <ResumePanel />
        </div>
      </header>}

      {/* Sub-tab 1: Bots */}
      {subTab === "bots" && (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <BotsWorkspace
            embedded
            onSwitchToTriggers={() => setSubTab("triggers")}
          />
        </div>
      )}

      {/* Sub-tab 2: Triggers & Desk Schedules */}
      {subTab === "triggers" && (
        <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6">
          <div className="mx-auto max-w-4xl space-y-6">
            <TriggerPanel />
            {/* Section 2: Unified Session-Bound Desk Schedules */}
            <section className="space-y-2.5 pb-6">
              <div className="flex items-center gap-2">
                <Clock className="h-4 w-4 text-[var(--accent-amber)]" />
                <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                  {zh
                    ? `会话级计划任务 (${deskJobsCount})`
                    : `Session Scheduled Jobs (${deskJobsCount})`}
                </h3>
              </div>
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                <Schedules />
              </div>
            </section>
          </div>
        </div>
      )}

      {/* Sub-tab 3: Durable Resumable Workflows */}
      {subTab === "workflows" && (
        <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6">
          <div className="mx-auto max-w-4xl pb-6">
            <WorkflowsPanel />
          </div>
        </div>
      )}
    </main>
  );
}
