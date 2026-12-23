import {
  Bot,
  Clock,
  FolderKanban,
  Monitor,
  Moon,
  Radio,
  Search,
  Settings,
  Sparkles,
  Sun,
} from "lucide-react";
import { Action } from "@/components/ui/Controls";
import { PrismLogo } from "@/components/ui/PrismLogo";
import { platform } from "@/platform";
import { features } from "@/platform/workspaces";
import { useV2Store } from "@/store/useV2Store";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";
import type { ThemePreference } from "@/theme/useTheme";

export function AppRail() {
  const t = useT();
  const locale = useWorkbenchStore((s) => s.locale);
  const workspaceView = useWorkbenchStore((s) => s.workspaceView);
  const setWorkspaceView = useWorkbenchStore((s) => s.setWorkspaceView);
  const sidebarCollapsed = useWorkbenchStore((s) => s.sidebarCollapsed);
  const setSidebarCollapsed = useWorkbenchStore((s) => s.setSidebarCollapsed);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const openSettings = useWorkbenchStore((s) => s.openSettings);
  const themePreference = useWorkbenchStore((s) => s.themePreference);
  const setThemePreference = useWorkbenchStore((s) => s.setThemePreference);
  const remoteControlEnabled = useWorkbenchStore((s) => s.remoteControlEnabled);
  const remoteControlBusy = useWorkbenchStore((s) => s.remoteControlBusy);
  const toggleRemoteControl = useWorkbenchStore((s) => s.toggleRemoteControl);
  const localEnv = useWorkbenchStore((s) => s.localEnv);
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const desk = useWorkbenchStore((s) => s.desk);
  const bots = useV2Store((s) => s.bots);
  const automationTriggers = useV2Store((s) => s.automationTriggers);

  const supportsLocal = localEnv
    ? localEnv.supportsLocal
    : !platform.isMobileOS;
  const totalAutomations = (desk?.jobs?.length ?? 0) + automationTriggers.length;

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

  return (
    <nav
      aria-label={locale === "zh" ? "应用主栏" : "Application rail"}
      className="app-rail hidden md:flex"
    >
      <div className="flex flex-col items-center gap-1.5">
        <Action
          type="button"
          onClick={() => {
            setWorkspaceView("chat");
            if (sidebarCollapsed) setSidebarCollapsed(false);
          }}
          title="PrismRover"
          aria-label="PrismRover"
          className="prism-focus flex h-8 w-8 items-center justify-center rounded-lg hover:bg-[var(--bg-hover)]"
        >
          <PrismLogo size={20} />
        </Action>

        <div className="my-0.5 h-px w-5 bg-[var(--border-subtle)]" />

        <Action
          type="button"
          aria-current={workspaceView === "chat" ? "page" : undefined}
          title={locale === "zh" ? "项目与会话" : "Projects & Chats"}
          aria-label={locale === "zh" ? "项目与会话" : "Projects & Chats"}
          onClick={() => {
            if (workspaceView === "chat") {
              setSidebarCollapsed(!sidebarCollapsed);
            } else {
              setWorkspaceView("chat");
              if (sidebarCollapsed) setSidebarCollapsed(false);
            }
          }}
          className="app-rail-btn prism-focus"
        >
          <FolderKanban className="h-4 w-4" />
        </Action>

        <Action
          type="button"
          aria-current={workspaceView === "rover" ? "page" : undefined}
          title={locale === "zh" ? "Rover 大脑与上下文" : "Rover Brain & Context"}
          aria-label="Rover"
          onClick={() => setWorkspaceView("rover")}
          className="app-rail-btn prism-focus"
        >
          <Sparkles className="h-4 w-4" />
        </Action>

        <Action
          type="button"
          aria-current={workspaceView === "bots" ? "page" : undefined}
          title={
            bots.length > 0
              ? `Bots (${bots.length})`
              : "Bots"
          }
          aria-label="Bots"
          onClick={() => setWorkspaceView("bots")}
          className="app-rail-btn prism-focus"
        >
          <Bot className="h-4 w-4" />
          {bots.length > 0 && (
            <span
              aria-hidden="true"
              className="font-mono-num absolute top-0.5 right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-[var(--bg-elevated)] px-0.5 text-[9px] text-[var(--text-secondary)] ring-1 ring-[var(--border-subtle)]"
            >
              {bots.length > 9 ? "9+" : bots.length}
            </span>
          )}
        </Action>

        <Action
          type="button"
          aria-current={workspaceView === "automations" ? "page" : undefined}
          title={
            locale === "zh"
              ? `定时与自动化${totalAutomations > 0 ? ` (${totalAutomations})` : ""}`
              : `Automations${totalAutomations > 0 ? ` (${totalAutomations})` : ""}`
          }
          aria-label={locale === "zh" ? "定时与自动化" : "Automations"}
          onClick={() => setWorkspaceView("automations")}
          className="app-rail-btn prism-focus"
        >
          <Clock className="h-4 w-4" />
          {totalAutomations > 0 && (
            <span
              aria-hidden="true"
              className="font-mono-num absolute top-0.5 right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-[var(--bg-elevated)] px-0.5 text-[9px] text-[var(--text-secondary)] ring-1 ring-[var(--border-subtle)]"
            >
              {totalAutomations > 9 ? "9+" : totalAutomations}
            </span>
          )}
        </Action>

        <Action
          type="button"
          onClick={() => setModal("cmdKOpen", true)}
          title={`${t("modal.cmdk.title")} (⌘K)`}
          aria-label={t("modal.cmdk.title")}
          className="app-rail-btn prism-focus"
        >
          <Search className="h-4 w-4" />
        </Action>
      </div>

      <div className="flex flex-col items-center gap-1.5">
        {features.remoteAccess && supportsLocal && (
          <Action
            type="button"
            disabled={viewOnly || remoteControlBusy}
            aria-pressed={remoteControlEnabled}
            onClick={() => void toggleRemoteControl(!remoteControlEnabled)}
            title={
              remoteControlEnabled
                ? `${t("sidebar.remoteOn")} — ${t("settings.remote.onDesc")}`
                : `${t("sidebar.remoteOff")} — ${t("settings.remote.offDesc")}`
            }
            aria-label={
              remoteControlEnabled
                ? t("sidebar.remoteOn")
                : t("sidebar.remoteOff")
            }
            className={`app-rail-btn prism-focus disabled:opacity-50 ${
              remoteControlEnabled ? "text-[var(--accent-emerald)]" : ""
            }`}
          >
            <Radio className="h-4 w-4" />
            {remoteControlEnabled && (
              <span
                aria-hidden="true"
                className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-[var(--accent-emerald)]"
              />
            )}
          </Action>
        )}

        <Action
          type="button"
          onClick={cycleTheme}
          title={`${t("settings.theme.title")}: ${themeLabel}`}
          aria-label={`${t("settings.theme.title")}: ${themeLabel}`}
          className="app-rail-btn prism-focus"
        >
          <ThemeIcon className="h-4 w-4" />
        </Action>

        <Action
          type="button"
          onClick={() => openSettings("general")}
          title={`${t("sidebar.settings")} (⌘,)`}
          aria-label={t("sidebar.settings")}
          className="app-rail-btn prism-focus"
        >
          <Settings className="h-4 w-4" />
        </Action>
      </div>
    </nav>
  );
}
