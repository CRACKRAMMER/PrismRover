import {connectedHost} from "@/store/hostStatus.logic";
import { useWindowShortcutSetup } from "./shortcuts/windowShortcut";
import { useKeys } from "@/components/modals/Shortcuts";
import {installWorkbenchKeys} from "./shortcuts/workbench";
import { Suspense, lazy, useEffect, useState, useLayoutEffect, useRef } from "react";
import { Menu, Settings, X } from "lucide-react";
import { FolderManager } from "@/components/modals/Folders";
import { brandName, allowed, activeGit } from "@/platform/workspaces";
import { Outlet, ExtensionEvents } from "@/platform/Outlet";
import { scopeOf, useDocuments } from "./store/documents";
import { QuitController } from "./components/modals/QuitDialog";
import { AutomationPanel } from "./components/Automation";
import { useCenterStage } from "./components/layout/useCenterStage";
import { WorkspaceSplit } from "@/components/layout/WorkspaceSplit";
import { Action } from "@/components/ui/Controls";
import { useV2Store } from "@/store/useV2Store";
import { PendingRefresh } from "@/components/layout/PendingRefresh";
import { SidebarContent } from "@/components/layout/Sidebar";
import { ThreadControlBar } from "@/components/canvas/ThreadControlBar";
import { MainCanvas } from "@/components/canvas/MainCanvas";
import { DocumentStage } from "@/components/documents/DocumentStage";
import { InspectorPane } from "@/components/inspector/InspectorPane";
import { MobileApprovalBanner } from "@/components/mobile/MobileApprovalBanner";
import { MobileDrawer } from "@/components/mobile/MobileDrawer";
import { MobileCharts, useDeviceCharts } from "@/components/mobile/MobileCharts";
import { MobileBottomTabs } from "@/components/mobile/MobileBottomTabs";
import { GlobalNeedsYouPopup } from "@/components/canvas/GlobalNeedsYouPopup";
import { PrismLogo } from "@/components/ui/PrismLogo";
import { useResolvedTheme } from "@/theme/useTheme";
import { platform } from "@/platform";
import {openWorkflow,useWorkflowSync,useWorkflowRequests} from "@/components/automation/workflowInbox";
import {useInbox,useNeedsYou} from "@/components/canvas/useNeedsYou";
import {navigateTarget,openLocal,openNotice} from "@/components/canvas/decisionNavigation";
import { listenForPush } from "@/transport/push";
import {
  initialTransport,
  useT,
  useWorkbenchStore,
} from "@/store/useWorkbenchStore";

// Lazy-loaded secondary workspaces & heavy panels (keeps initial entry chunk lean)
const LazyRoverWorkspace = lazy(() =>
  import("@/components/workspaces/RoverWorkspace").then((m) => ({
    default: m.RoverWorkspace,
  })),
);
const LazyAutomationsWorkspace = lazy(() =>
  import("@/components/workspaces/AutomationsWorkspace").then((m) => ({
    default: m.AutomationsWorkspace,
  })),
);
const LazySwarmView = lazy(() =>
  import("@/components/workspaces/SwarmView").then((m) => ({
    default: m.SwarmView,
  })),
);
const LazyUsageWorkspace = lazy(() =>
  import("@/components/workspaces/UsageWorkspace").then((m) => ({
    default: m.UsageWorkspace,
  })),
);
const LazyOnboardingView = lazy(() =>
  import("@/components/onboarding/OnboardingView").then((m) => ({
    default: m.OnboardingView,
  })),
);

// Lazy-loaded mobile panels
const LazyDiffReviewer = lazy(() =>
  import("@/components/inspector/DiffReviewer").then((m) => ({
    default: m.DiffReviewer,
  })),
);
const LazyFileBrowserEditor = lazy(() =>
  import("@/components/inspector/FileBrowserEditor").then((m) => ({
    default: m.FileBrowserEditor,
  })),
);
const LazyPortPreviewPanel = lazy(() =>
  import("@/components/inspector/PortPreviewPanel").then((m) => ({
    default: m.PortPreviewPanel,
  })),
);
const LazyPtyPanel = lazy(() =>
  import("@/components/inspector/PtyPanel").then((m) => ({
    default: m.PtyPanel,
  })),
);

// Lazy-loaded modals (mounted on demand to avoid initial bundle bloat & closed-modal hook churn)
const LazyAddNodeModal = lazy(() =>
  import("@/components/modals/AddNodeModal").then((m) => ({
    default: m.AddNodeModal,
  })),
);
const LazyAdoptCliSessionModal = lazy(() =>
  import("@/components/modals/AdoptCliSessionModal").then((m) => ({
    default: m.AdoptCliSessionModal,
  })),
);
const LazyNewWorktreeModal = lazy(() =>
  import("@/components/modals/NewWorktreeModal").then((m) => ({
    default: m.NewWorktreeModal,
  })),
);
const LazyHandoffModal = lazy(() =>
  import("@/components/modals/HandoffModal").then((m) => ({
    default: m.HandoffModal,
  })),
);
const LazyNavigator = lazy(() => import("@/components/modals/ProjectNavigator"));
const LazyCommandPaletteModal = lazy(() =>
  import("@/components/modals/CommandPaletteModal").then((m) => ({
    default: m.CommandPaletteModal,
  })),
);
const LazyNodeManagerModal = lazy(() =>
  import("@/components/modals/NodeManagerModal").then((m) => ({
    default: m.NodeManagerModal,
  })),
);
const LazySettingsManagementModal = lazy(() =>
  import("@/components/modals/SettingsManagementModal").then((m) => ({
    default: m.SettingsManagementModal,
  })),
);
const LazyNetworkDiagnosticsModal = lazy(() =>
  import("@/components/modals/NetworkDiagnosticsModal").then((m) => ({
    default: m.NetworkDiagnosticsModal,
  })),
);

function WorkspaceFallback() {
  return (
    <div className="flex flex-1 items-center justify-center text-[12px] text-[var(--text-muted)]">
      …
    </div>
  );
}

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
  const entries=useNeedsYou();
  const {remote,unseen,count:conversations}=useInbox(entries);
  const count=conversations+useWorkflowRequests().total;
  const currentInbox=useRef({entries,remote,unseen});
  useEffect(()=>{currentInbox.current={entries,remote,unseen};},[entries,remote,unseen]);
  useEffect(()=>{
    const onNotice=(event:Event)=>openNotice((event as CustomEvent<string>).detail);
    window.addEventListener("prismrover-notice-tap",onNotice);
    const off=platform.native.listenNotice?.(openNotice).catch(()=>undefined);
    return ()=>{
      window.removeEventListener("prismrover-notice-tap",onNotice);
      void off?.then(remove=>remove?.()).catch(()=>{});
    }
  },[]);
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const online = useWorkbenchStore((s) =>
    s.nodes.some((n) => n.id === s.activeNodeId && n.status === "online"),
  );
  const running = useWorkbenchStore((s) => {
    let n = 0;
    for (const t of s.threads) if (t.status === "working") n += 1;
    return n;
  });
  useEffect(() => {
    if (!platform.isMobileOS && platform.native.listenTray)
      void platform.updateTray({ count,running,zh,online });
  }, [count,running,zh,online]);
  useEffect(() => {
    if (platform.isMobileOS) return;
    const unsubscribe = platform.native.listenTray?.((action) => {
      const s = useWorkbenchStore.getState();
      if (
        action === "schedules" ||
        action === "host" ||
        action === "settings"
      ) {
        if (action === "schedules") {
          s.setAutomationsTab("triggers");
          s.setWorkspaceView("automations");
        } else {
          s.openSettings(action === "settings" ? "general" : action);
        }
        return;
      }
      if(action==="pending"){
        const {entries,remote,unseen}=currentInbox.current;
        const next=entries.find(e=>unseen.has(e.key))??remote.find(e=>!e.seen)??entries[0]??remote[0];
        if(next&&"owner" in next)void openLocal(next.owner,next.key);
        else if(next)void navigateTarget(next);
        else openWorkflow();
        return;
      }
      const ids = s.threads.filter((t) => t.status === "working").map((t) => t.id);
      const target = ids.find((id) => id !== s.activeThreadId) ?? ids[0];
      if (target) {
        s.setModal("settingsOpen", false);
        void s.selectThread(target);
      }
    }).catch(() => undefined);
    return () => {
      void unsubscribe?.then((off) => off?.());
    };
  }, []);
}

// The drawer unmounts when closed. Keep host-owned automation state
// live across layout changes and resync after a dropped connection.
function useAutomationSync() {
  const node = useWorkbenchStore((s) => s.activeNodeId);
  const transport = useWorkbenchStore((s) => s.transport);
  const connected = !!useWorkbenchStore(connectedHost);
  useEffect(() => {
    if (!node || !connected) return;
    const { refreshBots, refreshAutomationTriggers } = useV2Store.getState();
    const off = transport.on("automation.changed", ({ scope }, meta) => {
      if (meta.nodeId !== node || useWorkbenchStore.getState().transport !== transport) return;
      if (scope === "bot") void refreshBots();
      if (scope === "trigger" || scope === "bot") void refreshAutomationTriggers();
    });
    void refreshBots();
    void refreshAutomationTriggers();
    return off;
  }, [connected, node, transport]);
}

export function App() {
  useWindowShortcutSetup(useKeys(s=>s.upload));
  useDesktopTray();
  useAutomationSync();
  useWorkflowSync();
  const t = useT();
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const boot = useWorkbenchStore((s) => s.boot);
  const booting = useWorkbenchStore((s) => s.booting);
  const started = useRef(false);
  const themePreference = useWorkbenchStore((s) => s.themePreference);
  const setThemePreference = useWorkbenchStore((s) => s.setThemePreference);
  const setMobileDrawerOpen = useWorkbenchStore((s) => s.setMobileDrawerOpen);
  const openSettings = useWorkbenchStore((s) => s.openSettings);
  const mobileTab = useWorkbenchStore((s) => s.mobileTab);
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const host = useWorkbenchStore((s) => s.activeNodeId);
  const inspectorTab = useWorkbenchStore((s) => s.inspectorTab);
  const inspectorOpen = useWorkbenchStore((s) => s.inspectorOpen);
  const repos = useWorkbenchStore((s) => s.repos);
  const threads = useWorkbenchStore((s) => s.threads);
  const workspaceView = useWorkbenchStore((s) => s.workspaceView);
  const roverOpen = useWorkbenchStore((s) => s.roverOpen);
  const onboardingDismissed = useWorkbenchStore((s) => s.onboardingDismissed);
  const toast = useWorkbenchStore((s) => s.toast);
  const clearToast = useWorkbenchStore((s) => s.clearToast);

  // Modal open flags (defer chunk loading & mount until first needed)
  const addNodeOpen = useWorkbenchStore((s) => s.addNodeOpen);
  const nav = useWorkbenchStore((s) => s.navigatorRequest);
  const adoptOpen = useWorkbenchStore((s) => s.adoptOpen);
  const newWorktreeOpen = useWorkbenchStore((s) => s.newWorktreeOpen);
  const handoffOpen = useWorkbenchStore((s) => s.handoffOpen);
  const cmdKOpen = useWorkbenchStore((s) => s.cmdKOpen);
  const nodeManagerOpen = useWorkbenchStore((s) => s.nodeManagerOpen);
  const settingsOpen = useWorkbenchStore((s) => s.settingsOpen);
  const diagnosticsOpen = useWorkbenchStore((s) => s.diagnosticsOpen);

  // Keep CommandPalette mounted once opened so its nested Vault/Cleanup dialogs remain intact when cmdK closes.
  const [cmdKEverOpened, setCmdKEverOpened] = useState(false);
  useEffect(() => {
    if (cmdKOpen) setCmdKEverOpened(true);
  }, [cmdKOpen]);

  // Syncs light/dark/system preference with <meta name="color-scheme">, data-theme, OS media events, and cross-tab storage.
  useResolvedTheme(themePreference, setThemePreference);

  const isMobile = useIsMobile();
  const isMediumSheet = useIsMediumSheet();
  const hasPorts = useWorkbenchStore((s) =>
    s.portForwards.some(
      (p) =>
        p.status !== "closed" &&
        (!p.worktreeId || p.worktreeId === s.activeWorktreeId),
    ),
  );
  const git = useWorkbenchStore(activeGit);
  const charts = useDeviceCharts(isMobile && mobileTab === "diff");
  const [requestedTool, setMobileDiffSub] = useState<
    "diff" | "files" | "ports" | "charts"
  >("diff");
  const mobileDiffSub = allowed(requestedTool, git) ? requestedTool : "files";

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
    const lastWarning = new Map<string, number>();
    const warn = (event: Event) => {
      const last = lastWarning.get(event.type);
      const now = performance.now();
      if (last !== undefined && now - last < 15_000) return;
      lastWarning.set(event.type, now);
      const { locale, showToast } = useWorkbenchStore.getState();
      const zh = locale === "zh";
      showToast(
        event.type === "rover-storage-full"
          ? zh ? "本地存储不可用，请在关闭前备份草稿" : "Storage unavailable. Copy your draft before closing."
          : zh ? "设置仅本次生效，本地存储不可用" : "Storage unavailable. Setting applies to this window only.",
        "error",
      );
    };
    window.addEventListener("rover-storage-full", warn);
    window.addEventListener("rover-preference-failed", warn);
    const cleanup = installWorkbenchKeys();
    return () => {
      window.removeEventListener("rover-storage-full", warn);
      window.removeEventListener("rover-preference-failed", warn);
      cleanup();
    };
  }, []);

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
  const mobileThread = isMobile && threads.find(th => th.id === activeThreadId);
  const mobileTitle = mobileThread && mobileThread.title;
  const mobileProject = mobileThread && repos.find(repo => repo.id === mobileThread.repoId)?.name;
  const isLocalHost = useWorkbenchStore(
    (s) =>
      !s.activeNodeId ||
      s.activeNodeId === initialTransport.localId ||
      s.nodes.some((n) => n.id === s.activeNodeId && n.linkKind === "local"),
  );
  const showOnboarding =
    workspaceView === "chat" &&
    !roverOpen &&
    (!onboardingDismissed ||
      (!hasSessions &&
        !repos.length &&
        !threads.some((th) => th.id !== "rover_main") &&
        isLocalHost));

  const {slot:centerStage,surface}=useCenterStage(
    workspaceView === "automations" ? (
      <Suspense fallback={<WorkspaceFallback />}>
        <LazyAutomationsWorkspace key={`auto:${host}`} />
      </Suspense>
    ) : workspaceView === "swarm" ? (
      <Suspense fallback={<WorkspaceFallback />}>
        <LazySwarmView key={`swarm:${host}`} />
      </Suspense>
    ) : workspaceView === "usage" ? (
      <Suspense fallback={<WorkspaceFallback />}>
        <LazyUsageWorkspace key={`usage:${host}`} />
      </Suspense>
    ) : roverOpen ? (
      <Suspense fallback={<WorkspaceFallback />}>
        <LazyRoverWorkspace key={`rover:${host}`} />
      </Suspense>
    ) : (
      <MainCanvas key={host} compact={isMobile} />
    ));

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
      {surface}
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
      <PendingRefresh key={host} />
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
            {mobileThread && mobileTab === "chat" && !roverOpen && workspaceView === "chat" ? (
              <ThreadControlBar key={JSON.stringify([host, mobileThread.id])} compact thread={mobileThread} />
            ) : (
              <div className="flex min-w-0 flex-1 items-center justify-center gap-1.5 px-2">
                {mobileTitle && !roverOpen && workspaceView === "chat" ? (
                  <div className="min-w-0 text-center leading-tight">
                    <div className="truncate text-[13px] font-semibold">{mobileTitle}</div>
                    {mobileProject && <div className="truncate text-[11px] text-[var(--text-muted)]">{mobileProject}</div>}
                  </div>
                ) : (
                  <><PrismLogo size={21} /><span className="truncate text-[13px] font-semibold">{brandName}</span></>
                )}
                {viewOnly && (
                  <span className="shrink-0 text-xs">{zh ? "· 只读" : "· Read only"}</span>
                )}
              </div>
            )}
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
              <Suspense fallback={<WorkspaceFallback />}>
                <LazyOnboardingView />
              </Suspense>
            ) : (
              <>
                {mobileTab === "chat" && (
                  <DocumentStage key={host}>{centerStage}</DocumentStage>
                )}
                {mobileTab === "diff" && (
                  <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                    <div className="flex shrink-0 items-center gap-1 overflow-x-auto whitespace-nowrap border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-2.5 py-1.5 text-[11.5px]">
                      {(
                        [
                          ["diff", t("inspector.diff")],
                          ["files", t("inspector.files")],
                          ["ports", t("inspector.ports")],
                          ["charts", zh ? "看板" : "Boards"],
                        ] as const
                      )
                        .filter(([id]) => allowed(id, git))
                        .filter(
                          ([id]) =>
                            (id !== "ports" || hasPorts || mobileDiffSub === "ports") &&
                            (id !== "charts" || charts.view?.items.length || mobileDiffSub === "charts"),
                        )
                        .map(([id, label]) => (
                          <Action
                            key={id}
                            type="button"
                            onClick={() => setMobileDiffSub(id)}
                            className={`shrink-0 min-h-9 rounded-lg px-2.5 py-1 font-medium ${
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
                      <Suspense fallback={<WorkspaceFallback />}>
                        {mobileDiffSub === "diff" && (
                          <LazyDiffReviewer
                            key={JSON.stringify([host, worktree])}
                          />
                        )}
                        {mobileDiffSub === "files" && (
                          <LazyFileBrowserEditor
                            key={JSON.stringify([host, worktree])}
                          />
                        )}
                        {mobileDiffSub === "ports" && <LazyPortPreviewPanel />}
                        {mobileDiffSub === "charts" && <MobileCharts key={charts.view?.snapshotId ?? "list"} model={charts} />}
                      </Suspense>
                    </div>
                  </div>
                )}
                {mobileTab === "pty" && (
                  <Suspense fallback={<WorkspaceFallback />}>
                    <LazyPtyPanel key={host} showVirtualKeys />
                  </Suspense>
                )}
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
          <MobileDrawer />
          <WorkspaceSplit sidebar>
            <div className="rover-side h-full w-full">
              <SidebarContent />
            </div>
            {showOnboarding ? (
              <Suspense fallback={<WorkspaceFallback />}>
                <LazyOnboardingView />
              </Suspense>
            ) : (
              <WorkspaceSplit sheet={isMediumSheet}>
                {centerStage}
                <InspectorPane key={host} />
              </WorkspaceSplit>
            )}
          </WorkspaceSplit>
        </div>
      )}

      {/* Conditionally-Mounted Lazy Modals */}
      <Suspense fallback={null}>
        {addNodeOpen && <LazyAddNodeModal />}
        {nav && <LazyNavigator key={host} request={nav} />}
        {adoptOpen && (
          <LazyAdoptCliSessionModal
            key={host}
            open
            onClose={() => useWorkbenchStore.getState().setModal("adoptOpen", false)}
          />
        )}
        {newWorktreeOpen && <LazyNewWorktreeModal key={host} />}
        {handoffOpen && <LazyHandoffModal />}
        {(cmdKOpen || cmdKEverOpened) && <LazyCommandPaletteModal />}
        {nodeManagerOpen && <LazyNodeManagerModal />}
        {settingsOpen && <LazySettingsManagementModal key={host} />}
        {diagnosticsOpen && <LazyNetworkDiagnosticsModal />}
      </Suspense>
      <FolderManager />
      <ExtensionEvents />
      <Outlet at="status" />
      <GlobalNeedsYouPopup isMobile={isMobile} />

      {/* Crisp Status Toast */}
      {toast && (
        <div
          role="status"
          data-testid="workbench-toast"
          style={{top: "calc(env(safe-area-inset-top, 0px) + 52px)"}}
          className={`fixed left-1/2 -translate-x-1/2 z-50 flex max-w-[min(26rem,92vw)] items-center gap-2 rounded-xl border px-3.5 py-2 text-[12px] shadow-lg ${
            toast.kind === "error"
              ? "border-[var(--accent-rose)]/45 bg-[var(--bg-surface)] text-[var(--accent-rose)]"
              : toast.kind === "success"
                ? "border-[var(--accent-emerald)]/45 bg-[var(--bg-surface)] text-[var(--accent-emerald)]"
                : "border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)]"
          }`}
        >
          <span className="line-clamp-3 break-words" title={toast.text}>{toast.text}</span>
          <Action
            type="button"
            aria-label={zh ? "关闭提示" : "Dismiss notification"}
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
