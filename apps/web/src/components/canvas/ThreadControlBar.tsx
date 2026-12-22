import {runCommand} from "@/platform/runtime";
import { allowed,hasGit,features } from "@/platform/workspaces";
import { ExpandSidebar, ResumePanel } from "./WorkspaceStart";
import { AutomationButton } from "../Automation";
import { Action } from "@/components/ui/Controls";
import {
  FolderTree,
  GitBranch,
  GitCompareArrows,
  Globe,
  MessageSquare,
  SquareTerminal,
} from "lucide-react";
import type { Thread, Worktree } from "@prism-rover/protocol";
import { ThreadStatusDot } from "@/components/ui/Badges";
import {
  useT,
  useWorkbenchStore,
  type InspectorTab,
} from "@/store/useWorkbenchStore";

export function ThreadControlBar({
  thread,
  worktree,
}: {
  thread: Thread;
  worktree?: Worktree;
}) {
  const t = useT();
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const setThreadViewMode = useWorkbenchStore((s) => s.setThreadViewMode);
  const inspectorOpen = useWorkbenchStore((s) => s.inspectorOpen);
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const toggleInspectorTab = useWorkbenchStore((s) => s.toggleInspectorTab);
  const gitDiffMap = useWorkbenchStore((s) => s.gitDiff);

  const diffFiles = worktree ? (gitDiffMap[worktree.id]?.files.length ?? 0) : 0;

  const drawerButtons: Array<{
    id: InspectorTab | "browser";
    icon: typeof GitCompareArrows;
    label: string;
    badge?: number;
  }> = [
    {
      id: "diff",
      icon: GitCompareArrows,
      label: t("inspector.diff"),
      badge: diffFiles,
    },
    { id: "files", icon: FolderTree, label: t("inspector.files") },
    { id: "pty", icon: SquareTerminal, label: t("inspector.pty") },
    {
      id: "browser",
      icon: Globe,
      label: zh ? "浏览器" : "Browser",
    },
  ];

  return (
    <header className="thread-head flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 sm:px-5">
      {/* Left: Collapsed Sidebar Expand + Minimal Thread Title + Branch Pill */}
      <div className="flex min-w-0 items-center gap-2">
        <ExpandSidebar />
        <ThreadStatusDot status={thread.status} />
        <h2
          title={thread.title}
          className="truncate text-[13.5px] font-semibold tracking-tight text-[var(--text-primary)]"
        >
          {thread.title}
        </h2>

        {worktree?.branch && !thread.title.endsWith(" · "+worktree.branch) && (
          <span className="font-mono-num hidden items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 py-0.5 text-[11px] text-[var(--text-secondary)] sm:inline-flex">
            <GitBranch className="h-3 w-3 text-[var(--text-muted)]" />
            <span className="max-w-[140px] truncate">{worktree.branch}</span>
          </span>
        )}
      </div>

      {/* Right: Compact Chat/Raw Switch + Collapsible Inspector Drawer Toggles */}
      <div className="flex shrink-0 items-center gap-1">
        {features.automation && <AutomationButton compact />}
        {features.terminal && <Action
          type="button"
          disabled={viewOnly}
          onClick={() =>
            void setThreadViewMode(
              thread.id,
              thread.viewMode === "raw_cli" ? "chat" : "raw_cli",
            )
          }
          title={
            thread.viewMode === "raw_cli"
              ? t("thread.view.chat")
              : t("thread.view.raw")
          }
          className={`prism-focus inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11.5px] font-medium transition-colors ${
            thread.viewMode === "raw_cli"
              ? "bg-[var(--accent-sky)]/15 text-[var(--accent-sky)]"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          {thread.viewMode === "raw_cli" ? (
            <MessageSquare className="h-3.5 w-3.5" />
          ) : (
            <SquareTerminal className="h-3.5 w-3.5" />
          )}
          <span className="hidden sm:inline">
            {thread.viewMode === "raw_cli"
              ? t("thread.view.chat")
              : t("thread.view.raw")}
          </span>
        </Action>}

        <div className="mx-0.5 hidden h-4 w-px bg-[var(--border-subtle)] md:block" />

        {!inspectorOpen && (
          <div className="thread-tools hidden items-center gap-0.5 md:flex">
            {drawerButtons.filter(b=>allowed(b.id,hasGit(worktree))).map((btn) => {
              const Icon = btn.icon;

              return (
                <Action
                  key={btn.id}
                  type="button"
                  title={btn.label}
                  aria-label={btn.label}
                  onClick={() =>
                    btn.id === "browser"
                      ? void runCommand("core.browser.open")
                      : toggleInspectorTab(btn.id)
                  }
                  className="prism-focus inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                >
                  <Icon className="h-3.5 w-3.5" />
                  {btn.id !== "diff" && (
                    <span className="drawer-label">{btn.label}</span>
                  )}
                  {btn.id === "diff" && (
                    <span className="font-mono-num">
                      {worktree &&
                      (worktree.additions > 0 || worktree.deletions > 0) ? (
                        <>
                          <span className="text-[var(--accent-emerald)]">
                            +{worktree.additions}
                          </span>{" "}
                          <span className="text-[var(--accent-rose)]">
                            -{worktree.deletions}
                          </span>
                        </>
                      ) : btn.badge ? (
                        btn.badge
                      ) : (
                        btn.label
                      )}
                    </span>
                  )}
                </Action>
              );
            })}
          </div>
        )}
        <ResumePanel />
      </div>
    </header>
  );
}
