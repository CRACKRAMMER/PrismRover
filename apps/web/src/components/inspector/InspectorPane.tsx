import { useRef } from "react";
import { FileCode2, GitCompare, Globe, Terminal, X } from "lucide-react";
import { DiffReviewer } from "./DiffReviewer";
import { FileBrowserEditor } from "./FileBrowserEditor";
import { PtyPanel } from "./PtyPanel";
import { PortPreviewPanel } from "./PortPreviewPanel";
import { useT, useWorkbenchStore, type InspectorTab } from "@/store/useWorkbenchStore";

export function InspectorPane() {
  const t = useT();
  const inspectorOpen = useWorkbenchStore((s) => s.inspectorOpen);
  const setInspectorOpen = useWorkbenchStore((s) => s.setInspectorOpen);
  const inspectorWidth = useWorkbenchStore((s) => s.inspectorWidth);
  const setInspectorWidth = useWorkbenchStore((s) => s.setInspectorWidth);
  const inspectorTab = useWorkbenchStore((s) => s.inspectorTab);
  const setInspectorTab = useWorkbenchStore((s) => s.setInspectorTab);
  const activeWorktreeId = useWorkbenchStore((s) => s.activeWorktreeId);
  const gitDiffMap = useWorkbenchStore((s) => s.gitDiff);
  const ptySessions = useWorkbenchStore((s) => s.ptySessions);
  const portForwards = useWorkbenchStore((s) => s.portForwards);

  const dragging = useRef(false);

  if (!inspectorOpen) return null;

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

  return (
    <section
      style={{ width: `${inspectorWidth}px` }}
      aria-label="Inspector drawer"
      className="relative hidden h-full shrink-0 flex-col border-l border-[var(--border-subtle)] bg-[var(--bg-canvas)] md:flex"
    >
      {/* Drag Resize Handle */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize inspector"
        onPointerDown={onResizePointerDown}
        className="absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize hover:bg-[var(--accent-sky)]/30"
      />

      {/* Inspector Tab Header */}
      <div className="flex h-11 shrink-0 items-center justify-between gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-2">
        <div className="flex items-center gap-0.5">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const active = inspectorTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setInspectorTab(tab.id)}
                className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                  active
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{tab.label}</span>
                {tab.badge !== undefined && tab.badge > 0 && (
                  <span className="font-mono-num rounded bg-[var(--bg-elevated)] px-1 py-px text-[10px] text-[var(--text-muted)]">
                    {tab.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={() => setInspectorOpen(false)}
          aria-label={t("modal.close")}
          className="prism-focus flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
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
