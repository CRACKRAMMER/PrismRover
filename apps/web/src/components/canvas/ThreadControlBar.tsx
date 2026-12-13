import {
  FileCode2,
  GitBranch,
  GitCompare,
  Globe,
  MessageSquare,
  PanelLeftOpen,
  Terminal,
} from "lucide-react";
import type { Thread, Worktree } from "@prism-rover/protocol";
import { ThreadStatusDot } from "@/components/ui/Badges";
import { useT, useWorkbenchStore, type InspectorTab } from "@/store/useWorkbenchStore";

export function ThreadControlBar({ thread, worktree }: { thread: Thread; worktree?: Worktree }) {
  const t = useT();
  const sidebarCollapsed = useWorkbenchStore((s) => s.sidebarCollapsed);
  const setSidebarCollapsed = useWorkbenchStore((s) => s.setSidebarCollapsed);
  const setThreadViewMode = useWorkbenchStore((s) => s.setThreadViewMode);
  const inspectorOpen = useWorkbenchStore((s) => s.inspectorOpen);
  const inspectorTab = useWorkbenchStore((s) => s.inspectorTab);
  const toggleInspectorTab = useWorkbenchStore((s) => s.toggleInspectorTab);
  const gitDiffMap = useWorkbenchStore((s) => s.gitDiff);

  const diffFiles = worktree ? (gitDiffMap[worktree.id]?.files.length ?? 0) : 0;

  const drawerButtons: Array<{ id: InspectorTab; icon: typeof GitCompare; label: string; badge?: number }> = [
    { id: "diff", icon: GitCompare, label: t("inspector.diff"), badge: diffFiles },
    { id: "files", icon: FileCode2, label: t("inspector.files") },
    { id: "pty", icon: Terminal, label: t("inspector.pty") },
    { id: "ports", icon: Globe, label: t("inspector.ports") },
  ];

  return (
    <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 sm:px-5">
      {/* Left: Collapsed Sidebar Expand + Minimal Thread Title + Branch Pill */}
      <div className="flex min-w-0 items-center gap-2">
        {sidebarCollapsed && (
          <button
            type="button"
            onClick={() => setSidebarCollapsed(false)}
            title={t("top.toggleSidebar")}
            aria-label={t("top.toggleSidebar")}
            className="prism-focus hidden h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] md:flex"
          >
            <PanelLeftOpen className="h-4 w-4" />
          </button>
        )}

        <ThreadStatusDot status={thread.status} />
        <h2 className="truncate text-[13.5px] font-semibold tracking-tight text-[var(--text-primary)]">
          {thread.title}
        </h2>

        {worktree && (
          <span className="font-mono-num hidden items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 py-0.5 text-[11px] text-[var(--text-secondary)] sm:inline-flex">
            <GitBranch className="h-3 w-3 text-[var(--text-muted)]" />
            <span className="max-w-[140px] truncate">{worktree.branch}</span>
          </span>
        )}
      </div>

      {/* Right: Compact Chat/Raw Switch + Collapsible Inspector Drawer Toggles */}
      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          onClick={() => void setThreadViewMode(thread.id, thread.viewMode === "raw_cli" ? "chat" : "raw_cli")}
          title={thread.viewMode === "raw_cli" ? t("thread.view.chat") : t("thread.view.raw")}
          className={`prism-focus inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11.5px] font-medium transition-colors ${
            thread.viewMode === "raw_cli"
              ? "bg-[var(--accent-sky)]/15 text-[var(--accent-sky)]"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          {thread.viewMode === "raw_cli" ? <MessageSquare className="h-3.5 w-3.5" /> : <Terminal className="h-3.5 w-3.5" />}
          <span className="hidden sm:inline">
            {thread.viewMode === "raw_cli" ? t("thread.view.chat") : t("thread.view.raw")}
          </span>
        </button>

        <div className="mx-0.5 hidden h-4 w-px bg-[var(--border-subtle)] md:block" />

        <div className="hidden items-center gap-0.5 md:flex">
          {drawerButtons.map((btn) => {
            const Icon = btn.icon;
            const active = inspectorOpen && inspectorTab === btn.id;
            return (
              <button
                key={btn.id}
                type="button"
                title={btn.label}
                onClick={() => toggleInspectorTab(btn.id)}
                className={`prism-focus inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[11.5px] font-medium transition-colors ${
                  active
                    ? "bg-[var(--bg-hover)] text-[var(--text-primary)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {btn.id === "diff" && (
                  <span className="font-mono-num">
                    {worktree && (worktree.additions > 0 || worktree.deletions > 0) ? (
                      <>
                        <span className="text-[var(--accent-emerald)]">+{worktree.additions}</span>{" "}
                        <span className="text-[var(--accent-rose)]">-{worktree.deletions}</span>
                      </>
                    ) : btn.badge ? (
                      btn.badge
                    ) : (
                      btn.label
                    )}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>
    </header>
  );
}
