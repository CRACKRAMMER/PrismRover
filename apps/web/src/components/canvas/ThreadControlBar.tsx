import { useEffect, useRef, useState } from "react";
import { runCommand } from "@/platform/runtime";
import { allowed, hasGit, features } from "@/platform/workspaces";
import { ExpandSidebar, ResumePanel } from "./WorkspaceStart";
import { Action } from "@/components/ui/Controls";
import {
  ArrowUpLeft,
  ArrowUpRight,
  FolderTree,
  GitBranch,
  GitCompareArrows,
  Globe,
  Search,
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
  const handoffToTerminal = useWorkbenchStore((s) => s.handoffToTerminal);
  const inspectorOpen = useWorkbenchStore((s) => s.inspectorOpen);
  const inspectorTab = useWorkbenchStore((s) => s.inspectorTab);
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const toggleInspectorTab = useWorkbenchStore((s) => s.toggleInspectorTab);
  const gitDiffMap = useWorkbenchStore((s) => s.gitDiff);
  const terminalOpen = inspectorOpen && inspectorTab === "pty";
  const runningPtys = useWorkbenchStore(
    (s) =>
      s.ptySessions.filter(
        (p) =>
          p.status === "running" &&
          !p.internalMirror &&
          (!p.worktreeId || p.worktreeId === (worktree?.id ?? s.activeWorktreeId)),
      ).length,
  );
  const [confirmHandoff, setConfirmHandoff] = useState(false);
  const [handingOff, setHandingOff] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(thread.title);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const renameThread = useWorkbenchStore((s) => s.renameThread);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const repo = useWorkbenchStore((s) =>
    s.repos.find((r) => r.id === (worktree?.repoId ?? thread.repoId)),
  );
  const parentThread = useWorkbenchStore((s) =>
    thread.parentThreadId
      ? s.threads.find((th) => th.id === thread.parentThreadId)
      : undefined,
  );

  useEffect(() => {
    setEditingTitle(false);
    setTitleDraft(thread.title);
  }, [thread.id, thread.title]);

  const startRename = () => {
    if (viewOnly) return;
    setTitleDraft(thread.title);
    setEditingTitle(true);
    requestAnimationFrame(() => {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    });
  };

  const commitRename = async () => {
    const trimmed = titleDraft.trim();
    setEditingTitle(false);
    if (!trimmed || trimmed === thread.title) {
      setTitleDraft(thread.title);
      return;
    }
    const ok = await renameThread(thread.id, trimmed);
    if (!ok) setTitleDraft(thread.title);
  };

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
    <header className="thread-head flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 sm:px-4">
      {/* Left: Collapsed Sidebar Expand + T3 Code Breadcrumb (Project / Title / Branch / Origin) */}
      <div className="flex min-w-0 items-center gap-1.5">
        <ExpandSidebar />
        <ThreadStatusDot status={thread.status} />
        {repo?.name && (
          <>
            <span
              title={repo.name}
              className="hidden max-w-[120px] truncate text-[12px] text-[var(--text-muted)] md:inline"
            >
              {repo.name}
            </span>
            <span
              aria-hidden="true"
              className="hidden text-[12px] text-[var(--text-muted)]/60 md:inline"
            >
              /
            </span>
          </>
        )}
        {editingTitle ? (
          <input
            ref={titleInputRef}
            type="text"
            aria-label={zh ? "重命名会话" : "Rename thread"}
            value={titleDraft}
            maxLength={150}
            onChange={(e) => setTitleDraft(e.target.value)}
            onBlur={() => void commitRename()}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void commitRename();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setTitleDraft(thread.title);
                setEditingTitle(false);
              }
            }}
            className="h-7 min-w-[120px] max-w-[260px] rounded-md border border-[var(--accent-sky)] bg-[var(--bg-surface)] px-2 text-[13px] font-semibold text-[var(--text-primary)] outline-none"
          />
        ) : (
          <h2
            title={
              viewOnly
                ? thread.title
                : `${thread.title} (${zh ? "双击重命名" : "Double-click to rename"})`
            }
            onDoubleClick={startRename}
            className={`truncate text-[13px] font-semibold tracking-tight text-[var(--text-primary)] ${
              viewOnly ? "" : "cursor-text rounded px-1 py-0.5 hover:bg-[var(--bg-hover)]/70"
            }`}
          >
            {thread.title}
          </h2>
        )}

        {worktree?.branch && !thread.title.endsWith(" · " + worktree.branch) && (
          <span className="font-mono-num hidden items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] sm:inline-flex">
            <GitBranch className="h-3 w-3 text-[var(--text-muted)]" />
            <span className="max-w-[130px] truncate">{worktree.branch}</span>
          </span>
        )}

        {parentThread && (
          <Action
            type="button"
            onClick={() => void selectThread(parentThread.id)}
            title={
              zh
                ? `跳转到来源会话：${parentThread.title}`
                : `Jump to parent thread: ${parentThread.title}`
            }
            className="prism-focus hidden h-6 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] xl:inline-flex"
          >
            <ArrowUpLeft className="h-3 w-3" />
            <span className="max-w-[100px] truncate">
              {zh ? "来源" : "Origin"}
            </span>
          </Action>
        )}
      </div>

      {/* Right: In-thread Find + One-way CLI Handoff + Right-Pane Terminal & Inspector Toggles */}
      <div className="flex shrink-0 items-center gap-1">
        <Action
          type="button"
          onClick={() =>
            window.dispatchEvent(new Event("rover-find-in-thread"))
          }
          title={zh ? "在当前会话中查找 (⌘F)" : "Find in thread (⌘F)"}
          aria-label={zh ? "在会话中查找" : "Find in thread"}
          className="prism-focus hidden h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] sm:inline-flex"
        >
          <Search className="h-3.5 w-3.5" />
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
                  ? "单向逃生舱：结束结构化托管并在右侧终端运行 CLI 接续此会话"
                  : "One-way escape hatch: resume this CLI session in an independent right-pane terminal"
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
            onClick={() => toggleInspectorTab("pty")}
            title={
              zh
                ? "在右侧分栏展开/收起工作区终端 (Ctrl+` / Cmd+J)"
                : "Toggle right-pane workspace terminal (Ctrl+` / Cmd+J)"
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
