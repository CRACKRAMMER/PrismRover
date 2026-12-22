import { WorkspaceStart } from "./WorkspaceStart";
import { ThreadControlBar } from "./ThreadControlBar";
import { EventTimeline } from "./EventTimeline";
import { BottomInteractionDock } from "./BottomInteractionDock";
import { Composer } from "./Composer";
import { ThreadTerminalDrawer } from "@/components/pty/ThreadTerminalDrawer";
import { platform } from "@/platform";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

export function MainCanvas() {
  const threads = useWorkbenchStore((s) => s.threads);
  const worktrees = useWorkbenchStore((s) => s.worktrees);
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const activeWorktreeId = useWorkbenchStore((s) => s.activeWorktreeId);
  const thread = threads.find((th) => th.id === activeThreadId);
  const worktree = worktrees.find(
    (w) => w.id === (thread?.worktreeId ?? activeWorktreeId),
  );

  if (!thread) {
    return (
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <WorkspaceStart key={worktree?.id} tree={worktree} />
        </div>
        {!platform.isMobileOS && (
          <div className="hidden md:block">
            <ThreadTerminalDrawer worktreeId={worktree?.id} />
          </div>
        )}
      </div>
    );
  }

  return (
    <main className="chat-canvas flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      <ThreadControlBar thread={thread} worktree={worktree} />
      <EventTimeline key={thread.id} thread={thread} />
      <div className="conversation-dock">
        <BottomInteractionDock key={thread.id} thread={thread} />
        <Composer key={thread.id + ":composer"} thread={thread} />
      </div>
      {!platform.isMobileOS && (
        <div className="hidden md:block">
          <ThreadTerminalDrawer worktreeId={worktree?.id} />
        </div>
      )}
    </main>
  );
}
