import { FolderManager } from "@/components/modals/Folders";
import { brandName } from "@/platform/workspaces";
import {Outlet,ExtensionEvents} from "@/platform/Outlet";
import { allowed,activeGit } from "@/platform/workspaces";
import { scopeOf, useDocuments } from "./store/documents";
import { QuitController } from "./components/modals/QuitDialog";
import { AutomationPanel } from "./components/Automation";
import { WorkspaceSplit } from "@/components/layout/WorkspaceSplit";
import { Action } from "@/components/ui/Controls";
import { useEffect, useState, useLayoutEffect, useRef } from "react";
import { Menu, Settings, X } from "lucide-react";
import { AppRail } from "@/components/layout/AppRail";
import { SidebarContent } from "@/components/layout/Sidebar";
import { MainCanvas } from "@/components/canvas/MainCanvas";
import { RoverWorkspace } from "@/components/workspaces/RoverWorkspace";
import { BotsWorkspace } from "@/components/workspaces/BotsWorkspace";
import { AutomationsWorkspace } from "@/components/workspaces/AutomationsWorkspace";
import { OnboardingView } from "@/components/onboarding/OnboardingView";
import { DocumentStage } from "@/components/documents/DocumentStage";
import { InspectorPane } from "@/components/inspector/InspectorPane";
import { DiffReviewer } from "@/components/inspector/DiffReviewer";
import { FileBrowserEditor } from "@/components/inspector/FileBrowserEditor";
import { PortPreviewPanel } from "@/components/inspector/PortPreviewPanel";
import { PtyPanel } from "@/components/inspector/PtyPanel";
import { MobileApprovalBanner } from "@/components/mobile/MobileApprovalBanner";
import { MobileDrawer } from "@/components/mobile/MobileDrawer";
import { MobileBottomTabs } from "@/components/mobile/MobileBottomTabs";
import { AddNodeModal } from "@/components/modals/AddNodeModal";
import { NewWorktreeModal } from "@/components/modals/NewWorktreeModal";
import { HandoffModal } from "@/components/modals/HandoffModal";
import { CommandPaletteModal } from "@/components/modals/CommandPaletteModal";
import { NodeManagerModal } from "@/components/modals/NodeManagerModal";
import { SettingsManagementModal } from "@/components/modals/SettingsManagementModal";
import { NetworkDiagnosticsModal } from "@/components/modals/NetworkDiagnosticsModal";
import { PrismLogo } from "@/components/ui/PrismLogo";
import { useResolvedTheme } from "@/theme/useTheme";
import { platform } from "@/platform";
import { listenForPush } from "@/transport/push";
import {
  initialTransport,
  useT,
  useWorkbenchStore,
} from "@/store/useWorkbenchStore";

function useIsMobile() {
  const [mobile, setMobile] = useState(() =>
    typeof window !== "undefined"
      ? window.matchMedia("(max-width: 767px)").matches
      : false,
  );
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 767px)");
    const onChange = (e: MediaQueryListEvent) => setMobile(e.matches);
    setMobile(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return mobile;
}

function useIsMediumSheet() {
  const [sheet, setSheet] = useState(() =>
    typeof window !== "undefined"
      ? window.matchMedia("(min-width: 768px) and (max-width: 1049px)").matches
      : false,
  );
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px) and (max-width: 1049px)");
    const onChange = (e: MediaQueryListEvent) => setSheet(e.matches);
    setSheet(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return sheet;
}

function useDesktopTray() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const online = useWorkbenchStore((s) =>
    s.nodes.some((n) => n.id === s.activeNodeId && n.status === "online"),
  );
  const running = useWorkbenchStore(
    (s) => s.threads.filter((t) => t.status === "working").length,
  );
  const count = useWorkbenchStore(
    (s) =>
      [...s.permissions, ...s.questions].filter((p) => p.status === "pending")
        .length,
  );
  useEffect(() => {
    if (!platform.isMobileOS && platform.native.listenTray)
      void platform.updateTray({ count, running, zh, online });
  }, [count, running, zh, online]);
  useEffect(() => {
    if (platform.isMobileOS) return;
    const unsubscribe = platform.native.listenTray?.((action) => {
      const s = useWorkbenchStore.getState();
      if (
        action === "schedules" ||
        action === "host" ||
        action === "settings"
      ) {
        s.openSettings(action === "settings" ? "general" : action);
        return;
      }
      const ids =
        action === "pending"
          ? [...s.permissions, ...s.questions]
              .filter((p) => p.status === "pending")
              .map((p) => p.threadId)
          : s.threads.filter((t) => t.status === "working").map((t) => t.id);
      const target = ids.find((id) => id !== s.activeThreadId) ?? ids[0];
      if (target) {
        s.setModal("settingsOpen", false);
        void s.selectThread(target);
      }
    });
    return () => {
      void unsubscribe?.then((off) => off());
    };
  }, []);
}

export function App() {
  useDesktopTray();
  const t = useT();
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const boot = useWorkbenchStore((s) => s.boot);
  const booting = useWorkbenchStore((s) => s.booting);
  const started = useRef(false);
  const themePreference = useWorkbenchStore((s) => s.themePreference);
  const setSidebarCollapsed = useWorkbenchStore((s) => s.setSidebarCollapsed);
  const setMobileDrawerOpen = useWorkbenchStore((s) => s.setMobileDrawerOpen);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const openSettings = useWorkbenchStore((s) => s.openSettings);
  const mobileTab = useWorkbenchStore((s) => s.mobileTab);
  const host = useWorkbenchStore((s) => s.activeNodeId);
  const inspectorTab = useWorkbenchStore((s) => s.inspectorTab);
  const inspectorOpen = useWorkbenchStore((s) => s.inspectorOpen);
  const repos = useWorkbenchStore((s) => s.repos);
  const threads = useWorkbenchStore((s) => s.threads);
  const workspaceView = useWorkbenchStore((s) => s.workspaceView);
  const onboardingDismissed = useWorkbenchStore((s) => s.onboardingDismissed);
  const toast = useWorkbenchStore((s) => s.toast);
  const clearToast = useWorkbenchStore((s) => s.clearToast);

  // Syncs light/dark/system preference with <meta name="color-scheme">, data-theme, and OS media events.
  useResolvedTheme(themePreference);

  const isMobile = useIsMobile();
  const isMediumSheet = useIsMediumSheet();
  const hasPorts = useWorkbenchStore(s=>s.portForwards.some(p=>p.status!=="closed" && (!p.worktreeId || p.worktreeId===s.activeWorktreeId)));
  const git=useWorkbenchStore(activeGit);
  const [requestedTool, setMobileDiffSub] = useState<
    "diff" | "files" | "ports"
  >("diff");
  const mobileDiffSub=allowed(requestedTool,git)?requestedTool:"files";

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void boot();
  }, [boot]);

  // Android UnifiedPush endpoint sync + offline blind wakeup deep-link handler.
  useEffect(() => {
    const bridge = window.AndroidPush;
    if (!bridge) return;

    return listenForPush(bridge);
  }, []);

  useEffect(() => {
    const warn = () =>
      useWorkbenchStore
        .getState()
        .showToast(
          useWorkbenchStore.getState().locale === "zh"
            ? "本地存储空间不足，草稿仅保留在内存中"
            : "Storage unavailable. Drafts are only in memory.",
          "error",
        );
    window.addEventListener("rover-storage-full", warn);
    const onKey = (e: KeyboardEvent) => {
      if (
        e.isComposing ||
        e.defaultPrevented ||
        document.querySelector("dialog[open]")
      )
        return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setModal("cmdKOpen", true);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        const s = useWorkbenchStore.getState();
        if (
          window.innerWidth < 768 ||
          (s.inspectorOpen && window.innerWidth < 1050)
        )
          s.setMobileDrawerOpen(!s.mobileDrawerOpen);
        else setSidebarCollapsed(!s.sidebarCollapsed);
      } else if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        openSettings("general");
      } else if (
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        !e.shiftKey &&
        e.key >= "1" &&
        e.key <= "9"
      ) {
        const index = Number(e.key) - 1;
        const s = useWorkbenchStore.getState();
        const ordered: typeof s.threads = [];
        for (const repo of s.repos) {
          const wtIds = new Set(
            s.worktrees.filter((w) => w.repoId === repo.id).map((w) => w.id),
          );
          for (const th of s.threads) {
            if (
              th.id !== "rover_main" &&
              !th.sideChatParentId &&
              wtIds.has(th.worktreeId)
            ) {
              ordered.push(th);
            }
          }
        }
        const target = ordered[index];
        if (target) {
          e.preventDefault();
          if (s.workspaceView === "chat" && s.activeThreadId === target.id) {
            window.dispatchEvent(new Event("rover-focus-composer"));
          } else {
            void s.selectThread(target.id);
          }
        }
      } else if (
        (e.metaKey || e.ctrlKey) &&
        e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "t"
      ) {
        if (useWorkbenchStore.getState().reopenLastClosedTab()) {
          e.preventDefault();
        }
      } else if (
        e.key === "Escape" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        window.innerWidth >= 768 &&
        window.innerWidth < 1050 &&
        useWorkbenchStore.getState().inspectorOpen
      ) {
        e.preventDefault();
        useWorkbenchStore.getState().setInspectorOpen(false);
      } else if (
        (e.metaKey || e.ctrlKey) &&
        (e.key === "`" || e.key.toLowerCase() === "j")
      ) {
        e.preventDefault();
        if (window.innerWidth < 768) {
          useWorkbenchStore.getState().setMobileTab("pty");
        } else {
          useWorkbenchStore.getState().toggleInspectorTab("pty");
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("rover-storage-full", warn);
      window.removeEventListener("keydown", onKey);
    };
  }, [setModal, setSidebarCollapsed, openSettings]);

  const wasMobile = useRef(isMobile);
  useLayoutEffect(() => {
    if (wasMobile.current === isMobile) return;
    wasMobile.current = isMobile;
    const docs = useDocuments.getState(),
      s = useWorkbenchStore.getState();
    const active = docs.tabs.some(
      (t) => t.scope === scopeOf(s) && t.id === docs.active,
    );
    if (isMobile) {
      if (!s.inspectorOpen) docs.focus();
      else if (active) s.setInspectorOpen(false);
    } else if (active && s.mobileTab === "chat") s.setInspectorOpen(true);
  }, [isMobile]);
  useEffect(() => {
    if (
      !isMobile ||
      !inspectorOpen ||
      !useWorkbenchStore.getState().inspectorOpen
    )
      return;
    if (inspectorTab === "diff" || inspectorTab === "files" || inspectorTab === "ports") {
      setMobileDiffSub(inspectorTab);
    }
    useWorkbenchStore
      .getState()
      .setMobileTab(inspectorTab === "pty" ? "pty" : "diff");
    useWorkbenchStore.getState().setInspectorOpen(false);
  }, [isMobile, inspectorOpen, inspectorTab]);

  const hasSessions = useWorkbenchStore(
    (s) => s.ptySessions.length > 0 || s.portForwards.length > 0,
  );
  const worktree = useWorkbenchStore((s) => s.activeWorktreeId);
  const isLocalHost = useWorkbenchStore(
    (s) =>
      !s.activeNodeId ||
      s.activeNodeId === initialTransport.localId ||
      s.nodes.some((n) => n.id === s.activeNodeId && n.linkKind === "local"),
  );
  const showOnboarding =
    workspaceView === "chat" &&
    (!onboardingDismissed ||
      (!hasSessions &&
        !repos.length &&
        !threads.some((th) => th.id !== "rover_main") &&
        isLocalHost));

  const centerStage =
    workspaceView === "rover" ? (
      <RoverWorkspace key={`rover:${host}`} />
    ) : workspaceView === "bots" ? (
      <BotsWorkspace key={`bots:${host}`} />
    ) : workspaceView === "automations" ? (
      <AutomationsWorkspace key={`auto:${host}`} />
    ) : (
      <MainCanvas key={host} />
    );

  return (
    <div
      style={
        platform.isMobileOS
          ? {
              paddingTop: "max(32px,env(safe-area-inset-top))",
              paddingBottom: "max(16px,env(safe-area-inset-bottom))",
            }
          : undefined
      }
      className="flex h-dvh w-screen flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]"
    >
      <AutomationPanel />
      {viewOnly && !isMobile && (
        <div
          role="status"
          className="fixed top-2 right-3 z-50 pointer-events-none rounded bg-[var(--bg-elevated)] px-3 text-xs"
        >
          {zh ? "此设备只读" : "View only"}
        </div>
      )}
      <QuitController />
      {booting &&
      platform.kind === "tauri" &&
      !platform.isMobileOS &&
      !repos.length ? (
        <div
          role="status"
          className="flex flex-1 items-center justify-center gap-3 text-sm text-[var(--text-secondary)]"
        >
          <PrismLogo size={26} />
          {zh ? "正在恢复工作区…" : "Restoring workspace…"}
        </div>
      ) : isMobile ? (
        <>
          {/* Compact Mobile Header */}
          <header className="mobile-header flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-2.5">
            <Action
              type="button"
              onClick={() => setMobileDrawerOpen(true)}
              aria-label={t("mobile.openDrawer")}
              className="prism-focus flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Menu className="h-4 w-4" />
            </Action>
            <div className="flex items-center gap-1.5">
              <PrismLogo size={23} />
              <span className="text-[13px] font-semibold tracking-tight">
                {brandName}
              </span>
              {viewOnly && (
                <span className="text-xs">{zh ? "· 只读" : "· Read only"}</span>
              )}
            </div>
            <Action
              type="button"
              onClick={() => openSettings("general")}
              aria-label={t("sidebar.settings")}
              className="prism-focus flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Settings className="h-4 w-4" />
            </Action>
          </header>

          <MobileApprovalBanner />
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {showOnboarding ? (
              <OnboardingView />
            ) : (
              <>
                {mobileTab === "chat" && (
                  <DocumentStage key={host}>{centerStage}</DocumentStage>
                )}
                {mobileTab === "diff" && (
                  <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                    <div className="flex shrink-0 items-center gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-2.5 py-1.5 text-[11.5px]">
                      {(
                        [
                          ["diff", t("inspector.diff")],
                          ["files", t("inspector.files")],
                          ["ports", t("inspector.ports")],
                        ] as const
                      ).filter(([id])=>allowed(id,git)).filter(([id])=>id!=="ports" || hasPorts || mobileDiffSub==="ports").map(([id, label]) => (
                        <Action
                          key={id}
                          type="button"
                          onClick={() => setMobileDiffSub(id)}
                          className={`rounded-lg px-2.5 py-1 font-medium ${
                            mobileDiffSub === id
                              ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                              : "text-[var(--text-muted)]"
                          }`}
                        >
                          {label}
                        </Action>
                      ))}
                    </div>
                    <div className="min-h-0 flex-1 overflow-hidden">
                      {mobileDiffSub === "diff" && (
                        <DiffReviewer key={JSON.stringify([host, worktree])} />
                      )}
                      {mobileDiffSub === "files" && (
                        <FileBrowserEditor
                          key={JSON.stringify([host, worktree])}
                        />
                      )}
                      {mobileDiffSub === "ports" && <PortPreviewPanel />}
                    </div>
                  </div>
                )}
                {mobileTab === "pty" && <PtyPanel key={host} showVirtualKeys />}
              </>
            )}
          </div>
          {!showOnboarding && <MobileBottomTabs />}
          <MobileDrawer />
        </>
      ) : (
        <div
          className="desktop-layout flex min-h-0 flex-1 overflow-hidden"
          data-tools={inspectorOpen || undefined}
        >
          <AppRail />
          <MobileDrawer />
          <WorkspaceSplit sidebar>
            <div className="rover-side h-full w-full">
              <SidebarContent />
            </div>
            {showOnboarding ? (
              <OnboardingView />
            ) : (
              <WorkspaceSplit sheet={isMediumSheet}>
                {centerStage}
                <InspectorPane key={host} />
              </WorkspaceSplit>
            )}
          </WorkspaceSplit>
        </div>
      )}

      {/* Native <dialog> Modals */}
      <AddNodeModal />
      <NewWorktreeModal key={host} />
      <FolderManager />
      <HandoffModal />
      <ExtensionEvents/><Outlet at="status"/>
      <CommandPaletteModal />
      <NodeManagerModal />
      <SettingsManagementModal />
      <NetworkDiagnosticsModal />

      {/* Crisp Status Toast */}
      {toast && (
        <div
          role="status"
          className={`fixed right-4 bottom-16 z-50 flex max-w-sm items-center gap-2 rounded-xl border px-3.5 py-2 text-[12px] shadow-lg md:bottom-4 ${
            toast.kind === "error"
              ? "border-[var(--accent-rose)]/45 bg-[var(--bg-surface)] text-[var(--accent-rose)]"
              : toast.kind === "success"
                ? "border-[var(--accent-emerald)]/45 bg-[var(--bg-surface)] text-[var(--accent-emerald)]"
                : "border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)]"
          }`}
        >
          <span className="truncate">{toast.text}</span>
          <Action
            type="button"
            onClick={clearToast}
            className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </Action>
        </div>
      )}
    </div>
  );
}
export default App;
