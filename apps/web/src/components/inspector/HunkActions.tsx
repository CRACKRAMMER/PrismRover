import type { ReviewedHunk } from "@prism-rover/protocol";
import { Minus, Plus, RotateCcw } from "lucide-react";
import { useState } from "react";
import { Action } from "@/components/ui/Controls";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";

type Edit = "git.stageHunk" | "git.unstageHunk" | "git.discardHunk";

export function HunkActions({
  review,
  staged,
  zh,
}: {
  review: ReviewedHunk;
  staged: boolean;
  zh: boolean;
}) {
  const [confirm, ask] = useState(false);
  const [busy, wait] = useState(false);
  async function apply(method: Edit) {
    const { transport, access, gitDiff } = store.getState();
    const { worktreeId, path, reviewRevision } = review;
    if (
      access !== "control" ||
      busy ||
      !gitDiff[worktreeId]?.files.some(
        (f) => f.path === path && f.reviewRevision === reviewRevision,
      )
    )
      return;
    wait(true);
    try {
      await transport.call(method, review);
      if (
        transport === store.getState().transport &&
        method === "git.discardHunk"
      )
        store
          .getState()
          .showToast(
            zh ? "已丢弃选中代码块" : "Discarded selected hunk",
            "info",
          );
    } catch (error) {
      if (store.getState().transport === transport)
        store
          .getState()
          .showToast(
            error instanceof Error ? error.message : String(error),
            "error",
          );
    } finally {
      if (store.getState().transport === transport)
        await store
          .getState()
          .refreshWorktreeGit(worktreeId, { forceDiff: true });
      ask(false);
      wait(false);
    }
  }
  const button =
    "inline-flex min-h-7 items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]";
  return (
    <div
      className="flex flex-wrap items-center gap-1.5"
      data-testid="hunk-actions"
    >
      {staged ? (
        <Action
          type="button"
          disabled={busy}
          onClick={() => void apply("git.unstageHunk")}
          className={button}
        >
          <Minus size={12} />
          {zh ? "取消暂存块" : "Unstage hunk"}
        </Action>
      ) : confirm ? (
        <>
          <span className="text-[var(--text-secondary)]">
            {zh
              ? "丢弃这一块？无法撤销。"
              : "Discard this hunk? This cannot be undone."}
          </span>
          <Action
            type="button"
            disabled={busy}
            className={button}
            onClick={() => ask(false)}
          >
            {zh ? "取消" : "Cancel"}
          </Action>
          <Action
            type="button"
            disabled={busy}
            className={button}
            onClick={() => void apply("git.discardHunk")}
          >
            <span className="text-[var(--accent-rose)]">
              {zh ? "确认丢弃" : "Confirm discard"}
            </span>
          </Action>
        </>
      ) : (
        <>
          <Action
            type="button"
            disabled={busy}
            className={button}
            onClick={() => void apply("git.stageHunk")}
          >
            <Plus size={12} />
            {zh ? "暂存此块" : "Stage hunk"}
          </Action>
          <Action
            type="button"
            disabled={busy}
            className={button}
            onClick={() => ask(true)}
          >
            <RotateCcw size={12} />
            {zh ? "丢弃" : "Discard"}
          </Action>
        </>
      )}
    </div>
  );
}
