import { createPortal } from "react-dom";
import { useAnchoredMenu } from "../ui/useAnchoredMenu";
import { NeedsYouIndicator } from "./GlobalNeedsYouPopup";
import { useEffect, useRef, useState } from "react";
import { WorkspaceOverview } from "./WorkspaceOverview";
import { ExpandSidebar, ResumePanel } from "./WorkspaceStart";
import { Action } from "@/components/ui/Controls";
import {
  ArrowUpLeft,
  ChevronRight,
  Ellipsis,
  Pencil,
  Sparkles,
} from "lucide-react";
import type { Thread, Worktree } from "@prism-rover/protocol";
import { ThreadStatusDot } from "@/components/ui/Badges";
import {
  useWorkbenchStore,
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
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const [menu, setMenu] = useState<{anchor:HTMLElement;page:string} | null>(null);
  const popup = useAnchoredMenu(menu, () => setMenu(null));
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
    <div className="group thread-identity flex min-w-0 items-center gap-1">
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
      {!viewOnly && <>
        <Action type="button" data-testid="thread-actions" aria-haspopup="menu"
          aria-label={zh ? "会话操作" : "Conversation actions"} aria-expanded={!!menu}
          onClick={e => setMenu(menu ? null : {anchor:e.currentTarget, page:"thread"})}
          className="prism-focus thread-options">
          <Ellipsis size={17} />
        </Action>
        {menu && createPortal(
          <div ref={popup} className="workspace-overview" role="menu" aria-label={zh?"会话操作":"Conversation actions"}>
            <button type="button" role="menuitem" className="model-row"
              onClick={() => {setMenu(null); startRename()}}><Pencil size={16}/>{zh?"重命名":"Rename"}</button>
            {canSummarizeTitle && <button type="button" role="menuitem" className="model-row"
              data-testid="summarize-title-btn" disabled={summarizingTitle}
              onClick={() => {setMenu(null); void summarizeTitle()}}><Sparkles size={16}/>{zh?"整理标题":"Summarize title"}</button>}
          </div>,menu.anchor.closest(".rover-root") ?? document.body)}
      </>}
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
      <div className="flex min-w-0 items-center gap-1.5">
        <ExpandSidebar />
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
              <ChevronRight size={14} />
            </span>
          </>
        )}
        {titleControl}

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

      <div className="flex shrink-0 items-center gap-1">
        <NeedsYouIndicator threadId={thread.id} />
        <WorkspaceOverview key={thread.id} />
        <ResumePanel />
      </div>
    </header>
  );
}
