import { Plus, Terminal } from "lucide-react";
import { ThreadControlBar } from "./ThreadControlBar";
import { EventTimeline } from "./EventTimeline";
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
      <main className="flex flex-1 flex-col items-center justify-center gap-3 bg-[#09090B] p-6 text-center">
        <p className="text-[13px] text-zinc-400">{t("thread.selectOrCreate")}</p>
        <div className="flex items-center gap-2">
          {worktree && (
            <button
              type="button"
              onClick={() => void createThread(worktree.id)}
              className="prism-focus inline-flex items-center gap-1.5 rounded bg-zinc-100 px-3 py-1.5 text-[12px] font-semibold text-[#09090B] hover:bg-white"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("sidebar.newThread")}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setModal("newWorktreeOpen", true)}
            className="prism-focus inline-flex items-center gap-1.5 rounded border border-[#27272A] bg-[#18181B] px-3 py-1.5 text-[12px] font-medium text-zinc-200 hover:border-[#3F3F46]"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{t("sidebar.newWorktree")}</span>
          </button>
        </div>
      </main>
    );
  }

  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[#09090B]">
      <ThreadControlBar thread={thread} worktree={worktree} />

      {thread.viewMode === "raw_cli" && thread.ptySessionId ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-center justify-between border-b border-[#27272A] bg-[#111114]/70 px-3 py-1 text-[11px] text-zinc-400">
            <span className="font-mono-num inline-flex items-center gap-1.5">
              <Terminal className="h-3 w-3 text-[#38BDF8]" />
              <span>Raw CLI PTY · {thread.ptySessionId}</span>
            </span>
            <span className="font-mono-num text-[10.5px] text-[#10B981]">{t("pty.attachedBadge")}</span>
          </div>
          <div className="min-h-0 flex-1">
            <TerminalView sessionId={thread.ptySessionId} />
          </div>
        </div>
      ) : (
        <>
          <EventTimeline thread={thread} />
          <Composer thread={thread} />
        </>
      )}
    </main>
  );
}
