import { reviewWorkspace } from "../layout/navigation";
import { useShortcutHint } from "@/shortcuts/bindings";
import { connectedHost } from "@/store/hostStatus.logic";
import { useState, useMemo, useId, useEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  ArrowUpRight,
  BookMarked,
  Bot,
  ChevronRight,
  FolderTree,
  GitCompareArrows,
  GitFork,
  Globe,
  ListChecks,
  MessageSquareDashed,
  Network,
  PanelTop,
  Plug,
  Puzzle,
  Search,
  Settings2,
  SquareTerminal,
  Trophy,
} from "lucide-react";
import { useAnchoredMenu } from "../ui/useAnchoredMenu";
import { Action } from "../ui/Controls";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { features, hasGit } from "@/platform/workspaces";
import { runCommand } from "@/platform/runtime";
import { useLocalPlugins, openPlugin } from "../plugins/catalog";
import { delegationStatus, useDelegationActivity } from "./DelegationCard";
import { formatProviderBadge } from "./delegationCard.logic";
import {
  changeTotals,
  handoffIdentity,
  conversationPlans,
  currentChildren,
  planTitle,
  workspaceActivity,
} from "./workspaceOverview.logic";
import "./overview.css";

type Menu = { anchor: HTMLElement; page: string; target?: string };
export function WorkspaceOverview() {
  const zh = store((s) => s.locale === "zh");
  const key = store((s) =>
    JSON.stringify([s.activeNodeId, s.activeWorktreeId, s.activeThreadId]),
  );
  const [active, set] = useState<(Menu & { scope: string }) | null>(null);
  const label = zh ? "工作区总览" : "Workspace overview";
  const id = useId();
  const visible = active?.scope === key;
  return (
    <>
      <Action
        type="button"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={visible}
        aria-controls={visible ? id : undefined}
        data-testid="more-inspector-tools-btn"
        className="overview-trigger prism-focus"
        onClick={(e) =>
          set(
            visible
              ? null
              : { scope: key, anchor: e.currentTarget, page: "overview" },
          )
        }
      >
        <PanelTop size={16} aria-hidden />
        <span className="drawer-label">{zh ? "总览" : "Overview"}</span>
      </Action>
      {visible &&
        createPortal(
          <MenuBody
            menu={active}
            id={id}
            title={label}
            change={(target) =>
              set(target === null ? null : { ...active, target })
            }
          />,
          active.anchor.closest(".rover-root") ?? document.body,
        )}
    </>
  );
}

function CheckTerminal({threadId, provider, children}: {
  threadId:string; provider:string; children:ReactNode;
}) {
  const transport = store(s => s.transport);
  const zh = store(s => s.locale === "zh");
  const [result, setResult] = useState<{transport: typeof transport; available:boolean}>();
  const launch = provider === "opencode";
  useEffect(() => {
    if (launch) return;
    let cancelled = false;
    const done = (available:boolean) => { if (!cancelled) setResult({transport,available}); };
    void transport.call("context.status", {threadId}).then(status => {
      done(status?.threadId === threadId && status.provider === provider && status.nativeSessionBound === true);
    }).catch(()=>done(false));
    return () => { cancelled = true; };
  }, [launch, provider, threadId, transport]);
  if (launch) return children;
  if (!result || result.transport !== transport) return <p className="overview-hint" role="status">
    {zh ? "正在检查原生会话…" : "Checking native session…"}
  </p>;
  if (!result.available) return <p className="overview-hint" role="alert">
    {zh ? "无法确认原生会话。请继续聊天，或返回总览打开新终端。" : "No verified native session. Continue in chat or open a new terminal from the overview."}
  </p>;
  return children;
}

function MenuBody({
  menu,
  id,
  title,
  change,
}: {
  menu: Menu;
  id: string;
  title: string;
  change: (next: string | null | undefined) => void;
}) {
  const ref = useAnchoredMenu(
    menu,
    () => change(null),
    () => change(undefined),
  );
  const zh = store((s) => s.locale === "zh");
  const tree = store((s) =>
    s.worktrees.find((w) => w.id === s.activeWorktreeId),
  );
  const thread = store((s) => s.threads.find((t) => t.id === s.activeThreadId));
  const events = store((s) =>
    s.activeThreadId ? s.threadEvents[s.activeThreadId] : undefined,
  );
  const ptys = store((s) => s.ptySessions);
  const forwards = store((s) => s.portForwards);
  const diff = store((s) =>
    s.activeWorktreeId ? s.gitDiff[s.activeWorktreeId] : undefined,
  );
  const { catalog, allowed, error } = useLocalPlugins();
  const [more, show] = useState<string[]>([]);
  const [confirmedTarget, setTarget] = useState<string | null>(null);
  const control = store(s => s.access === "control" && !!connectedHost(s));
  const pending = store(s =>
    s.permissions.some(p => p.threadId === thread?.id && p.status === "pending") ||
    s.questions.some(q => q.threadId === thread?.id && q.status === "pending"));
  const handoff = handoffIdentity(thread, control, pending);
  const find = useShortcutHint("find"), terminal = useShortcutHint("terminal"), files = useShortcutHint("file.open");
  const mobile = window.matchMedia("(max-width:767px)").matches;
  const t = (a: string, b: string) => (zh ? a : b);
  const act = store.getState;
  const children = useDelegationActivity(useMemo(() => currentChildren(events ?? []), [events]));
  const plans = useMemo(
    () => Array.from(conversationPlans(events).values()).reverse(),
    [events],
  );
  const { ports, terminals } = workspaceActivity(
    tree?.id ?? "",
    ptys,
    forwards,
  );
  const coding = features.codingAgents && !thread?.roleId;
  const totals = changeTotals(tree, diff);
  function row(
    key: string,
    icon: typeof Bot,
    label: string,
    action: () => void,
    detail?: ReactNode,
    sub = false,
  ) {
    const Icon = icon;
    return (
      <button
        key={key}
        type="button"
        role="menuitem"
        className="model-row"
        title={label}
        aria-haspopup={sub ? "menu" : undefined}
        onKeyDown={(e) => {
          if (sub && e.key === "ArrowRight") {
            e.preventDefault();
            action();
          }
        }}
        onClick={() => {
          if (!sub) change(null);
          action();
        }}
      >
        <Icon size={16} aria-hidden />
        <span>{label}</span>
        {detail}
        {sub && <ChevronRight size={15} />}
      </button>
    );
  }
  function group<T>(name: string, items: T[], render: (item: T) => ReactNode) {
    if (!items.length) return null;
    const all = more.includes(name);
    return (
      <div className="overview-section" role="group" aria-label={name}>
        <div className="overview-heading">
          {name} <small>{items.length}</small>
        </div>
        {(all ? items : items.slice(0, 3)).map(render)}
        {items.length > 3 && (
          <button
            type="button"
            role="menuitem"
            className="model-row overview-all"
            aria-expanded={all}
            onClick={() =>
              show(all ? more.filter((x) => x !== name) : [...more, name])
            }
          >
            {all ? t("收起", "Show less") : t("查看全部", "See all")}
          </button>
        )}
      </div>
    );
  }
  const pluginLabel = t("插件", "Plugins");
  const next = menu.target === "plugins";
  return (
    <div
      className="workspace-overview"
      data-align="end"
      role="menu"
      id={id}
      ref={ref}
      aria-label={title}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === "Home" || e.key === "End") {
          e.preventDefault();
          const rows =
            e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]');
          rows[e.key === "Home" ? 0 : rows.length - 1]?.focus();
        }
      }}
    >
      {menu.target === "handoff" ? (
        <>
          <button className="model-row" type="button" role="menuitem" onClick={() => change(undefined)}>
            <ArrowLeft size={16}/>{t("返回总览", "Back to overview")}
          </button>
          {handoff && confirmedTarget === handoff && thread ? (
            <CheckTerminal key={handoff} provider={thread.provider} threadId={thread.id}>
              <p className="overview-hint">{thread.provider === "opencode"
                ? t("在独立终端新开 OpenCode。此助手不继承当前聊天记录。", "Start OpenCode in a new terminal without chat history.")
                : t("在独立终端接续此助手的原生会话。原聊天和文件保留。", "Resume this assistant’s native session in a separate terminal. Chat and files are preserved.")}</p>
              <button type="button" role="menuitem" className="model-row" onClick={(event) => {
                const s = act();
                const current = s.threads.find(item => item.id === s.activeThreadId);
                const waiting = [...s.permissions,...s.questions].some(item => item.status === "pending" && item.threadId === current?.id);
                event.currentTarget.disabled = true;
                change(null);
                if (handoffIdentity(current, s.access==="control" && !!connectedHost(s), waiting) === handoff)
                  void s.handoffToTerminal(thread.id);
              }}><ArrowUpRight size={16}/>{t("确认打开", "Confirm and open")}</button>
            </CheckTerminal>
          ) : <p role="alert" className="overview-hint">{t("会话已变化，请返回重试。", "Conversation changed. Go back and try again.")}</p>}
        </>
      ) : next ? (
        <>
          <button
            className="model-row"
            role="menuitem"
            onClick={() => change(undefined)}
          >
            <ArrowLeft size={16} />
            {pluginLabel}
          </button>
          {allowed &&
            catalog?.items
              .filter((i) => i.enabled && i.project !== false)
              .flatMap((item) =>
                item.summary.manifest.contributes.commands.map((c) =>
                  row(
                    item.summary.manifest.id + "/" + c.id,
                    Puzzle,
                    c.title,
                    () => openPlugin(item, c.id),
                    <small>{item.summary.manifest.id}</small>,
                  ),
                ),
              )}
          {error && (
            <p role="alert">{t("无法加载插件", "Could not load plugins")}</p>
          )}
          {allowed &&
            row("settings", Settings2, t("管理插件", "Manage plugins"), () =>
              act().openSettings("plugins"),
            )}
        </>
      ) : (
        <>
          <div className="overview-heading">{t("总览", "Overview")}</div>
          {thread && row("find", Search, t("在会话中查找", "Find in thread"), () =>
            window.dispatchEvent(new Event("rover-find-in-thread")),
            !mobile && <small aria-hidden>{find}</small>,
          )}
          {coding &&
            hasGit(tree) &&
            row(
              "diff",
              GitCompareArrows,
              t("Git 更改", "Git changes"),
              reviewWorkspace,
              totals && (
                <strong>
                  <b>+{totals.plus}</b> <i>−{totals.minus}</i>
                </strong>
              ),
            )}
          {row("files", FolderTree, t("文件", "Files"), () =>
            act().setInspectorTab("files"), !mobile && <small aria-hidden>{files}</small>,
          )}
          {features.terminal &&
            row("term", SquareTerminal, t("终端", "Terminal"), () =>
              act().setInspectorTab("pty"), !mobile && <small aria-hidden>{terminal}</small>,
            )}
          {row(
            "browser",
            Globe,
            t("浏览器", "Browser"),
            () => void runCommand("core.browser.open"),
          )}
          {features.terminal && handoff && row("handoff", ArrowUpRight,
            thread?.provider === "opencode" ? t("新开助手终端","New assistant terminal") : t("终端接续","Resume in terminal"),
            () => {setTarget(handoff); change("handoff")}, undefined, true)}
          {!mobile &&
            allowed &&
            row(
              "plugins",
              Puzzle,
              pluginLabel,
              () => change("plugins"),
              undefined,
              true,
            )}
          {group(t("子 Agent", "Subagents"), children, (m) =>
            row(
              m.threadId,
              Bot,
              m.role || formatProviderBadge(m.provider),
              () =>
                act().openDelegation(
                  m.threadId,
                  m.role || formatProviderBadge(m.provider),
                ),
              <small>{delegationStatus(m.status, zh)}</small>,
            ),
          )}
          {features.terminal &&
            group(t("运行中的终端", "Running terminals"), terminals, (p) =>
              row(p.id, SquareTerminal, p.title || p.shell, () => {
                act().setActivePtyId(p.id);
                act().setInspectorTab("pty");
              }),
            )}
          {features.remoteAccess &&
            group(t("端口", "Ports"), ports, (p) =>
              row(
                p.id,
                Network,
                p.label || ":" + p.remotePort,
                () => act().openPortPreview(p.id),
                p.label ? <small>:{p.remotePort}</small> : null,
              ),
            )}
          {group(t("产物", "Artifacts"), plans, (plan) => {
            const label = planTitle(plan, zh);
            return row(String(plan.turn), ListChecks, label, () =>
              act().openPlan(plan.turn, label),
            );
          })}
          {!mobile && coding && (
            <div
              className="overview-section"
              role="group"
              aria-label={t("更多工具", "More tools")}
            >
              {row("race", Trophy, t("并行竞速", "Racing"), () =>
                act().setInspectorTab("racing"),
              )}
              {row(
                "side",
                MessageSquareDashed,
                t("侧聊", "Side chat"),
                () => act().setInspectorTab("sidechat"),
                <small>/btw</small>,
              )}
              {row("memory", BookMarked, t("上下文记忆", "Memory"), () =>
                act().setInspectorTab("memory"),
              )}
              {row("dag", GitFork, t("会话关系", "Session map"), () =>
                act().setInspectorTab("dag"),
              )}
              {hasGit(tree) &&
                row("connectors", Plug, "PR / CI", () =>
                  act().setInspectorTab("connectors"),
                )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
