import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { TopTelemetryBar } from "@/components/layout/TopTelemetryBar";
import { SidebarContent } from "@/components/layout/Sidebar";
import { MainCanvas } from "@/components/canvas/MainCanvas";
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
  const sidebarCollapsed = useWorkbenchStore((s) => s.sidebarCollapsed);
  const setSidebarCollapsed = useWorkbenchStore((s) => s.setSidebarCollapsed);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const mobileTab = useWorkbenchStore((s) => s.mobileTab);
  const toast = useWorkbenchStore((s) => s.toast);
  const clearToast = useWorkbenchStore((s) => s.clearToast);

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
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setModal, setSidebarCollapsed]);

  return (
    <div className="flex h-dvh w-screen flex-col overflow-hidden bg-[#09090B] text-zinc-100">
      <TopTelemetryBar />

      {isMobile ? (
        <>
          <MobileApprovalBanner />
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {mobileTab === "chat" && <MainCanvas />}
            {mobileTab === "diff" && (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <div className="flex shrink-0 items-center gap-1 border-b border-[#27272A] bg-[#111114] px-2.5 py-1 text-[11px]">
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
                      className={`rounded px-2.5 py-1 font-medium ${
                        mobileDiffSub === id ? "bg-[#18181B] text-zinc-100" : "text-zinc-500"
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
          </div>
          <MobileBottomTabs />
          <MobileDrawer />
        </>
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {!sidebarCollapsed && (
            <div className="hidden h-full w-[260px] shrink-0 border-r border-[#27272A] md:block">
              <SidebarContent />
            </div>
          )}
          <MainCanvas />
          <InspectorPane />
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
          className={`fixed right-3 bottom-14 z-50 flex max-w-sm items-center gap-2 rounded border px-3 py-2 text-[12px] shadow-xl md:bottom-3 ${
            toast.kind === "error"
              ? "border-[#F43F5E]/50 bg-[#18181B] text-[#F43F5E]"
              : toast.kind === "success"
                ? "border-[#10B981]/50 bg-[#18181B] text-emerald-200"
                : "border-[#27272A] bg-[#18181B] text-zinc-200"
          }`}
        >
          <span className="truncate">{toast.text}</span>
          <button type="button" onClick={clearToast} className="text-zinc-500 hover:text-zinc-200">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
export default App;
