import { Terminal } from "lucide-react";
import { WorkspaceStart } from "./WorkspaceStart";
import { ThreadControlBar } from "./ThreadControlBar";
import { EventTimeline } from "./EventTimeline";
import { BottomInteractionDock } from "./BottomInteractionDock";
import { Composer } from "./Composer";
import { TerminalView } from "@/components/pty/LazyTerminal";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

export function MainCanvas() {
  const t = useT();
  const threads = useWorkbenchStore((s) => s.threads);
  const worktrees = useWorkbenchStore((s) => s.worktrees);
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const activeWorktreeId = useWorkbenchStore((s) => s.activeWorktreeId);
  const thread = threads.find((th) => th.id === activeThreadId);
  const worktree = worktrees.find(
    (w) => w.id === (thread?.worktreeId ?? activeWorktreeId),
  );

  if (!thread) return <WorkspaceStart key={worktree?.id} tree={worktree} />;

  return (
    <main className="chat-canvas flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      <ThreadControlBar thread={thread} worktree={worktree} />

      {thread.viewMode === "raw_cli" && thread.ptySessionId ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-4 py-1.5 text-[11px] text-[var(--text-secondary)]">
            <span className="font-mono-num inline-flex min-w-0 items-center gap-1.5">
              <Terminal className="h-3 w-3 text-[var(--accent-sky)]" />
              <span className="truncate" title={thread.ptySessionId}>
                Raw CLI PTY · {thread.ptySessionId}
              </span>
            </span>
            <span className="font-mono-num text-[10.5px] text-[var(--accent-emerald)]">
              {t("pty.attachedBadge")}
            </span>
          </div>
          <div className="min-h-0 flex-1">
            <TerminalView sessionId={thread.ptySessionId} />
          </div>
        </div>
      ) : (
        <EventTimeline key={thread.id} thread={thread} />
      )}
      <div className="conversation-dock">
        <BottomInteractionDock key={thread.id} thread={thread} />
        {!(thread.viewMode === "raw_cli" && thread.ptySessionId) && (
          <Composer key={thread.id + ":composer"} thread={thread} />
        )}
      </div>
    </main>
  );
}
