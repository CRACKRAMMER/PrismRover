import { brandName } from "@/platform/workspaces";
import {features} from "@/platform/workspaces";
import { Action, Field } from "@/components/ui/Controls";
import { useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  FolderOpen,
  Globe,
  RefreshCw,
  Server,
  Settings,
  Terminal,
  Wifi,
} from "lucide-react";
import { ExpandSidebar } from "@/components/canvas/WorkspaceStart";
import { PrismBeam } from "@/components/ui/PrismLogo";
import { platform, type ToolProbe } from "@/platform";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";
import type { I18nKey } from "@/i18n";

function EnvToolCard({
  name,
  probe,
  t,
}: {
  name: string;
  probe?: ToolProbe;
  t: (k: I18nKey) => string;
}) {
  const installed = probe?.installed ?? false;
  const configured = probe?.configured ?? false;

  const badge = !installed
    ? {
        label: t("onboarding.notInstalled"),
        cls: "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]",
        icon: AlertCircle,
      }
    : !configured
      ? {
          label: t("onboarding.needsAuth"),
          cls: "border-[var(--accent-amber)]/35 bg-[var(--accent-amber)]/10 text-[var(--accent-amber)]",
          icon: AlertCircle,
        }
      : {
          label: t("onboarding.ready"),
          cls: "border-[var(--accent-emerald)]/35 bg-[var(--accent-emerald)]/10 text-[var(--accent-emerald)]",
          icon: CheckCircle2,
        };
  const Icon = badge.icon;

  return (
    <div className="flex flex-col justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[13px] font-semibold text-[var(--text-primary)]">
            {name}
          </div>
          <div className="font-mono-num mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
            {probe?.version ||
              probe?.path ||
              (installed ? "Detected" : "Not in PATH")}
          </div>
        </div>
        <span
          className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${badge.cls}`}
        >
          <Icon className="h-3 w-3" />
          <span>{badge.label}</span>
        </span>
      </div>

      {!installed && probe?.installCmd ? (
        <code className="font-mono-num block truncate rounded-md border border-[var(--border-subtle)] bg-[var(--bg-code)] px-2 py-1 text-[10.5px] text-[var(--text-secondary)] select-all">
          {probe.installCmd}
        </code>
      ) : probe?.authHint ? (
        <div className="font-mono-num truncate text-[10.5px] text-[var(--text-secondary)]">
          {configured ? `Auth: ${probe.authHint}` : `Run: ${probe.authHint}`}
        </div>
      ) : null}
    </div>
  );
}

export function OnboardingView() {
  const t = useT();
  const locale = useWorkbenchStore((s) => s.locale);
  const agents = useWorkbenchStore((s) => s.agents);
  const repos = useWorkbenchStore((s) => s.repos);
  const trees = useWorkbenchStore((s) => s.worktrees);
  const archived = useWorkbenchStore((s) => s.archivedProjects);
  const removed = useWorkbenchStore((s) => s.removedProjects);
  const local = useWorkbenchStore((s) =>
    s.nodes.some((n) => n.id === s.activeNodeId && n.linkKind === "local"),
  );
  const refreshAgents = useWorkbenchStore((s) => s.refreshAgents);
  const localEnv = useWorkbenchStore((s) => s.localEnv);
  const probingEnv = useWorkbenchStore((s) => s.probingEnv);
  const probeLocalEnv = useWorkbenchStore((s) => s.probeLocalEnv);
  const openLocalRepository = useWorkbenchStore((s) => s.openLocalRepository);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const openSettings = useWorkbenchStore((s) => s.openSettings);

  const [manualPath, setManualPath] = useState("");
  const [opening, setOpening] = useState(false);

  const supportsLocal = localEnv
    ? localEnv.supportsLocal
    : !platform.isMobileOS;

  const handleOpenPath = async (p: string) => {
    if (!p.trim()) return;
    setOpening(true);
    try {
      await openLocalRepository(p.trim());
    } finally {
      setOpening(false);
    }
  };

  const handlePickFolder = async () => {
    const picked = await platform.native.pickLocalFolder();
    if (!picked) document.getElementById("local-repo-path")?.focus();
    if (picked) {
      setManualPath(picked);
      await handleOpenPath(picked);
    }
  };

  const zh = locale === "zh";
  const known = new Set(
    local ? [...repos, ...archived, ...removed].map((r) => r.path) : [],
  );
  const candidates =
    localEnv?.detectedRepos.filter((r) => !known.has(r.path)).slice(0, 6) ?? [];
  return (
    <section className="wb-scroll onboarding">
      <div className="absolute left-3 top-3">
        <ExpandSidebar />
      </div>
      <div className="wb-start">
        <PrismBeam />
        <h1>
          {supportsLocal
            ? zh
              ? `欢迎使用 ${brandName}`
              : `Welcome to ${brandName}`
            : zh
              ? "连接开发主机"
              : "Connect a development host"}
        </h1>
        <p>
          {supportsLocal
            ? !features.remoteAccess ? zh?"打开本地文件夹，开始分析。":"Open a local folder to begin." : zh
              ? "打开本地文件夹，或连接主机继续开发。"
              : "Open a local folder or continue on a remote host."
            : t("onboarding.mobileSubtitle")}
        </p>
        {supportsLocal ? (
          <>
            <div className="welcome-links">
              <Action
                className="wb-primary"
                disabled={opening}
                onClick={() => void handlePickFolder()}
              >
                <FolderOpen size={19} />
                {t("onboarding.pickFolder")}
              </Action>
              {features.remoteAccess && <Action
                className="wb-secondary"
                onClick={() => setModal("addNodeOpen", true)}
              >
                <Server size={18} />
                {t("onboarding.connectRemote")}
              </Action>}
            </div>
            <section className="welcome-repos">
              {/* Manual path form */}
              <div className="flex gap-2">
                <Field
                  type="text"
                  id="local-repo-path"
                  value={manualPath}
                  onChange={(e) => setManualPath(e.target.value)}
                  onKeyDown={(e) => {
                    if (
                      e.key === "Enter" &&
                      !e.nativeEvent.isComposing &&
                      !opening
                    )
                      void handleOpenPath(manualPath);
                  }}
                  placeholder={t("onboarding.pathPlaceholder")}
                  className="font-mono-num prism-focus min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1.5 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                />
                <Action
                  type="button"
                  disabled={opening || !manualPath.trim()}
                  onClick={() => void handleOpenPath(manualPath)}
                  className="prism-focus shrink-0 rounded-lg bg-[var(--btn-primary-bg)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--btn-primary-fg)] hover:opacity-90 disabled:opacity-40"
                >
                  {t("onboarding.openPath")}
                </Action>
              </div>

              {[
                {
                  label: zh ? "已打开的项目" : "Open projects",
                  items: repos.map((repo) => ({
                    ...repo,
                    tree:
                      trees.find((w) => w.repoId === repo.id && w.isMain) ??
                      trees.find((w) => w.repoId === repo.id),
                  })),
                  registered: true,
                },
                {
                  label: zh
                    ? "本机发现的 Git 仓库"
                    : "Discovered Git repositories",
                  items: candidates.map((repo) => ({
                    ...repo,
                    tree: undefined,
                  })),
                  registered: false,
                },
              ].map(
                ({ items, label, registered }) =>
                  items.length > 0 && (
                    <div key={label}>
                      <h2 className="mb-1.5 text-xs font-medium text-[var(--text-secondary)]">
                        {label}
                      </h2>
                      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                        {items.map((repo) => (
                          <Action
                            key={repo.path}
                            type="button"
                            title={repo.path}
                            disabled={opening || (registered && !repo.tree)}
                            onClick={() =>
                              repo.tree
                                ? void useWorkbenchStore
                                    .getState()
                                    .selectWorktree(repo.tree.id)
                                : void handleOpenPath(repo.path)
                            }
                            className="prism-focus flex min-w-0 items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-left transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                          >
                            <FolderOpen
                              size={16}
                              className="shrink-0 text-[var(--text-secondary)]"
                            />
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                                {repo.name}
                              </span>
                              <span className="font-mono-num block truncate text-[10.5px] text-[var(--text-muted)]">
                                {repo.path}
                              </span>
                            </span>
                          </Action>
                        ))}
                      </div>
                    </div>
                  ),
              )}
            </section>

            <div className="wb-extras">
              <Action onClick={() => openSettings("agents")}>
                <Settings size={16} />
                {zh ? "管理助手" : "Manage agents"}
              </Action>
              <Action onClick={() => openSettings("profiles")}>
                {zh ? "配置 API" : "API profiles"}
              </Action>
            </div>
            <details className="env-details">
              <summary>{t("onboarding.envTitle")}</summary>
              <section className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--text-secondary)]">
                    <Terminal className="h-3.5 w-3.5" />
                    <span>{t("onboarding.envTitle")}</span>
                  </div>
                  <Action
                    type="button"
                    disabled={probingEnv}
                    onClick={() => {
                      void probeLocalEnv();
                      void refreshAgents();
                    }}
                    className="prism-focus inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                  >
                    <RefreshCw
                      className={`h-3 w-3 ${probingEnv ? "animate-spin" : ""}`}
                    />
                    <span>{t("onboarding.rescan")}</span>
                  </Action>
                </div>

                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <EnvToolCard
                    name="OpenAI Codex"
                    probe={localEnv?.codex}
                    t={t}
                  />
                  <EnvToolCard
                    name="Claude Code"
                    probe={localEnv?.claude}
                    t={t}
                  />
                  <EnvToolCard name="Git" probe={localEnv?.git} t={t} />
                </div>

                <div className="flex flex-wrap items-center gap-2 text-xs">
                  {!agents.length &&
                    localEnv?.additionalAgents?.map((name) => (
                      <span
                        key={name}
                        className="rounded-md bg-[var(--bg-elevated)] px-2 py-1"
                      >
                        {name}
                      </span>
                    ))}
                  {agents
                    .filter(
                      (a) =>
                        a.available && !["claude_code", "codex"].includes(a.id),
                    )
                    .map((a) => (
                      <span
                        key={a.id}
                        className="rounded-md bg-[var(--bg-elevated)] px-2 py-1"
                      >
                        {a.label} {a.version}
                      </span>
                    ))}
                  <Action
                    type="button"
                    onClick={() => openSettings("agents")}
                    className="prism-focus text-[var(--accent-sky)]"
                  >
                    {locale === "zh"
                      ? "检测与管理全部助手"
                      : "Discover and manage agents"}
                  </Action>
                </div>
                {/* Actionable Recommendations */}
                {localEnv && localEnv.recommendationCodes.length > 0 && (
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65 px-3.5 py-2.5 text-[12px] text-[var(--text-secondary)]">
                    <ul className="space-y-1">
                      {localEnv.recommendationCodes.map((code) => {
                        const key = `onboarding.rec.${code}` as I18nKey;
                        const isReady = code === "ready_local";
                        return (
                          <li key={code} className="flex items-start gap-2">
                            <span
                              className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${
                                isReady
                                  ? "bg-[var(--accent-emerald)]"
                                  : "bg-[var(--accent-amber)]"
                              }`}
                            />
                            <span>{t(key)}</span>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}
              </section>
            </details>
          </>
        ) : (
          /* Android / Mobile Remote-First Onboarding */
          <section className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 p-3 text-[12px] text-[var(--text-secondary)]">
              {t("onboarding.rec.mobile_connect_remote")}
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <Action
                type="button"
                onClick={() => setModal("addNodeOpen", true)}
                className="prism-focus flex items-center gap-3 rounded-xl border border-[var(--border-strong)] bg-[var(--btn-primary-bg)] p-3.5 text-left text-[var(--btn-primary-fg)] hover:opacity-90"
              >
                <Wifi className="h-5 w-5 shrink-0" />
                <div>
                  <div className="text-[13px] font-semibold">
                    {t("onboarding.connectRemote")}
                  </div>
                  <div className="text-[11px] opacity-80">
                    LAN / Tailscale / ZeroTier / SSH
                  </div>
                </div>
              </Action>
              <Action
                type="button"
                onClick={() => openSettings("coord")}
                className="prism-focus flex items-center gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                <Globe className="h-5 w-5 shrink-0 text-[var(--accent-sky)]" />
                <div>
                  <div className="text-[13px] font-semibold">
                    {t("settings.tab.coord")}
                  </div>
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    Citadel · Zero-Relay P2P
                  </div>
                </div>
              </Action>
            </div>
          </section>
        )}
      </div>
    </section>
  );
}
