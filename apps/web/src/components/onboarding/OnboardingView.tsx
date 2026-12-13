import { useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Globe,
  RefreshCw,
  Server,
  Settings,
  Terminal,
  Wifi,
} from "lucide-react";
import { PrismLogo } from "@/components/ui/PrismLogo";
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
          <div className="text-[13px] font-semibold text-[var(--text-primary)]">{name}</div>
          <div className="font-mono-num mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
            {probe?.version || probe?.path || (installed ? "Detected" : "Not in PATH")}
          </div>
        </div>
        <span className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${badge.cls}`}>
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
  const localEnv = useWorkbenchStore((s) => s.localEnv);
  const probingEnv = useWorkbenchStore((s) => s.probingEnv);
  const probeLocalEnv = useWorkbenchStore((s) => s.probeLocalEnv);
  const openLocalRepository = useWorkbenchStore((s) => s.openLocalRepository);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const openSettings = useWorkbenchStore((s) => s.openSettings);

  const [manualPath, setManualPath] = useState("");
  const [opening, setOpening] = useState(false);

  const supportsLocal = localEnv ? localEnv.supportsLocal : !platform.isMobileOS;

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
    if (picked) {
      setManualPath(picked);
      await handleOpenPath(picked);
    }
  };

  return (
    <main className="flex flex-1 flex-col overflow-y-auto bg-[var(--bg-canvas)] px-5 py-8 sm:px-8">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 my-auto">
        {/* Hero */}
        <div className="flex flex-col items-start gap-2.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-xs">
              <PrismLogo size={22} />
            </div>
            <div>
              <h1 className="text-[20px] font-semibold tracking-tight text-[var(--text-primary)]">
                {t("onboarding.title")}
              </h1>
              <p className="text-[12.5px] text-[var(--text-secondary)]">
                {supportsLocal ? t("onboarding.subtitle") : t("onboarding.mobileSubtitle")}
              </p>
            </div>
          </div>
        </div>

        {supportsLocal ? (
          <>
            {/* Local CLI Environment Health */}
            <section className="space-y-2.5">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--text-secondary)]">
                  <Terminal className="h-3.5 w-3.5" />
                  <span>{t("onboarding.envTitle")}</span>
                </div>
                <button
                  type="button"
                  disabled={probingEnv}
                  onClick={() => void probeLocalEnv()}
                  className="prism-focus inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${probingEnv ? "animate-spin" : ""}`} />
                  <span>{t("onboarding.rescan")}</span>
                </button>
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <EnvToolCard name="OpenAI Codex" probe={localEnv?.codex} t={t} />
                <EnvToolCard name="Claude Code" probe={localEnv?.claude} t={t} />
                <EnvToolCard name="Git" probe={localEnv?.git} t={t} />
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
                              isReady ? "bg-[var(--accent-emerald)]" : "bg-[var(--accent-amber)]"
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

            {/* Open Local Git Repository */}
            <section className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-[13px] font-semibold text-[var(--text-primary)]">
                  <FolderGit2 className="h-4 w-4 text-[var(--accent-sky)]" />
                  <span>{t("onboarding.reposTitle")}</span>
                </div>
                <button
                  type="button"
                  disabled={opening}
                  onClick={() => void handlePickFolder()}
                  className="prism-focus inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  <span>{t("onboarding.pickFolder")}</span>
                </button>
              </div>

              {/* Manual path form */}
              <div className="flex gap-2">
                <input
                  type="text"
                  value={manualPath}
                  onChange={(e) => setManualPath(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleOpenPath(manualPath);
                  }}
                  placeholder={t("onboarding.pathPlaceholder")}
                  className="font-mono-num prism-focus min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1.5 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                />
                <button
                  type="button"
                  disabled={opening || !manualPath.trim()}
                  onClick={() => void handleOpenPath(manualPath)}
                  className="prism-focus shrink-0 rounded-lg bg-[var(--btn-primary-bg)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--btn-primary-fg)] hover:opacity-90 disabled:opacity-40"
                >
                  {t("onboarding.openPath")}
                </button>
              </div>

              {/* Auto-detected local Git repos */}
              {localEnv && localEnv.detectedRepos.length > 0 && (
                <div className="grid grid-cols-1 gap-1.5 pt-1 sm:grid-cols-2">
                  {localEnv.detectedRepos.slice(0, 6).map((repo) => (
                    <button
                      key={repo.path}
                      type="button"
                      disabled={opening}
                      onClick={() => void handleOpenPath(repo.path)}
                      className="prism-focus group flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-left transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                            {repo.name}
                          </span>
                          {repo.branch && (
                            <span className="font-mono-num inline-flex shrink-0 items-center gap-0.5 rounded bg-[var(--bg-elevated)] px-1.5 py-px text-[10px] text-[var(--text-secondary)]">
                              <GitBranch className="h-2.5 w-2.5" />
                              {repo.branch}
                            </span>
                          )}
                        </div>
                        <div className="font-mono-num mt-0.5 truncate text-[10.5px] text-[var(--text-muted)]">
                          {repo.path}
                        </div>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </section>

            {/* Optional Remote & API Profile links */}
            <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-[12px] text-[var(--text-secondary)]">
              <span>{t("onboarding.remoteOptional")}</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => openSettings("profiles")}
                  className="prism-focus inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  <Settings className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                  <span>{locale === "zh" ? "配置 API Profiles" : "API Profiles"}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setModal("addNodeOpen", true)}
                  className="prism-focus inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  <Server className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                  <span>{t("onboarding.connectRemote")}</span>
                </button>
              </div>
            </div>
          </>
        ) : (
          /* Android / Mobile Remote-First Onboarding */
          <section className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 p-3 text-[12px] text-[var(--text-secondary)]">
              {t("onboarding.rec.mobile_connect_remote")}
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <button
                type="button"
                onClick={() => setModal("addNodeOpen", true)}
                className="prism-focus flex items-center gap-3 rounded-xl border border-[var(--border-strong)] bg-[var(--btn-primary-bg)] p-3.5 text-left text-[var(--btn-primary-fg)] hover:opacity-90"
              >
                <Wifi className="h-5 w-5 shrink-0" />
                <div>
                  <div className="text-[13px] font-semibold">{t("onboarding.connectRemote")}</div>
                  <div className="text-[11px] opacity-80">LAN / Tailscale / ZeroTier / SSH</div>
                </div>
              </button>
              <button
                type="button"
                onClick={() => openSettings("coord")}
                className="prism-focus flex items-center gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                <Globe className="h-5 w-5 shrink-0 text-[var(--accent-sky)]" />
                <div>
                  <div className="text-[13px] font-semibold">{t("settings.tab.coord")}</div>
                  <div className="text-[11px] text-[var(--text-secondary)]">Citadel · Zero-Relay P2P</div>
                </div>
              </button>
            </div>
          </section>
        )}
      </div>
    </main>
  );
}
