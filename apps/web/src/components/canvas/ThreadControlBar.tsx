import { useState } from "react";
import { runCommand } from "@/platform/runtime";
import { allowed, hasGit, features } from "@/platform/workspaces";
import { ExpandSidebar, ResumePanel } from "./WorkspaceStart";
import { AutomationButton } from "../Automation";
import { Action } from "@/components/ui/Controls";
import {
  ArrowUpRight,
  FolderTree,
  GitBranch,
  GitCompareArrows,
  Globe,
  MessageSquareDashed,
  SquareTerminal,
} from "lucide-react";
import type { Thread, Worktree } from "@prism-rover/protocol";
import { ThreadStatusDot } from "@/components/ui/Badges";
import { useTerminalDrawer } from "@/store/terminalDrawer";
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
  const handoffToTerminal = useWorkbenchStore((s) => s.handoffToTerminal);
  const inspectorOpen = useWorkbenchStore((s) => s.inspectorOpen);
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const toggleInspectorTab = useWorkbenchStore((s) => s.toggleInspectorTab);
  const gitDiffMap = useWorkbenchStore((s) => s.gitDiff);
  const terminalOpen = useTerminalDrawer((s) => s.open);
  const toggleTerminalDrawer = useTerminalDrawer((s) => s.toggle);
  const runningPtys = useWorkbenchStore(
    (s) =>
      s.ptySessions.filter(
        (p) =>
          p.status === "running" &&
          !p.internalMirror &&
          (!p.worktreeId || p.worktreeId === (worktree?.id ?? s.activeWorktreeId)),
      ).length,
  );
  const sideChatCount = useWorkbenchStore(
    (s) => s.threads.filter((th) => th.sideChatParentId === thread.id).length,
  );
  const [confirmHandoff, setConfirmHandoff] = useState(false);
  const [handingOff, setHandingOff] = useState(false);

  const diffFiles = worktree ? (gitDiffMap[worktree.id]?.files.length ?? 0) : 0;
  const canHandoffCli =
    features.terminal &&
    !viewOnly &&
    ["codex", "claude_code", "opencode", "gemini_cli", "gemini"].includes(
      thread.provider,
    );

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

        {worktree?.branch && !thread.title.endsWith(" · " + worktree.branch) && (
          <span className="font-mono-num hidden items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 py-0.5 text-[11px] text-[var(--text-secondary)] sm:inline-flex">
            <GitBranch className="h-3 w-3 text-[var(--text-muted)]" />
            <span className="max-w-[140px] truncate">{worktree.branch}</span>
          </span>
        )}
      </div>

      {/* Right: Workspace Terminal Drawer Toggle + One-way CLI Handoff + Right Inspector Toggles */}
      <div className="flex shrink-0 items-center gap-1">
        {features.automation && <AutomationButton compact />}

        <Action
          type="button"
          onClick={() => toggleInspectorTab("sidechat")}
          title={
            zh
              ? "打开右侧侧栏快问 (Side Chat)，不污染主线程上下文"
              : "Open right-pane Side Chat without polluting main thread context"
          }
          className="prism-focus hidden h-7 items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] md:inline-flex"
        >
          <MessageSquareDashed className="h-3.5 w-3.5" />
          <span className="drawer-label">{zh ? "侧栏快问" : "Side Chat"}</span>
          {sideChatCount > 0 && (
            <span className="font-mono-num rounded bg-[var(--bg-elevated)] px-1 text-[10px]">
              {sideChatCount}
            </span>
          )}
        </Action>

        {canHandoffCli &&
          (confirmHandoff ? (
            <div className="hidden items-center gap-1 rounded-lg border border-[var(--accent-amber)]/40 bg-[var(--accent-amber)]/10 px-2 py-0.5 text-[11px] md:inline-flex">
              <span className="text-[var(--text-primary)]">
                {zh ? "释放托管并在终端接续？" : "Hand off to terminal?"}
              </span>
              <Action
                type="button"
                disabled={handingOff}
                onClick={async () => {
                  setHandingOff(true);
                  try {
                    await handoffToTerminal(thread.id);
                    setConfirmHandoff(false);
                  } finally {
                    setHandingOff(false);
                  }
                }}
                className="rounded bg-[var(--btn-primary-bg)] px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--btn-primary-fg)]"
              >
                {zh ? "确认" : "Confirm"}
              </Action>
              <Action
                type="button"
                onClick={() => setConfirmHandoff(false)}
                className="rounded px-1 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              >
                {zh ? "取消" : "Cancel"}
              </Action>
            </div>
          ) : (
            <Action
              type="button"
              onClick={() => setConfirmHandoff(true)}
              title={
                zh
                  ? "单向逃生舱：结束结构化托管并在下方独立终端运行 CLI 接续此会话"
                  : "One-way escape hatch: resume this CLI session in an independent terminal"
              }
              className="prism-focus hidden h-7 items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] lg:inline-flex"
            >
              <ArrowUpRight className="h-3.5 w-3.5" />
              <span>{zh ? "终端接续" : "CLI Terminal"}</span>
            </Action>
          ))}

        {features.terminal && (
          <Action
            type="button"
            onClick={toggleTerminalDrawer}
            title={
              zh
                ? "展开/收起下方工作区终端抽屉 (Ctrl+`)"
                : "Toggle bottom workspace terminal drawer (Ctrl+`)"
            }
            className={`prism-focus hidden h-7 items-center gap-1.5 rounded-lg px-2 text-[11.5px] font-medium transition-colors md:inline-flex ${
              terminalOpen
                ? "bg-[var(--accent-emerald)]/15 text-[var(--accent-emerald)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <SquareTerminal className="h-3.5 w-3.5" />
            <span className="drawer-label">{t("inspector.pty")}</span>
            {runningPtys > 0 && (
              <span className="font-mono-num rounded bg-[var(--bg-elevated)] px-1 text-[10px]">
                {runningPtys}
              </span>
            )}
          </Action>
        )}

        <div className="mx-0.5 hidden h-4 w-px bg-[var(--border-subtle)] md:block" />

        {!inspectorOpen && (
          <div className="thread-tools hidden items-center gap-0.5 md:flex">
            {drawerButtons
              .filter((b) => allowed(b.id, hasGit(worktree)))
              .map((btn) => {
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
