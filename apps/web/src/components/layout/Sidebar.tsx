import { useState } from "react";
import {
  ChevronDown,
  FolderGit2,
  GitBranch,
  Monitor,
  Moon,
  PanelLeftClose,
  Plus,
  Radio,
  Search,
  Server,
  Settings,
  Sun,
} from "lucide-react";
import { PrismLogo } from "@/components/ui/PrismLogo";
import { NodeStatusDot, ProviderBadge, ThreadStatusDot } from "@/components/ui/Badges";
import { platform } from "@/platform";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";
import type { ThemePreference } from "@/theme/useTheme";

export function SidebarContent({ onNavigate }: { onNavigate?: () => void }) {
  const t = useT();
  const locale = useWorkbenchStore((s) => s.locale);
  const nodes = useWorkbenchStore((s) => s.nodes);
  const activeNodeId = useWorkbenchStore((s) => s.activeNodeId);
  const selectNode = useWorkbenchStore((s) => s.selectNode);
  const repos = useWorkbenchStore((s) => s.repos);
  const worktrees = useWorkbenchStore((s) => s.worktrees);
  const threads = useWorkbenchStore((s) => s.threads);
  const activeWorktreeId = useWorkbenchStore((s) => s.activeWorktreeId);
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const selectWorktree = useWorkbenchStore((s) => s.selectWorktree);
  const createThread = useWorkbenchStore((s) => s.createThread);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const openSettings = useWorkbenchStore((s) => s.openSettings);
  const setSidebarCollapsed = useWorkbenchStore((s) => s.setSidebarCollapsed);
  const setOnboardingDismissed = useWorkbenchStore((s) => s.setOnboardingDismissed);
  const themePreference = useWorkbenchStore((s) => s.themePreference);
  const setThemePreference = useWorkbenchStore((s) => s.setThemePreference);
  const remoteControlEnabled = useWorkbenchStore((s) => s.remoteControlEnabled);
  const remoteControlBusy = useWorkbenchStore((s) => s.remoteControlBusy);
  const toggleRemoteControl = useWorkbenchStore((s) => s.toggleRemoteControl);
  const localEnv = useWorkbenchStore((s) => s.localEnv);

  const [hostMenuOpen, setHostMenuOpen] = useState(false);

  const activeNode = nodes.find((n) => n.id === activeNodeId) ?? nodes[0];
  const supportsLocal = localEnv ? localEnv.supportsLocal : !platform.isMobileOS;

  const cycleTheme = () => {
    const order: ThemePreference[] = ["system", "light", "dark"];
    const idx = order.indexOf(themePreference);
    setThemePreference(order[(idx + 1) % order.length]);
  };

  const ThemeIcon = themePreference === "light" ? Sun : themePreference === "dark" ? Moon : Monitor;
  const themeLabel =
    themePreference === "light"
      ? t("settings.theme.light")
      : themePreference === "dark"
        ? t("settings.theme.dark")
        : t("settings.theme.system");

  return (
    <aside className="flex h-full flex-col bg-[var(--bg-sidebar)] text-[var(--text-primary)] select-none">
      {/* Top Brand + Compact Host Switcher + Collapse */}
      <div className="flex h-11 shrink-0 items-center justify-between gap-1.5 px-3">
        <div className="relative min-w-0 flex-1">
          <button
            type="button"
            onClick={() => setHostMenuOpen((v) => !v)}
            className="prism-focus flex max-w-full items-center gap-2 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-[var(--bg-hover)]"
          >
            <PrismLogo size={18} />
            <span className="truncate text-[13px] font-semibold tracking-tight text-[var(--text-primary)]">
              {activeNode ? activeNode.name : t("sidebar.localHost")}
            </span>
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          </button>

          {hostMenuOpen && (
            <div className="absolute top-full left-0 z-40 mt-1 w-56 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 shadow-xl">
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
                    <button
                      key={node.id}
                      type="button"
                      onClick={() => {
                        selectNode(node.id);
                        setHostMenuOpen(false);
                        onNavigate?.();
                      }}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] transition-colors ${
                        active ? "bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)]" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <NodeStatusDot status={node.status} />
                        <span className="truncate">{node.name}</span>
                      </span>
                      {node.rttMs !== undefined && (
                        <span className="font-mono-num shrink-0 text-[10.5px] text-[var(--text-muted)]">{node.rttMs}ms</span>
                      )}
                    </button>
                  );
                })
              )}
              <div className="my-1 border-t border-[var(--border-subtle)]" />
              <button
                type="button"
                onClick={() => {
                  setHostMenuOpen(false);
                  setModal("addNodeOpen", true);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{t("sidebar.addNode")}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setHostMenuOpen(false);
                  setModal("nodeManagerOpen", true);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <Server className="h-3.5 w-3.5" />
                <span>{t("top.nodes")}</span>
              </button>
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={() => setModal("cmdKOpen", true)}
            title="⌘K"
            aria-label={t("modal.cmdk.title")}
            className="prism-focus flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Search className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setSidebarCollapsed(true)}
            title={t("top.toggleSidebar")}
            aria-label={t("top.toggleSidebar")}
            className="prism-focus hidden h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] md:flex"
          >
            <PanelLeftClose className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Primary Action: New Task / Open Local Repo */}
      <div className="px-2.5 pb-2">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              if (repos.length === 0) {
                setOnboardingDismissed(false);
              } else {
                setModal("newWorktreeOpen", true);
              }
              onNavigate?.();
            }}
            className="prism-focus flex flex-1 items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
          >
            <Plus className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
            <span>{repos.length === 0 ? t("sidebar.openRepo") : t("sidebar.newWorktree")}</span>
          </button>
          {repos.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setOnboardingDismissed(false);
                onNavigate?.();
              }}
              title={t("sidebar.openRepo")}
              className="prism-focus flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <FolderGit2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Clean Codex-Style Projects, Worktrees & Threads List */}
      <div className="flex-1 overflow-y-auto px-2 pb-3">
        {repos.length === 0 ? (
          <div className="px-2.5 py-6 text-center text-[12px] text-[var(--text-muted)]">
            {locale === "zh" ? "尚未打开本地或远程项目" : "No projects opened yet"}
          </div>
        ) : (
          <div className="space-y-4">
            {repos.map((repo) => {
              const repoWts = worktrees.filter((w) => w.repoId === repo.id);
              return (
                <div key={repo.id} className="space-y-1">
                  <div className="flex items-center justify-between px-2 py-0.5 text-[11px] font-medium text-[var(--text-muted)]">
                    <span className="truncate">{repo.name}</span>
                    <span className="font-mono-num text-[10px]">{repo.defaultBranch}</span>
                  </div>

                  {repoWts.map((wt) => {
                    const wtThreads = threads.filter((th) => th.worktreeId === wt.id);
                    const wtActive = wt.id === activeWorktreeId;
                    return (
                      <div key={wt.id} className="space-y-0.5">
                        <div
                          className={`group flex items-center justify-between gap-1 rounded-lg px-2 py-1 text-[11.5px] transition-colors ${
                            wtActive ? "text-[var(--text-primary)]" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              void selectWorktree(wt.id);
                              onNavigate?.();
                            }}
                            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                          >
                            <GitBranch className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                            <span className="font-mono-num truncate font-medium">{wt.branch}</span>
                          </button>
                          <div className="flex shrink-0 items-center gap-1">
                            {(wt.additions > 0 || wt.deletions > 0) && (
                              <span className="font-mono-num text-[10px]">
                                <span className="text-[var(--accent-emerald)]">+{wt.additions}</span>{" "}
                                <span className="text-[var(--accent-rose)]">-{wt.deletions}</span>
                              </span>
                            )}
                            <button
                              type="button"
                              title={t("sidebar.newThread")}
                              onClick={() => void createThread(wt.id)}
                              className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] opacity-70 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] hover:opacity-100"
                            >
                              <Plus className="h-3 w-3" />
                            </button>
                          </div>
                        </div>

                        {wtThreads.map((th) => {
                          const selected = th.id === activeThreadId;
                          return (
                            <button
                              key={th.id}
                              type="button"
                              onClick={() => {
                                void selectThread(th.id);
                                onNavigate?.();
                              }}
                              className={`relative flex w-full items-center justify-between gap-2 rounded-lg py-1.5 pr-2 pl-4 text-left transition-colors ${
                                selected
                                  ? "bg-[var(--bg-hover)] font-medium text-[var(--text-primary)]"
                                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]/70 hover:text-[var(--text-primary)]"
                              }`}
                            >
                              {selected && (
                                <span
                                  aria-hidden="true"
                                  className="prism-indicator absolute inset-y-1.5 left-1 w-[2.5px] rounded-full"
                                />
                              )}
                              <div className="flex min-w-0 flex-1 items-center gap-2">
                                <ThreadStatusDot status={th.status} />
                                <span className="truncate text-[12.5px]">{th.title}</span>
                              </div>
                              <ProviderBadge provider={th.provider} />
                            </button>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Bottom-Left Anchored Dock: Settings + Theme Switcher + Remote Control Status */}
      <div className="shrink-0 border-t border-[var(--border-subtle)] px-2.5 py-2">
        <div className="flex items-center justify-between gap-1">
          <button
            type="button"
            onClick={() => {
              openSettings("general");
              onNavigate?.();
            }}
            className="prism-focus flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-[12.5px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Settings className="h-4 w-4 shrink-0" />
            <span className="truncate">{t("sidebar.settings")}</span>
          </button>

          {/* Quick Theme Switch (System / Light / Dark) */}
          <button
            type="button"
            onClick={cycleTheme}
            title={`${t("settings.theme.title")}: ${themeLabel}`}
            aria-label={`${t("settings.theme.title")}: ${themeLabel}`}
            className="prism-focus flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <ThemeIcon className="h-4 w-4" />
          </button>

          {/* Desktop Remote Control Quick Toggle */}
          {supportsLocal && (
            <button
              type="button"
              disabled={remoteControlBusy}
              onClick={() => void toggleRemoteControl(!remoteControlEnabled)}
              title={remoteControlEnabled ? t("settings.remote.onDesc") : t("settings.remote.offDesc")}
              className={`prism-focus inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition-colors disabled:opacity-50 ${
                remoteControlEnabled
                  ? "border-[var(--accent-emerald)]/35 bg-[var(--accent-emerald)]/10 text-[var(--accent-emerald)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Radio className="h-3 w-3" />
              <span>{remoteControlEnabled ? t("sidebar.remoteOn") : t("sidebar.remoteOff")}</span>
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
