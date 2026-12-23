import { FolderAction } from "../modals/Folders";
import { brandName } from "@/platform/workspaces";
import {Outlet} from "@/platform/Outlet";
import { features,hasGit } from "@/platform/workspaces";
import {SessionRow} from "../modals/SessionSettings";
import { createPortal } from "react-dom";
import { useAnchoredMenu } from "../ui/useAnchoredMenu";
import type { Thread, Worktree } from "@prism-rover/protocol";
import { Action } from "@/components/ui/Controls";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Bot,
  Download,
  FolderMinus,
  ChevronDown,
  ChevronRight,
  Clock,
  FolderGit2,
  FolderOpen,
  SquarePen,
  Ellipsis,
  Copy,
  Check,
  GitBranch,
  Monitor,
  Moon,
  PanelLeftClose,
  Plus,
  Radio,
  Search,
  Server,
  Settings,
  ShieldAlert,
  Sparkles,
  Sun,
} from "lucide-react";
import { Tag } from "@crackrammer/prism-design-react";
import { useV2Store } from "@/store/useV2Store";
import { PrismLogo } from "@/components/ui/PrismLogo";
import {
  NodeStatusDot,
  ProviderBadge,
  ThreadStatusDot,
} from "@/components/ui/Badges";
import { platform } from "@/platform";
import { AdoptCliSessionModal } from "../modals/AdoptCliSessionModal";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";
import type { ThemePreference } from "@/theme/useTheme";

const SidebarThreadRow = memo(function SidebarThreadRow({
  thread,
  depth,
  selected,
  onSelect,
}: {
  thread: Thread;
  depth: number;
  selected: boolean;
  onSelect: (threadId: string, alreadySelected: boolean) => void;
}) {
  return (
    <SessionRow thread={thread}>
      <Action
        title={thread.title}
        type="button"
        onClick={() => onSelect(thread.id, selected)}
        aria-current={selected}
        className={`side-thread relative flex w-full items-center justify-between gap-2 rounded-lg py-1 pr-2 text-left transition-colors ${
          depth > 0 ? "pl-6" : "pl-3"
        } ${
          selected
            ? "bg-[var(--bg-hover)] font-medium text-[var(--text-primary)]"
            : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]/70 hover:text-[var(--text-primary)]"
        }`}
      >
        {selected && (
          <span
            aria-hidden="true"
            className="prism-indicator absolute inset-y-1.5 left-1 w-[2px] rounded-full"
          />
        )}
        {depth > 0 && (
          <span
            aria-hidden="true"
            className="absolute top-0 bottom-0 left-3.5 w-px bg-[var(--border-subtle)]"
          />
        )}
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <ThreadStatusDot status={thread.status} />
          <span className="truncate text-[12.5px]">{thread.title}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {(thread.additions > 0 || thread.deletions > 0) && (
            <span className="font-mono-num text-[10px] text-[var(--text-muted)]">
              <span className="text-[var(--accent-emerald)]">+{thread.additions}</span>{" "}
              <span className="text-[var(--accent-rose)]">−{thread.deletions}</span>
            </span>
          )}
          <ProviderBadge provider={thread.provider} />
        </div>
      </Action>
    </SessionRow>
  );
});

export function SidebarContent({
  onNavigate,
  mobileDrawer = false,
}: {
  onNavigate?: () => void;
  mobileDrawer?: boolean;
}) {
  const t = useT();
  const locale = useWorkbenchStore((s) => s.locale);
  const nodes = useWorkbenchStore((s) => s.nodes);
  const activeNodeId = useWorkbenchStore((s) => s.activeNodeId);
  const selectNode = useWorkbenchStore((s) => s.selectNode);
  const repos = useWorkbenchStore((s) => s.repos);
  const archived = useWorkbenchStore((s) => s.archivedProjects);
  const [showArchive, expand] = useState(false);
  const worktrees = useWorkbenchStore((s) => s.worktrees);
  const threads = useWorkbenchStore((s) => s.threads);
  const activeWorktreeId = useWorkbenchStore((s) => s.activeWorktreeId);
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const selectWorktree = useWorkbenchStore((s) => s.selectWorktree);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const openSettings = useWorkbenchStore((s) => s.openSettings);
  const setSidebarCollapsed = useWorkbenchStore((s) => s.setSidebarCollapsed);
  const setOnboardingDismissed = useWorkbenchStore(
    (s) => s.setOnboardingDismissed,
  );
  const themePreference = useWorkbenchStore((s) => s.themePreference);
  const setThemePreference = useWorkbenchStore((s) => s.setThemePreference);
  const remoteControlEnabled = useWorkbenchStore((s) => s.remoteControlEnabled);
  const remoteControlBusy = useWorkbenchStore((s) => s.remoteControlBusy);
  const toggleRemoteControl = useWorkbenchStore((s) => s.toggleRemoteControl);
  const localEnv = useWorkbenchStore((s) => s.localEnv);

  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const permissions = useWorkbenchStore((s) => s.permissions);
  const questions = useWorkbenchStore((s) => s.questions);
  const desk = useWorkbenchStore((s) => s.desk);
  const resolvePermission = useWorkbenchStore((s) => s.resolvePermission);
  const workspaceView = useWorkbenchStore((s) => s.workspaceView);
  const setWorkspaceView = useWorkbenchStore((s) => s.setWorkspaceView);
  const needsYouItems = useV2Store((s) => s.needsYou);
  const automationTriggers = useV2Store((s) => s.automationTriggers);
  const bots = useV2Store((s) => s.bots);
  const refreshBots = useV2Store((s) => s.refreshBots);
  const refreshAutomationTriggers = useV2Store((s) => s.refreshAutomationTriggers);
  const [hostMenuOpen, setHostMenuOpen] = useState(false);
  const [needsOpen, setNeedsOpen] = useState(true);
  const [adoptOpen, setAdoptOpen] = useState(false);

  useEffect(() => {
    if (!activeNodeId) return;
    void refreshBots();
    void refreshAutomationTriggers();
  }, [activeNodeId, refreshBots, refreshAutomationTriggers]);

  const pendingPerms = permissions.filter((p) => p.status === "pending");
  const pendingQs = questions.filter((q) => q.status === "pending");
  const extraAlerts = needsYouItems.filter(
    (i) => i.kind === "quota_429" || i.kind === "verification_failed",
  );
  const totalNeedsYou = pendingPerms.length + pendingQs.length + extraAlerts.length;
  const totalAutomations = (desk?.jobs?.length ?? 0) + automationTriggers.length;

  const hostMenu = useRef<HTMLDivElement>(null);
  const hostButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!hostMenuOpen) return;
    const dismiss = (event: Event) => {
      if (!hostMenu.current?.contains(event.target as Node))
        setHostMenuOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
    };
  }, [hostMenuOpen]);

  const activeNode = nodes.find((n) => n.id === activeNodeId) ?? nodes[0];
  const supportsLocal = localEnv
    ? localEnv.supportsLocal
    : !platform.isMobileOS;

  const cycleTheme = () => {
    const order: ThemePreference[] = ["system", "light", "dark"];
    const idx = order.indexOf(themePreference);
    setThemePreference(order[(idx + 1) % order.length]);
  };

  const ThemeIcon =
    themePreference === "light"
      ? Sun
      : themePreference === "dark"
        ? Moon
        : Monitor;
  const themeLabel =
    themePreference === "light"
      ? t("settings.theme.light")
      : themePreference === "dark"
        ? t("settings.theme.dark")
        : t("settings.theme.system");

  const handleSelectThread = useCallback(
    (threadId: string, alreadySelected: boolean) => {
      if (alreadySelected) {
        window.dispatchEvent(new Event("rover-focus-composer"));
      } else {
        void selectThread(threadId);
      }
      onNavigate?.();
    },
    [selectThread, onNavigate],
  );

  return (
    <aside className="rover-side flex h-full flex-col bg-[var(--bg-sidebar)] text-[var(--text-primary)] select-none">
      <div className="wb-brand">
        {mobileDrawer && <PrismLogo size={20} />}
        <span className="truncate">{brandName}</span>
        <div className="flex shrink-0 items-center gap-0.5">
          {mobileDrawer && (
            <Action
              type="button"
              onClick={() => setModal("cmdKOpen", true)}
              title="⌘K"
              aria-label={t("modal.cmdk.title")}
              className="prism-focus flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Search className="h-3.5 w-3.5" />
            </Action>
          )}
          <Action
            type="button"
            onClick={() => setSidebarCollapsed(true)}
            title={t("top.toggleSidebar")}
            aria-label={t("top.toggleSidebar")}
            className="prism-focus hidden h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] md:flex"
          >
            <PanelLeftClose className="h-3.5 w-3.5" />
          </Action>
        </div>
      </div>

      {features.remoteAccess && <div className="wb-host">
        <div
          className="relative min-w-0 flex-1"
          ref={hostMenu}
          onKeyDown={(e) => {
            if (!hostMenuOpen || e.key !== "Escape") return;
            e.preventDefault();
            setHostMenuOpen(false);
            hostButton.current?.focus();
          }}
        >
          <Action
            type="button"
            ref={hostButton}
            aria-expanded={hostMenuOpen}
            onClick={() => setHostMenuOpen((v) => !v)}
            className="prism-focus flex max-w-full items-center gap-2 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-[var(--bg-hover)]"
          >
            {activeNode ? (
              <NodeStatusDot status={activeNode.status} />
            ) : (
              <Monitor size={16} />
            )}
            <span className="truncate text-[13px] font-semibold tracking-tight text-[var(--text-primary)]">
              {activeNode ? activeNode.name : t("sidebar.localHost")}
            </span>
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          </Action>

          {hostMenuOpen && (
            <div className="absolute top-full left-0 z-40 mt-1 max-h-[55dvh] w-full overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 shadow-xl">
              <div className="px-2 py-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                {t("sidebar.nodes")}
              </div>
              {nodes.length === 0 ? (
                <div className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-[12px] text-[var(--text-secondary)]">
                  <span className="h-2 w-2 rounded-full bg-[var(--accent-emerald)]" />
                  <span>{t("sidebar.localHost")}</span>
                </div>
              ) : (
                nodes.map((node) => {
                  const active = node.id === activeNode?.id;
                  return (
                    <Action
                      key={node.id}
                      aria-pressed={active}
                      type="button"
                      onClick={() => {
                        selectNode(node.id);
                        setHostMenuOpen(false);
                        onNavigate?.();
                      }}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] transition-colors ${
                        active
                          ? "bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <NodeStatusDot status={node.status} />
                        <span className="truncate">{node.name}</span>
                      </span>
                      {node.rttMs !== undefined && (
                        <span className="font-mono-num shrink-0 text-[10.5px] text-[var(--text-muted)]">
                          {node.rttMs}ms
                        </span>
                      )}
                    </Action>
                  );
                })
              )}
              <div className="my-1 border-t border-[var(--border-subtle)]" />
              <Action
                type="button"
                onClick={() => {
                  setHostMenuOpen(false);
                  setModal("addNodeOpen", true);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{t("sidebar.addNode")}</span>
              </Action>
              <Action
                type="button"
                onClick={() => {
                  setHostMenuOpen(false);
                  setModal("nodeManagerOpen", true);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <Server className="h-3.5 w-3.5" />
                <span>{t("top.nodes")}</span>
              </Action>
            </div>
          )}
        </div>
      </div>}
      {!viewOnly && !repos.length && (
        <div className="side-primary">
          <Action
            className="wb-primary"
            onClick={() => {
              if (supportsLocal) {
                setOnboardingDismissed(false);
                void platform.native.pickLocalFolder().then((path) => {
                  if (path)
                    void useWorkbenchStore.getState().openLocalRepository(path);
                  else document.getElementById("local-repo-path")?.focus();
                });
              } else setModal("addNodeOpen", true);
              onNavigate?.();
            }}
          >
            <Plus size={17} />
            {supportsLocal ? t("sidebar.openRepo") : t("sidebar.addNode")}
          </Action>
        </div>
      )}
      <Outlet at="activity"/><Outlet at="sidebar"/>
      {/* Top-Level Workspace Navigation (shown in MobileDrawer; desktop uses slim 44px AppRail) */}
      {mobileDrawer && <nav
        aria-label={locale === "zh" ? "工作台主导航" : "Workspace navigation"}
        className="mx-2 mb-2 space-y-0.5"
      >
        {(
          [
            {
              id: "rover" as const,
              icon: Sparkles,
              label: "Rover",
              hint: locale === "zh" ? "大脑与上下文" : "Brain",
            },
            {
              id: "bots" as const,
              icon: Bot,
              label: "Bots",
              count: bots.length,
            },
            {
              id: "automations" as const,
              icon: Clock,
              label: locale === "zh" ? "定时与自动化" : "Automations",
              count: totalAutomations,
            },
          ] as Array<{
            id: "rover" | "bots" | "automations";
            icon: typeof Sparkles;
            label: string;
            hint?: string;
            count?: number;
          }>
        ).map((item) => {
          const Icon = item.icon;
          const active = workspaceView === item.id;
          return (
            <Action
              key={item.id}
              type="button"
              aria-current={active ? "page" : undefined}
              onClick={() => {
                setWorkspaceView(item.id);
                onNavigate?.();
              }}
              className={`relative flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors ${
                active
                  ? "bg-[var(--bg-hover)] font-semibold text-[var(--text-primary)]"
                  : "font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]/70 hover:text-[var(--text-primary)]"
              }`}
            >
              {active && (
                <span
                  aria-hidden="true"
                  className="prism-indicator absolute inset-y-1.5 left-0.5 w-[2.5px] rounded-full"
                />
              )}
              <span className="flex min-w-0 items-center gap-2.5">
                <Icon className="h-4 w-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </span>
              {item.count ? (
                <span className="font-mono-num text-[11px] text-[var(--text-muted)]">
                  {item.count}
                </span>
              ) : item.hint ? (
                <span className="text-[10.5px] text-[var(--text-muted)]">
                  {item.hint}
                </span>
              ) : null}
            </Action>
          );
        })}
      </nav>}
      {/* Orca-fusion top Needs You triage section */}
      {totalNeedsYou > 0 && (
        <div className="mx-2 mb-2 rounded-xl border border-[var(--accent-amber)]/35 bg-[var(--accent-amber)]/8 p-1.5">
          <Action
            type="button"
            aria-expanded={needsOpen}
            onClick={() => setNeedsOpen((v) => !v)}
            className="flex w-full items-center justify-between gap-2 rounded-lg px-1.5 py-1 text-left text-[11.5px] font-semibold text-[var(--accent-amber)] hover:bg-[var(--bg-hover)]/50"
          >
            <span className="flex items-center gap-1.5">
              {needsOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
              <ShieldAlert className="h-3.5 w-3.5" />
              <span>{locale === "zh" ? "需要你处理" : "Needs you"}</span>
            </span>
            <Tag color="warning">{totalNeedsYou}</Tag>
          </Action>
          {needsOpen && (
            <div className="mt-1 space-y-1">
              {pendingPerms.slice(0, 5).map((p) => (
                <div
                  key={p.id}
                  className="flex items-center justify-between gap-1 rounded-lg bg-[var(--bg-surface)]/80 px-2 py-1 text-[11.5px]"
                >
                  <Action
                    type="button"
                    onClick={() => {
                      void selectThread(p.threadId);
                      onNavigate?.();
                    }}
                    className="min-w-0 flex-1 truncate text-left text-[var(--text-primary)] hover:underline"
                  >
                    {p.title || p.command}
                  </Action>
                  {!viewOnly && (
                    <Action
                      type="button"
                      onClick={() => void resolvePermission(p.id, "allow_once")}
                      className="shrink-0 rounded bg-[var(--btn-primary-bg)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--btn-primary-fg)]"
                    >
                      {locale === "zh" ? "放行" : "Allow"}
                    </Action>
                  )}
                </div>
              ))}
              {pendingQs.slice(0, 3).map((q) => (
                <Action
                  key={q.id}
                  type="button"
                  onClick={() => {
                    void selectThread(q.threadId);
                    onNavigate?.();
                  }}
                  className="flex w-full items-center gap-1.5 rounded-lg bg-[var(--bg-surface)]/80 px-2 py-1 text-left text-[11.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  <Sparkles className="h-3 w-3 shrink-0 text-[var(--accent-violet)]" />
                  <span className="truncate">{q.questions[0]?.prompt || q.title}</span>
                </Action>
              ))}
              {extraAlerts.slice(0, 3).map((item) => (
                <Action
                  key={item.id}
                  type="button"
                  onClick={() => {
                    void selectThread(item.threadId);
                    onNavigate?.();
                  }}
                  className="flex w-full items-center gap-1.5 rounded-lg bg-[var(--bg-surface)]/80 px-2 py-1 text-left text-[11.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  <AlertTriangle className="h-3 w-3 shrink-0 text-[var(--accent-rose)]" />
                  <span className="truncate">{item.title}</span>
                </Action>
              ))}
            </div>
          )}
        </div>
      )}
      <div className="side-projects">
        {locale === "zh" ? "项目" : "Projects"}
        {!viewOnly && repos.length > 0 && (
          <>
            {features.worktree && worktrees.some(hasGit) && <Action
              title={t("sidebar.newWorktree")}
              onClick={() => {
                setModal("newWorktreeOpen", true);
                onNavigate?.();
              }}
            >
              <GitBranch size={16} />
            </Action>}
            {supportsLocal && (
              <Action
                title={
                  locale === "zh"
                    ? "导入本机 Codex / Claude CLI 历史会话"
                    : "Adopt local Codex / Claude CLI session"
                }
                aria-label={
                  locale === "zh"
                    ? "导入本机 CLI 会话"
                    : "Adopt local CLI session"
                }
                onClick={() => {
                  setAdoptOpen(true);
                  onNavigate?.();
                }}
              >
                <Download size={16} />
              </Action>
            )}
            {supportsLocal && (
              <Action
                title={t("sidebar.openRepo")}
                onClick={() => {
                  setOnboardingDismissed(false);
                  onNavigate?.();
                }}
              >
                <FolderGit2 size={17} />
              </Action>
            )}
          </>
        )}
      </div>
      {/* Clean Codex-Style Projects, Worktrees & Threads List */}
      <div className="flex-1 overflow-y-auto px-2 pb-3">
        {repos.length === 0 ? (
          <div className="px-2.5 py-6 text-center text-[12px] text-[var(--text-muted)]">
            {locale === "zh"
              ? "尚未打开本地或远程项目"
              : "No projects opened yet"}
          </div>
        ) : (
          <div className="space-y-4">
            {repos.map((repo) => {
              const repoWts = worktrees.filter((w) => w.repoId === repo.id);
              const current = repoWts.find((w) => w.id === activeWorktreeId);
              const target =
                current ?? repoWts.find((w) => w.isMain) ?? repoWts[0];
              const open = (compose: boolean) => {
                if (!target) return;
                void selectWorktree(target.id, true);
                onNavigate?.();
                if (compose)
                  requestAnimationFrame(() =>
                    document
                      .querySelector<HTMLTextAreaElement>(".starter textarea")
                      ?.focus(),
                  );
              };
              return (
                <div key={repo.id} className="space-y-1">
                  <div
                    className="side-tree flex items-center rounded-lg"
                    data-current={!!current && !activeThreadId}
                  >
                    <Action
                      className="side-repo flex-1"
                      title={repo.name}
                      disabled={!target}
                      onClick={() => open(false)}
                    >
                      <FolderOpen size={18} />
                      <span className="truncate">{repo.name}</span>
                    </Action>
                    <ProjectMenu
                      repoId={repo.id}
                      trees={repoWts}
                      target={target}
                      onNavigate={onNavigate}
                    />
                    {!viewOnly && target && (
                      <Action
                        className="side-new"
                        title={t("sidebar.newThread")}
                        aria-label={t("sidebar.newThread")}
                        onClick={() => open(true)}
                      >
                        <SquarePen size={16} />
                      </Action>
                    )}
                  </div>
                  {(() => {
                    const repoThreads = threads.filter(
                      (th) =>
                        th.id !== "rover_main" &&
                        !th.sideChatParentId &&
                        repoWts.some((w) => w.id === th.worktreeId),
                    );
                    const idSet = new Set(repoThreads.map((t) => t.id));
                    const roots = repoThreads.filter(
                      (t) => !t.parentThreadId || !idSet.has(t.parentThreadId),
                    );
                    const childrenOf = (pid: string) =>
                      repoThreads.filter((t) => t.parentThreadId === pid);
                    const renderRow = (th: (typeof repoThreads)[number], depth: number) => {
                      const selected =
                        workspaceView === "chat" && th.id === activeThreadId;
                      const kids = childrenOf(th.id);
                      return (
                        <div key={th.id}>
                          <SidebarThreadRow
                            thread={th}
                            depth={depth}
                            selected={selected}
                            onSelect={handleSelectThread}
                          />
                          {kids.map((child) => renderRow(child, depth + 1))}
                        </div>
                      );
                    };
                    return roots.map((th) => renderRow(th, 0));
                  })()}
                </div>
              );
            })}
          </div>
        )}
        {archived.length > 0 && (
          <div className="project-archive">
            <Action
              className="model-row"
              aria-expanded={showArchive}
              onClick={() => expand(!showArchive)}
            >
              <Archive size={16} />
              {locale === "zh" ? "已归档" : "Archived"} · {archived.length}
              <ChevronDown size={14} />
            </Action>
            {showArchive &&
              archived.map((repo) => (
                <Action
                  key={repo.id}
                  className="model-row"
                  disabled={viewOnly}
                  title={
                    locale === "zh" ? "恢复到项目列表" : "Restore to projects"
                  }
                  onClick={() => {
                    void useWorkbenchStore.getState().changeProject(repo.id);
                    onNavigate?.();
                  }}
                >
                  <span className="truncate">{repo.name}</span>
                  <ArchiveRestore size={16} />
                </Action>
              ))}
          </div>
        )}
      </div>

      {/* Bottom-Left Anchored Dock (MobileDrawer only; desktop uses AppRail) */}
      {mobileDrawer && (
      <div className="shrink-0 border-t border-[var(--border-subtle)] px-2.5 py-2">
        <div className="flex items-center justify-between gap-1">
          <Action
            type="button"
            onClick={() => {
              openSettings("general");
              onNavigate?.();
            }}
            className="prism-focus flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-[12.5px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Settings className="h-4 w-4 shrink-0" />
            <span className="truncate">{t("sidebar.settings")}</span>
          </Action>

          {/* Quick Theme Switch (System / Light / Dark) */}
          <Action
            type="button"
            onClick={cycleTheme}
            title={`${t("settings.theme.title")}: ${themeLabel}`}
            aria-label={`${t("settings.theme.title")}: ${themeLabel}`}
            className="prism-focus flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <ThemeIcon className="h-4 w-4" />
          </Action>

          {/* Desktop Remote Control Quick Toggle */}
          {features.remoteAccess && supportsLocal && (
            <Action
              type="button"
              disabled={viewOnly || remoteControlBusy}
              onClick={() => void toggleRemoteControl(!remoteControlEnabled)}
              title={
                remoteControlEnabled
                  ? t("settings.remote.onDesc")
                  : t("settings.remote.offDesc")
              }
              className={`prism-focus inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition-colors disabled:opacity-50 ${
                remoteControlEnabled
                  ? "border-[var(--accent-emerald)]/35 bg-[var(--accent-emerald)]/10 text-[var(--accent-emerald)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Radio className="h-3 w-3" />
              <span>
                {remoteControlEnabled
                  ? t("sidebar.remoteOn")
                  : t("sidebar.remoteOff")}
              </span>
            </Action>
          )}
        </div>
      </div>
      )}
      <AdoptCliSessionModal open={adoptOpen} onClose={() => setAdoptOpen(false)} />
    </aside>
  );
}

function ProjectMenu({
  repoId,
  trees,
  target,
  onNavigate,
}: {
  repoId: string;
  trees: Worktree[];
  target?: Worktree;
  onNavigate?: () => void;
}) {
  const [menu, setMenu] = useState<{
    anchor: HTMLElement;
    page: string;
  } | null>(null);
  const popup = useAnchoredMenu(menu, () => setMenu(null));
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const t = useT();
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const store = useWorkbenchStore.getState;
  const select = (tree: Worktree) => {
    setMenu(null);
    void store().selectWorktree(tree.id, true);
    onNavigate?.();
  };
  const copy = async () => {
    if (!target) return;
    setMenu(null);
    try {
      await platform.clipboard.writeText(target.path);
      store().showToast(
        zh ? "已复制工作区路径" : "Workspace path copied",
        "success",
      );
    } catch {
      store().showToast(
        zh ? "无法访问剪贴板" : "Clipboard unavailable",
        "error",
      );
    }
  };
  return (
    <>
      <Action
        type="button"
        className="side-more"
        title={zh ? "项目选项" : "Project options"}
        aria-expanded={!!menu}
        onClick={(e) =>
          setMenu(menu ? null : { anchor: e.currentTarget, page: "project" })
        }
      >
        <Ellipsis size={17} />
      </Action>
      {menu &&
        createPortal(
          <div
            ref={popup}
            className="runtime-menu project-menu"
            role="group"
            aria-label={zh ? "项目选项" : "Project options"}
          >
            {menu.page === "remove" ? (
              <>
                <p className="p-2 text-sm">
                  {zh
                    ? "仅从本机列表移除。代码、分支和会话均会保留，可在「设置 → 通用」恢复。"
                    : "Keep code, branches and sessions. Restore this project in Settings → General."}
                </p>
                <Action className="model-row" onClick={() => setMenu(null)}>
                  {zh ? "取消" : "Cancel"}
                </Action>
                <Action
                  className="model-row project-remove"
                  onClick={() => {
                    setMenu(null);
                    void store().changeProject(repoId, "removed");
                  }}
                >
                  {zh ? "确认移除" : "Remove from list"}
                </Action>
              </>
            ) : (
              <>
                {target && (
                  <Action
                    className="model-row"
                    title={target.path}
                    onClick={() => void copy()}
                  >
                    <Copy size={15} />
                    {zh ? "复制工作区路径" : "Copy workspace path"}
                  </Action>
                )}
                {!viewOnly && <FolderAction repoId={repoId} close={()=>setMenu(null)} />}
                {!viewOnly && target && features.worktree && hasGit(target) && (
                  <Action
                    className="model-row"
                    onClick={() => {
                      select(target);
                      store().setModal("newWorktreeOpen", true);
                    }}
                  >
                    <GitBranch size={15} />
                    {t("sidebar.newWorktree")}
                  </Action>
                )}
                {trees.length > 1 && (
                  <>
                    <header>{zh ? "切换工作树" : "Switch worktree"}</header>
                    {trees.map((w) => (
                      <Action
                        key={w.id}
                        className="model-row"
                        title={w.path}
                        aria-pressed={w.id === target?.id}
                        onClick={() => select(w)}
                      >
                        <span className="truncate">{w.branch}</span>
                        {w.id === target?.id && <Check size={15} />}
                      </Action>
                    ))}
                  </>
                )}
                {!viewOnly && (
                  <div className="mt-1 border-t border-[var(--border-subtle)] pt-1">
                    <Action
                      className="model-row"
                      onClick={() => {
                        setMenu(null);
                        void store().changeProject(repoId, "archived");
                      }}
                    >
                      <Archive size={15} />
                      {zh ? "归档项目" : "Archive project"}
                    </Action>
                    <Action
                      className="model-row project-remove"
                      onClick={() => setMenu({ ...menu, page: "remove" })}
                    >
                      <FolderMinus size={15} />
                      {zh ? "从本机列表移除…" : "Remove from this device…"}
                    </Action>
                  </div>
                )}
              </>
            )}
          </div>,
          menu.anchor.closest("dialog,.rover-root") ?? document.body,
        )}
    </>
  );
}
