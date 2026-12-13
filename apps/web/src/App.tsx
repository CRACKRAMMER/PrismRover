import { useEffect, useState } from "react";
import { Menu, Settings, X } from "lucide-react";
import { SidebarContent } from "@/components/layout/Sidebar";
import { MainCanvas } from "@/components/canvas/MainCanvas";
import { OnboardingView } from "@/components/onboarding/OnboardingView";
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
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

function useIsMobile() {
  const [mobile, setMobile] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(max-width: 767px)").matches : false,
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

export function App() {
  const t = useT();
  const boot = useWorkbenchStore((s) => s.boot);
  const themePreference = useWorkbenchStore((s) => s.themePreference);
  const sidebarCollapsed = useWorkbenchStore((s) => s.sidebarCollapsed);
  const setSidebarCollapsed = useWorkbenchStore((s) => s.setSidebarCollapsed);
  const setMobileDrawerOpen = useWorkbenchStore((s) => s.setMobileDrawerOpen);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const openSettings = useWorkbenchStore((s) => s.openSettings);
  const mobileTab = useWorkbenchStore((s) => s.mobileTab);
  const repos = useWorkbenchStore((s) => s.repos);
  const threads = useWorkbenchStore((s) => s.threads);
  const onboardingDismissed = useWorkbenchStore((s) => s.onboardingDismissed);
  const toast = useWorkbenchStore((s) => s.toast);
  const clearToast = useWorkbenchStore((s) => s.clearToast);

  // Syncs light/dark/system preference with <meta name="color-scheme">, data-theme, and OS media events.
  useResolvedTheme(themePreference);

  const isMobile = useIsMobile();
  const [mobileDiffSub, setMobileDiffSub] = useState<"diff" | "files" | "ports">("diff");

  useEffect(() => {
    void boot();
  }, [boot]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setModal("cmdKOpen", true);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setSidebarCollapsed(!useWorkbenchStore.getState().sidebarCollapsed);
      } else if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        openSettings("general");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setModal, setSidebarCollapsed, openSettings]);

  const showOnboarding = !onboardingDismissed || (repos.length === 0 && threads.length === 0);

  return (
    <div className="flex h-dvh w-screen flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {isMobile ? (
        <>
          {/* Compact Mobile Header */}
          <header className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-2.5">
            <button
              type="button"
              onClick={() => setMobileDrawerOpen(true)}
              aria-label={t("mobile.openDrawer")}
              className="prism-focus flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Menu className="h-4 w-4" />
            </button>
            <div className="flex items-center gap-1.5">
              <PrismLogo size={17} />
              <span className="text-[13px] font-semibold tracking-tight">PrismRover</span>
            </div>
            <button
              type="button"
              onClick={() => openSettings("general")}
              aria-label={t("sidebar.settings")}
              className="prism-focus flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Settings className="h-4 w-4" />
            </button>
          </header>

          <MobileApprovalBanner />
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {showOnboarding ? (
              <OnboardingView />
            ) : (
              <>
                {mobileTab === "chat" && <MainCanvas />}
                {mobileTab === "diff" && (
                  <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                    <div className="flex shrink-0 items-center gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-2.5 py-1.5 text-[11.5px]">
                      {(
                        [
                          ["diff", t("inspector.diff")],
                          ["files", t("inspector.files")],
                          ["ports", t("inspector.ports")],
                        ] as const
                      ).map(([id, label]) => (
                        <button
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
                        </button>
                      ))}
                    </div>
                    <div className="min-h-0 flex-1 overflow-hidden">
                      {mobileDiffSub === "diff" && <DiffReviewer />}
                      {mobileDiffSub === "files" && <FileBrowserEditor />}
                      {mobileDiffSub === "ports" && <PortPreviewPanel />}
                    </div>
                  </div>
                )}
                {mobileTab === "pty" && <PtyPanel showVirtualKeys />}
              </>
            )}
          </div>
          {!showOnboarding && <MobileBottomTabs />}
          <MobileDrawer />
        </>
      ) : (
        /* Pure Codex Minimal 3-Zone Desktop Layout (No stacked top bar!) */
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {!sidebarCollapsed && (
            <div className="h-full w-[256px] shrink-0 border-r border-[var(--border-subtle)]">
              <SidebarContent />
            </div>
          )}
          {showOnboarding ? <OnboardingView /> : <MainCanvas />}
          {!showOnboarding && <InspectorPane />}
        </div>
      )}

      {/* Native <dialog> Modals */}
      <AddNodeModal />
      <NewWorktreeModal />
      <HandoffModal />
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
          <button type="button" onClick={clearToast} className="text-[var(--text-muted)] hover:text-[var(--text-primary)]">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
export default App;
