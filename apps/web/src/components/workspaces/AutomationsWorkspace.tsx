import { lazy, Suspense, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Bot,
  CalendarClock,
  Clock3,
  Plus,
  RefreshCw,
  Users,
  Workflow,
  Zap,
} from "lucide-react";
import { Action } from "@/components/ui/Controls";
import { ExpandSidebar, ResumePanel } from "@/components/canvas/WorkspaceStart";
import { useWorkflowTarget } from "../automation/workflowInbox";
import { workspaceNavigation } from "@/store/workspaceNavigation";
import { useWorkbenchStore as store, type AutomationsTab } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";
import { connectedHost } from "@/store/hostStatus.logic";
import { useAnchoredMenu } from "../ui/useAnchoredMenu";
import {
  EditorSurface,
  OrchestrationContext,
  type EditIntent,
  type EditorTab,
} from "../automation/orchestration";
import type { DesignKind } from "../automation/editorHistory.logic";
import type { ActivityRow } from "../automation/activity.logic";
import { RunHistory } from "../automation/RunHistory";
import "./orchestration.css";

const WorkflowsPanel = lazy(() =>
  import("../modals/WorkflowsPanel").then((m) => ({ default: m.WorkflowsPanel })),
);
const TriggerPanel = lazy(() =>
  import("../automation/TriggerPanel").then((m) => ({ default: m.TriggerPanel })),
);
const Schedules = lazy(() =>
  import("../automation/Schedules").then((m) => ({ default: m.Schedules })),
);
const BotsWorkspace = lazy(() =>
  import("./BotsWorkspace").then((m) => ({ default: m.BotsWorkspace })),
);
const Swarm = lazy(() => import("./SwarmView").then((m) => ({ default: m.SwarmView })));
const tabs: AutomationsTab[] = ["runs", "workflows", "swarm", "triggers", "bots"];

export function AutomationsWorkspace() {
  const zh = store((s) => s.locale === "zh");
  const t = (cn: string, en: string) => (zh ? cn : en);
  const subTab = store((s) => s.automationsTab);
  const setTab = store((s) => s.setAutomationsTab);
  const online = !!store(connectedHost);
  const control = store((s) => s.access === "control");
  const owner = store((s) => s.canManageAgents) && control;
  const host = store((s) => s.transport);
  const target = useWorkflowTarget();
  const [menu, expand] = useState<{ anchor: HTMLElement; page: string } | null>(null);
  const popup = useAnchoredMenu(menu, () => expand(null));
  const [editor, request] = useState<EditIntent | null>(null);
  const [editing, showEditor] = useState<DesignKind | null>(null);
  const content = useRef<HTMLDivElement>(null);
  const labels = {
    runs: t("运行记录", "Runs"),
    workflows: t("工作流", "Workflows"),
    swarm: "Swarm",
    triggers: t("触发器", "Triggers"),
    bots: t("角色", "Roles"),
  };
  const choices: [EditorTab, typeof Bot, string, string, EditIntent["variant"]?][] = [
    ["workflows", Workflow, t("工作流", "Workflow"), t("按指定步骤执行", "Run predefined steps")],
    [
      "swarm",
      Users,
      t("Swarm 协作", "Swarm"),
      t("动态分工，共同完成目标", "Divide work toward a shared goal"),
    ],
    [
      "triggers",
      Clock3,
      t("触发器", "Trigger"),
      t("按时间或事件启动", "Start on a schedule or event"),
    ],
    [
      "triggers",
      CalendarClock,
      t("会话定时任务", "Chat schedule"),
      t("按会话配置定时发送消息", "Schedule a prompt using a session’s settings"),
      "schedule",
    ],
    [
      "bots",
      Bot,
      t("角色", "Role"),
      t("规定助手的职责和权限", "Define an assistant’s role and access"),
    ],
  ];
  const available = (tab: EditorTab) => online && (tab === "swarm" ? control : owner);
  const go = (tab: AutomationsTab) => {
    expand(null);
    request(null);
    setTab(tab);
  };
  const intent = (
    tab: EditorTab,
    anchor?: EditIntent["anchor"],
    variant?: EditIntent["variant"],
  ) => {
    go(tab);
    let consumed = false;
    const entry: EditIntent = {
      tab,
      anchor,
      variant,
      open: () => {
        if (consumed) return;
        consumed = true;
        request((previous) => (previous === entry ? null : previous));
      },
    };
    request(entry);
  };
  const open = (row: ActivityRow) => {
    if (host !== store.getState().transport || !connectedHost(store.getState())) return;
    if (row.type === "swarm") {
      workspaceNavigation(host).getState().selectSwarm(row.id);
      go("swarm");
    } else if (
      row.type === "job" &&
      row.thread &&
      store.getState().threads.some((th) => th.id === row.thread)
    ) {
      void store.getState().selectThread(row.thread);
    } else if (row.type !== "workflow") {
      intent(row.type === "clock" ? "workflows" : "triggers", { type: row.type, id: row.id });
    }
  };
  useLayoutEffect(() => {
    if (!editor || subTab !== editor.tab) return;
    const pane = content.current;
    if (!pane || !editor.anchor) return;
    // Data can arrive after Suspense resolves. Use an exact object ID, never
    // the first similarly named job on this host.
    const { type, id } = editor.anchor;
    const key = type === "job" ? "job" : type === "trigger" ? "trigger" : "template";
    const focus = () => {
      const el = [...pane.querySelectorAll<HTMLElement>("[data-" + key + "]")].find(
        (e) => e.dataset[key] === id,
      );
      if (!el) return false;
      el.tabIndex = -1;
      el.focus({ preventScroll: true });
      el.scrollIntoView({ block: "center" });
      editor.open();
      return true;
    };
    if (focus()) return;
    const watch = new MutationObserver(focus);
    watch.observe(pane, { subtree: true, childList: true });
    const timer = setTimeout(() => {
      if (!focus()) {
        editor.open();
        store
          .getState()
          .showToast(
            zh ? "记录已更新，请刷新后重试。" : "Record changed. Refresh and retry.",
            "info",
          );
      }
    }, 6000);
    return () => {
      clearTimeout(timer);
      watch.disconnect();
    };
  }, [editor, subTab, zh]);
  useLayoutEffect(() => {
    if (!control || !online) {
      expand(null);
      request(null);
    }
  }, [control, online]);
  const review = target && subTab === "workflows";
  const detail = review || editing;
  useLayoutEffect(() => {
    if (!review) content.current?.querySelector(".orchestration-scroll")?.scrollTo(0, 0);
  }, [editing, review]);
  return (
    <section aria-label={t("编排", "Orchestration")} className="orchestration" data-view={subTab}>
      {!review && (
        <>
          <header className="auto-breadcrumb">
            <ExpandSidebar />
            <button
              className="auto-back"
              type="button"
              onClick={() => store.getState().setWorkspaceView("chat")}
            >
              <ArrowLeft size={15} />
              {t("返回会话", "Back to chat")}
            </button>
            <ResumePanel />
          </header>
          {!editing && (
            <div className="auto-heading auto-column">
              <div>
                <h1>{t("编排", "Orchestration")}</h1>
                {online && control && (
                  <Action
                    type="button"
                    className="auto-new"
                    data-testid="orchestration-new"
                    aria-haspopup="menu"
                    aria-expanded={!!menu}
                    onClick={(e) => expand(menu ? null : { anchor: e.currentTarget, page: "new" })}
                  >
                    <Plus size={15} />
                    {t("新建", "New")}
                  </Action>
                )}
                {menu && (
                  <div
                    ref={popup}
                    role="menu"
                    data-align="end"
                    className="workspace-overview auto-menu"
                    aria-label={t("选择编排方式", "Choose how to work")}
                  >
                    <p>{t("选择编排方式", "Choose how to work")}</p>
                    {choices.map(([id, Icon, label, desc, variant]) => (
                      <Action
                        role="menuitem"
                        type="button"
                        key={variant ?? id}
                        data-testid={"create-" + (variant ?? id)}
                        disabled={!available(id)}
                        onKeyDown={(e) => {
                          if (e.key === "ArrowRight") {
                            e.preventDefault();
                            e.currentTarget.click();
                          }
                        }}
                        onClick={() => {
                          if (available(id)) intent(id, undefined, variant);
                        }}
                        className="model-row"
                      >
                        <Icon size={17} />
                        <span>
                          {label}
                          <small>
                            {available(id) ? desc : t("仅主机可新建", "Create on host")}
                          </small>
                        </span>
                      </Action>
                    ))}
                  </div>
                )}
              </div>
              <nav
                role="tablist"
                data-testid="automations-subtabs"
                aria-label={t("编排", "Orchestration")}
                onKeyDown={(e) => {
                  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
                  const i = tabs.indexOf(subTab);
                  const index = {
                    Home: 0,
                    End: tabs.length - 1,
                    ArrowLeft: (i + tabs.length - 1) % tabs.length,
                    ArrowRight: (i + 1) % tabs.length,
                  }[e.key];
                  if (index === undefined) return;
                  e.preventDefault();
                  e.currentTarget.querySelectorAll<HTMLElement>("[role=tab]")[index]?.focus();
                  go(tabs[index]);
                }}
              >
                {tabs.map((id) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    id={"orchestration-" + id}
                    aria-controls="orchestration-view"
                    data-testid={"automations-subtab-" + id}
                    tabIndex={id === subTab ? 0 : -1}
                    aria-selected={id === subTab}
                    onClick={() => go(id)}
                  >
                    {labels[id]}
                  </button>
                ))}
              </nav>
            </div>
          )}
        </>
      )}
      <div
        className="auto-content"
        ref={content}
        id="orchestration-view"
        role={detail ? undefined : "tabpanel"}
        aria-labelledby={detail ? undefined : "orchestration-" + subTab}
      >
        <EditorSurface.Provider value={showEditor}>
          <OrchestrationContext.Provider value={editor?.tab === subTab ? editor : null}>
            <Suspense
              fallback={
                <p className="auto-column" role="status">
                  {t("正在加载…", "Loading…")}
                </p>
              }
            >
              {subTab === "runs" && (
                <div className="orchestration-scroll">
                  <div className="auto-column">
                    <RunHistory open={open} />
                  </div>
                </div>
              )}
              {subTab === "swarm" && <Swarm />}
              {subTab === "bots" && <BotsWorkspace onSwitchToTriggers={() => go("triggers")} />}
              {subTab === "workflows" && (
                <div className="orchestration-scroll">
                  <div className="auto-column">
                    <WorkflowsPanel />
                  </div>
                </div>
              )}
              {subTab === "triggers" && (
                <div className="orchestration-scroll">
                  <div className="auto-column">
                    {!editing && (
                      <div className="activity-intro">
                        <Zap size={15} />
                        <p>
                          {t(
                            "时间或事件到达时，主机按已授权的规则启动任务。",
                            "The host runs authorized rules on a schedule or event.",
                          )}
                        </p>
                        <Action
                          className="auto-back"
                          aria-label={t("刷新触发器", "Refresh triggers")}
                          disabled={!online}
                          onClick={() => {
                            void useV2Store.getState().refreshAutomationTriggers();
                            void store.getState().refreshDesk();
                          }}
                        >
                          <RefreshCw size={15} />
                        </Action>
                      </div>
                    )}
                    {editing !== "schedule" && <TriggerPanel />}
                    {editing !== "trigger" && <Schedules />}
                  </div>
                </div>
              )}
            </Suspense>
          </OrchestrationContext.Provider>
        </EditorSurface.Provider>
      </div>
    </section>
  );
}
