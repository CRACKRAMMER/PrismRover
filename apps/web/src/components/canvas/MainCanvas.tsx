import { Plus, Terminal } from "lucide-react";
import { ThreadControlBar } from "./ThreadControlBar";
import { EventTimeline } from "./EventTimeline";
import { BottomInteractionDock } from "./BottomInteractionDock";
import { Composer } from "./Composer";
import { TerminalView } from "@/components/pty/TerminalView";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

export function MainCanvas() {
  const t = useT();
  const threads = useWorkbenchStore((s) => s.threads);
  const worktrees = useWorkbenchStore((s) => s.worktrees);
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const activeWorktreeId = useWorkbenchStore((s) => s.activeWorktreeId);
  const createThread = useWorkbenchStore((s) => s.createThread);
  const setModal = useWorkbenchStore((s) => s.setModal);

  const thread = threads.find((th) => th.id === activeThreadId);
  const worktree = worktrees.find((w) => w.id === (thread?.worktreeId ?? activeWorktreeId));

  if (!thread) {
    return (
      <main className="flex flex-1 flex-col items-center justify-center gap-3 bg-[var(--bg-canvas)] p-6 text-center">
        <p className="text-[13px] text-[var(--text-secondary)]">{t("thread.selectOrCreate")}</p>
        <div className="flex items-center gap-2">
          {worktree && (
            <button
              type="button"
              onClick={() => void createThread(worktree.id)}
              className="prism-focus inline-flex items-center gap-1.5 rounded-xl bg-[var(--btn-primary-bg)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--btn-primary-fg)] hover:opacity-90"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("sidebar.newThread")}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setModal("newWorktreeOpen", true)}
            className="prism-focus inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{t("sidebar.newWorktree")}</span>
          </button>
        </div>
      </main>
    );
  }

  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      <ThreadControlBar thread={thread} worktree={worktree} />

      {thread.viewMode === "raw_cli" && thread.ptySessionId ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-4 py-1.5 text-[11px] text-[var(--text-secondary)]">
            <span className="font-mono-num inline-flex items-center gap-1.5">
              <Terminal className="h-3 w-3 text-[var(--accent-sky)]" />
              <span>Raw CLI PTY · {thread.ptySessionId}</span>
            </span>
            <span className="font-mono-num text-[10.5px] text-[var(--accent-emerald)]">{t("pty.attachedBadge")}</span>
          </div>
          <div className="min-h-0 flex-1">
            <TerminalView sessionId={thread.ptySessionId} />
          </div>
        </div>
      ) : (
        <>
          <EventTimeline thread={thread} />
          <div className="shrink-0 bg-[var(--bg-canvas)]">
            <BottomInteractionDock thread={thread} />
            <Composer thread={thread} />
          </div>
        </>
      )}
    </main>
  );
}
