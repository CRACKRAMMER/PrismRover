import { useShortcutHint } from "@/shortcuts/bindings";
import { NeedsYouIndicator } from "./GlobalNeedsYouPopup";
import { useEffect, useRef, useState } from "react";
import { WorkspaceOverview } from "./WorkspaceOverview";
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
  LoaderCircle,
  Search,
  Sparkles,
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
  compact = false,
}: {
  compact?: boolean;
  thread: Thread;
  worktree?: Worktree;
}) {
  const t = useT();
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const handoffToTerminal = useWorkbenchStore((s) => s.handoffToTerminal);
  const inspectorOpen = useWorkbenchStore((s) => s.inspectorOpen);
  const inspectorTab = useWorkbenchStore((s) => s.inspectorTab);
  const findKey = useShortcutHint("find");
  const terminalKey = useShortcutHint("terminal");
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
  const [summarizingTitle, setSummarizingTitle] = useState(false);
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

  const summarizeTitle = async () => {
    if (summarizingTitle || viewOnly) return;
    setSummarizingTitle(true);
    const { transport, showToast } = useWorkbenchStore.getState();
    const active = () => {
      const s=useWorkbenchStore.getState();
      return s.transport===transport && s.activeThreadId===thread.id;
    };
    try {
      const res = await transport.call("thread.summarizeTitle", {
        threadId: thread.id,
        force: true,
      });
      if (active() && res?.thread?.id === thread.id) {
        const local = useWorkbenchStore.getState().threads.find(t=>t.id===thread.id);
        if (!local || (local.stateVersion??0)>(res.thread.stateVersion??0)) return;
        const nextTitle = res.thread.title || res.title;
        useWorkbenchStore.setState((s) => ({
          threads: s.threads.map((th) =>
            th.id === thread.id
              ? {
                  ...th,
                  title: nextTitle || th.title,
                  titleLocked: res.thread.titleLocked ?? th.titleLocked,
                  stateVersion: res.thread.stateVersion ?? th.stateVersion,
                  updatedAt: res.thread.updatedAt || th.updatedAt,
                }
              : th,
          ),
        }));
        if (res.updated && nextTitle) {
          showToast(
            zh ? `标题已整理：${nextTitle}` : `Title summarized: ${nextTitle}`,
            "success",
          );
        }
      }
    } catch (err) {
      if (active()) showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSummarizingTitle(false);
    }
  };

  const canSummarizeTitle =
    !viewOnly &&
    !editingTitle &&
    thread.id !== "rover_main" &&
    thread.status !== "working" &&
    thread.status !== "blocked";

  const diffFiles = worktree ? (gitDiffMap[worktree.id]?.files.length ?? 0) : 0;
  const deciding = useWorkbenchStore(s =>
    s.permissions.some(p => p.threadId === thread.id && p.status === "pending") ||
    s.questions.some(q => q.threadId === thread.id && q.status === "pending"));
  const canHandoffCli =
    !deciding && thread.status !== "working" && !thread.sideChatParentId &&
    (!thread.lifecycle || thread.lifecycle === "active") &&
    features.terminal &&
    !viewOnly &&
    ["codex", "claude_code", "opencode"].includes(
      thread.provider,
    );

  useEffect(() => setConfirmHandoff(false), [canHandoffCli, thread.id, thread.provider]);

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

  const titleControl = editingTitle ? (
    <input
      ref={titleInputRef}
      type="text"
      aria-label={zh ? "重命名会话" : "Rename thread"}
      value={titleDraft}
      maxLength={150}
      onChange={(e) => setTitleDraft(e.target.value)}
      onBlur={() => void commitRename()}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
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
    <div className="group flex min-w-0 items-center gap-0.5">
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
      {canSummarizeTitle && (
        <Action
          type="button"
          disabled={summarizingTitle}
          onClick={() => void summarizeTitle()}
          title={zh ? "整理标题" : "Summarize title"}
          aria-label={zh ? "整理标题" : "Summarize title"}
          data-testid="summarize-title-btn"
          className="prism-focus inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] opacity-60 transition-opacity hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] hover:opacity-100 group-hover:opacity-100 disabled:opacity-40"
        >
          {summarizingTitle ? (
            <LoaderCircle className="h-3 w-3 animate-spin" />
          ) : (
            <Sparkles className="h-3 w-3" />
          )}
        </Action>
      )}
    </div>
  );
  if (compact) {
    return (
      <div className="mobile-thread flex min-w-0 flex-1 items-center gap-1">
        <div className="min-w-0 flex-1 leading-tight">
          <div className="flex min-w-0 items-center gap-1">
            <ThreadStatusDot status={thread.status} />
            {titleControl}
          </div>
          {repo?.name && (
            <div className="truncate pl-3 text-[11px] text-[var(--text-muted)]">
              {repo.name}
            </div>
          )}
        </div>
        {viewOnly && (
          <span className="shrink-0 text-xs">{zh ? "只读" : "Read only"}</span>
        )}
        <WorkspaceOverview key={thread.id} />
      </div>
    );
  }

  return (
    <header className="thread-head flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 sm:px-4">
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
        {titleControl}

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
        <NeedsYouIndicator threadId={thread.id} />
        <Action
          type="button"
          onClick={() =>
            window.dispatchEvent(new Event("rover-find-in-thread"))
          }
          title={(zh ? "在当前会话中查找" : "Find in thread") + (findKey ? " ("+findKey+")" : "")}
          aria-label={zh ? "在会话中查找" : "Find in thread"}
          className="prism-focus hidden h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] sm:inline-flex"
        >
          <Search className="h-3.5 w-3.5" />
        </Action>
        {canHandoffCli &&
          (confirmHandoff ? (
            <div className="hidden items-center gap-1 rounded-lg border border-[var(--accent-amber)]/40 bg-[var(--accent-amber)]/10 px-2 py-0.5 text-[11px] md:inline-flex">
              <span className="text-[var(--text-primary)]">
                {zh ? "在独立终端打开助手？" : "Hand off to terminal?"}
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
                  ? "在右侧终端启动助手，有可恢复记录时接续会话"
                  : "Open the assistant in the terminal. Resume if a saved session is available."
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
            title={(zh ? "切换工作区终端" : "Toggle workspace terminal") + (terminalKey ? " ("+terminalKey+")" : "")}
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

        {!inspectorOpen && (
          <div className="thread-tools hidden items-center gap-0.5 md:flex">
            <div className="mx-0.5 h-3.5 w-px bg-[var(--border-subtle)]" />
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
        <WorkspaceOverview key={thread.id} />
        <ResumePanel />
      </div>
    </header>
  );
}
