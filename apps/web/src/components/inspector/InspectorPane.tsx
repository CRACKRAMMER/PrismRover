import { useRef } from "react";
import { FileCode2, GitCompare, Globe, Terminal } from "lucide-react";
import { DiffReviewer } from "./DiffReviewer";
import { FileBrowserEditor } from "./FileBrowserEditor";
import { PtyPanel } from "./PtyPanel";
import { PortPreviewPanel } from "./PortPreviewPanel";
import { useT, useWorkbenchStore, type InspectorTab } from "@/store/useWorkbenchStore";

export function InspectorPane() {
  const t = useT();
  const layoutMode = useWorkbenchStore((s) => s.layoutMode);
  const inspectorWidth = useWorkbenchStore((s) => s.inspectorWidth);
  const setInspectorWidth = useWorkbenchStore((s) => s.setInspectorWidth);
  const inspectorTab = useWorkbenchStore((s) => s.inspectorTab);
  const setInspectorTab = useWorkbenchStore((s) => s.setInspectorTab);
  const activeWorktreeId = useWorkbenchStore((s) => s.activeWorktreeId);
  const gitDiffMap = useWorkbenchStore((s) => s.gitDiff);
  const ptySessions = useWorkbenchStore((s) => s.ptySessions);
  const portForwards = useWorkbenchStore((s) => s.portForwards);

  const dragging = useRef(false);

  if (layoutMode === "focus") return null;

  const diffCount = activeWorktreeId ? (gitDiffMap[activeWorktreeId]?.files.length ?? 0) : 0;
  const runningPtys = ptySessions.filter((p) => p.status === "running").length;

  const tabs: Array<{ id: InspectorTab; label: string; icon: typeof GitCompare; badge?: number }> = [
    { id: "diff", label: t("inspector.diff"), icon: GitCompare, badge: diffCount },
    { id: "files", label: t("inspector.files"), icon: FileCode2 },
    { id: "pty", label: t("inspector.pty"), icon: Terminal, badge: runningPtys },
    { id: "ports", label: t("inspector.ports"), icon: Globe, badge: portForwards.length },
  ];

  const onResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragging.current = true;
    const startX = e.clientX;
    const startW = inspectorWidth;

    const onMove = (ev: PointerEvent) => {
      if (!dragging.current) return;
      setInspectorWidth(startW + (startX - ev.clientX));
    };
    const onUp = () => {
      dragging.current = false;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const widthStyle = layoutMode === "inspector" ? { width: "54%" } : { width: `${inspectorWidth}px` };

  return (
    <section
      style={widthStyle}
      aria-label="Inspector panel"
      className="relative hidden h-full shrink-0 flex-col border-l border-[#27272A] bg-[#09090B] md:flex"
    >
      {/* Drag Resize Handle */}
      {layoutMode === "split" && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize inspector"
          onPointerDown={onResizePointerDown}
          className="absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize hover:bg-[#38BDF8]/30"
        />
      )}

      {/* Inspector Tab Header */}
      <div className="flex h-9 shrink-0 items-center gap-0.5 border-b border-[#27272A] bg-[#111114] px-2">
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const active = inspectorTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setInspectorTab(tab.id)}
              className={`flex items-center gap-1.5 rounded px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                active ? "bg-[#18181B] text-zinc-100" : "text-zinc-400 hover:bg-[#18181B]/50 hover:text-zinc-200"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              <span>{tab.label}</span>
              {tab.badge !== undefined && tab.badge > 0 && (
                <span className="font-mono-num rounded bg-[#09090B] px-1 py-px text-[10px] text-zinc-400">
                  {tab.badge}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Tab Content */}
      <div className="min-h-0 flex-1 overflow-hidden">
        {inspectorTab === "diff" && <DiffReviewer />}
        {inspectorTab === "files" && <FileBrowserEditor />}
        {inspectorTab === "pty" && <PtyPanel />}
        {inspectorTab === "ports" && <PortPreviewPanel />}
      </div>
    </section>
  );
}
