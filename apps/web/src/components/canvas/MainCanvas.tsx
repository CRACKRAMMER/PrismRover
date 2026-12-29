import { WorkspaceStart } from "./WorkspaceStart";
import { ThreadControlBar } from "./ThreadControlBar";
import { EventTimeline } from "./EventTimeline";
import { BottomInteractionDock } from "./BottomInteractionDock";
import { BtwQuickAskCard } from "./BtwQuickAskCard";
import { Composer } from "./Composer";
import { PaneErrorBoundary } from "@/components/ui/PaneErrorBoundary";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

export function MainCanvas({ compact = false }: { compact?: boolean }) {
  const threads = useWorkbenchStore((s) => s.threads);
  const worktrees = useWorkbenchStore((s) => s.worktrees);
  const host = useWorkbenchStore((s) => s.activeNodeId);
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
      </div>
    );
  }

  return (
    <section aria-label={thread.title} key={JSON.stringify([host, thread.worktreeId, thread.id])} className="chat-canvas flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {!compact && <ThreadControlBar key={thread.id} thread={thread} worktree={worktree} />}
      <PaneErrorBoundary name="Chat Timeline" resetKey={thread.id}>
        <EventTimeline key={thread.id} thread={thread} />
      </PaneErrorBoundary>
      <div className="conversation-dock">
        <BottomInteractionDock key={thread.id} thread={thread} />
        <BtwQuickAskCard key={thread.id + ":btw"} thread={thread} />
        <Composer key={thread.id + ":composer"} thread={thread} />
      </div>
    </section>
  );
}
