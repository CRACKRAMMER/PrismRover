import { Modal } from "../ui/Modal";
import { Action, TextField } from "@/components/ui/Controls";
import { useMemo, useState } from "react";
import {
  Check,
  Columns2,
  GitCommit,
  MessageSquarePlus,
  Minus,
  History,
  Plus,
  Rows3,
  Send,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import type { GitDiffLine, GitFileDiff } from "@prism-rover/protocol";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

function RestoreFiles({ threadId, checkpointId, turn }: {
  threadId: string; checkpointId: string; turn: number;
}) {
  const zh = useWorkbenchStore(s => s.locale === "zh");
  const [preview, setPreview] = useState<{revision: string; changed: number; staged: number}>();
  const [busy, setBusy] = useState(false);
  const label = zh ? "恢复此轮文件…" : "Restore files from this turn…";
  const inspect = async () => {
    setBusy(true);
    const { transport, showToast } = useWorkbenchStore.getState();
    try {
      setPreview(await transport.call("checkpoint.preview", { checkpointId }));
    } catch (error) {
      showToast(String(error), "error");
    } finally { setBusy(false); }
  };
  return <>
    <Action type="button" title={label} aria-label={label} disabled={busy} onClick={inspect} className="shrink-0 p-1">
      <History size={16} />
    </Action>
    {preview && <Modal open title={zh ? `恢复到第 ${turn} 轮结束时？` : `Restore files after turn ${turn}?`}
      onClose={() => setPreview(undefined)}>
      <p className="text-sm leading-relaxed">{zh
        ? `将备份当前工作区，再恢复 ${preview.changed} 个文件。此轮之后新增的文件可能被移除。保留暂存区（${preview.staged} 个文件）和原会话，从此轮新建会话。`
        : `Back up this worktree and restore ${preview.changed} files. This may remove later files. Keep the index (${preview.staged} staged) and original chat, and start a new chat from this turn.`}</p>
      <div className="mt-4 flex justify-end gap-3">
        <Action type="button" onClick={() => setPreview(undefined)}>{zh ? "取消" : "Cancel"}</Action>
        <Action type="button" className="rounded-lg bg-[var(--accent-amber)] px-3 py-2 text-white"
          onClick={() => {
            setPreview(undefined);
            const state = useWorkbenchStore.getState();
            if (state.activeThreadId === threadId && state.checkpointDiffView?.checkpointId === checkpointId && state.access !== "view")
              void state.rollbackCheckpoint(threadId, checkpointId, preview.revision);
          }}>{zh ? "备份并恢复" : "Back up and restore"}</Action>
      </div>
    </Modal>}
  </>;
}

interface CommentTarget {
  filePath: string;
  side: "old" | "new";
  line: number;
  snippet: string;
  key: string;
}

interface SplitRow {
  left?: GitDiffLine;
  right?: GitDiffLine;
}

function toSplitRows(lines: GitDiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (l.type === "context") {
      rows.push({ left: l, right: l });
      i++;
    } else if (l.type === "del") {
      const dels: GitDiffLine[] = [];
      const adds: GitDiffLine[] = [];
      while (i < lines.length && lines[i].type === "del") dels.push(lines[i++]);
      while (i < lines.length && lines[i].type === "add") adds.push(lines[i++]);
      const max = Math.max(dels.length, adds.length);
      for (let k = 0; k < max; k++) rows.push({ left: dels[k], right: adds[k] });
    } else if (l.type === "add") {
      rows.push({ right: l });
      i++;
    } else {
      i++;
    }
  }
  return rows;
}

function InlineCommentBox({
  target,
  onCancel,
  onQueue,
  onSubmit,
}: {
  target: CommentTarget;
  onCancel: () => void;
  onQueue: (comment: string) => void;
  onSubmit: (comment: string) => Promise<void>;
}) {
  const t = useT();
  const [comment, setComment] = useState("");
  const [sending, setSending] = useState(false);

  const send = async () => {
    if (!comment.trim()) return;
    setSending(true);
    try {
      await onSubmit(comment.trim());
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="fixed inset-x-0 bottom-0 z-40 rounded-t-xl border-t border-[var(--accent-sky)]/50 bg-[var(--bg-surface)] p-3 shadow-2xl md:static md:my-1 md:rounded-lg md:border md:border-[var(--accent-sky)]/45 md:bg-[var(--bg-surface)] md:p-2.5 md:shadow-md">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-[var(--accent-sky)]">
          <MessageSquarePlus className="h-3.5 w-3.5 shrink-0" />
          <span>{t("inspector.commentTitle")}</span>
          <span className="font-mono-num truncate text-[var(--text-secondary)]">
            {target.filePath}:{target.line}
          </span>
        </div>
        <Action type="button" onClick={onCancel} className="text-[var(--text-muted)] hover:text-[var(--text-primary)]">
          <X className="h-3.5 w-3.5" />
        </Action>
      </div>
      <pre className="font-mono-num mb-2 overflow-x-auto rounded border border-[var(--border-subtle)] bg-[var(--bg-code)] px-2 py-1 text-[11px] text-[var(--text-primary)]">
        {target.snippet}
      </pre>
      <TextField
        rows={2}
        autoFocus
        value={comment}
        onChange={(e) => setComment(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            void send();
          }
          if (e.key === "Escape") onCancel();
        }}
        placeholder={t("inspector.commentPlaceholder")}
        className="prism-focus w-full resize-none rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
      />
      <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5">
        <Action
          type="button"
          onClick={onCancel}
          className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
        >
          {t("modal.cancel")}
        </Action>
        <Action
          type="button"
          disabled={!comment.trim() || sending}
          onClick={() => {
            if (!comment.trim()) return;
            onQueue(comment.trim());
          }}
          className="prism-focus inline-flex items-center gap-1 rounded-md border border-[var(--accent-sky)]/40 bg-[var(--accent-sky)]/10 px-2.5 py-1 text-[11px] font-medium text-[var(--accent-sky)] hover:bg-[var(--accent-sky)]/18 disabled:opacity-40"
        >
          <Plus className="h-3 w-3" />
          <span>{t("inspector.queueComment")}</span>
        </Action>
        <Action
          type="button"
          disabled={!comment.trim() || sending}
          onClick={() => void send()}
          className="prism-focus inline-flex items-center gap-1 rounded-md bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11px] font-semibold text-[var(--btn-primary-fg)] hover:opacity-90 disabled:opacity-40"
        >
          <Send className="h-3 w-3" />
          <span>{t("inspector.sendToAgent")}</span>
        </Action>
      </div>
    </div>
  );
}

export function DiffReviewer({folderId}:{folderId?:string}={}) {
  const t = useT();
  const activeWorktreeId = useWorkbenchStore((s) => folderId??s.activeWorktreeId);
  const activeThreadId = useWorkbenchStore((s) => folderId?null:s.activeThreadId);
  const gitDiffMap = useWorkbenchStore((s) => s.gitDiff);
  const gitStatusMap = useWorkbenchStore((s) => s.gitStatus);
  const checkpointDiffView = useWorkbenchStore((s) => s.checkpointDiffView);
  const clearCheckpointDiff = useWorkbenchStore((s) => s.clearCheckpointDiff);
  const diffViewMode = useWorkbenchStore((s) => s.diffViewMode);
  const setDiffViewMode = useWorkbenchStore((s) => s.setDiffViewMode);
  const selectedDiffFile = useWorkbenchStore((s) => s.selectedDiffFile);
  const setSelectedDiffFile = useWorkbenchStore((s) => s.setSelectedDiffFile);
  const sendInlineComment = useWorkbenchStore((s) => s.sendInlineComment);
  const queuedComments = useWorkbenchStore((s) => s.queuedComments);
  const queueInlineComment = useWorkbenchStore((s) => s.queueInlineComment);
  const clearQueuedComments = useWorkbenchStore((s) => s.clearQueuedComments);
  const flushQueuedComments = useWorkbenchStore((s) => s.flushQueuedComments);
  const diffScope = useWorkbenchStore((s) => s.diffScope);
  const setDiffScope = useWorkbenchStore((s) => s.setDiffScope);
  const stageFiles = useWorkbenchStore((s) => s.stageFiles);
  const draftCommitMessage = useWorkbenchStore((s) => s.draftCommitMessage);
  const commitChanges = useWorkbenchStore((s) => s.commitChanges);

  const [commentTarget, setCommentTarget] = useState<CommentTarget | null>(null);
  const [commitMsg, setCommitMsg] = useState("");
  const [drafting, setDrafting] = useState(false);
  const retryPush = useWorkbenchStore(s=>s.retryPush);
  const pending = useWorkbenchStore(s=>s.pendingPush[JSON.stringify([s.activeNodeId,activeWorktreeId])]);
  const zh = useWorkbenchStore(s=>s.locale==="zh");
  const readOnly = useWorkbenchStore(s=>s.access==="view");
  const [review,setReview] = useState<{snapshot:typeof gitStatusMap[string];push:boolean;message:string}>();
  const [committing, setCommitting] = useState(false);

  const liveDiff = activeWorktreeId ? gitDiffMap[activeWorktreeId] : undefined;
  const status = activeWorktreeId ? gitStatusMap[activeWorktreeId] : undefined;
  const diff = checkpointDiffView ? checkpointDiffView.diff : liveDiff;

  const stagedSet = useMemo(() => {
    const s = new Set<string>();
    for (const f of status?.files ?? []) if (f.staged) s.add(f.path);
    return s;
  }, [status]);

  const activeFile: GitFileDiff | undefined =
    diff?.files.find((f) => f.path === selectedDiffFile) ?? diff?.files[0];

  const handleDraft = async () => {
    if (!activeWorktreeId) return;
    setDrafting(true);
    try {
      const res = await draftCommitMessage(activeWorktreeId);
      setCommitMsg(res.body ? `${res.subject}\n\n${res.body}` : res.subject);
    } finally {
      setDrafting(false);
    }
  };

  const handleCommit = async (pushAfter: boolean) => {
    if (!activeWorktreeId || !commitMsg.trim()) return;
    if (!status?.indexTree || !stagedSet.size || readOnly) return;
    setReview({snapshot:status,push:pushAfter,message:commitMsg});
    setDiffScope("staged");
  };

  const confirmCommit=async()=>{
    if(!review || !activeWorktreeId || committing || readOnly) return;
    setCommitting(true);
    try {
      if (await commitChanges(activeWorktreeId, review.message.trim(),review.snapshot,review.push)) {
        setCommitMsg((current) => current === review.message ? "" : current);
      }
    } finally {
      setReview(undefined);
      setCommitting(false);
    }
  };

  const openLineComment = (filePath: string, line: GitDiffLine, key: string) => {
    if (!activeThreadId || checkpointDiffView) return;
    const side: "old" | "new" = line.type === "del" ? "old" : "new";
    const num = (side === "new" ? line.newLine : line.oldLine) ?? 1;
    setCommentTarget({ filePath, side, line: num, snippet: line.content, key });
  };

  const queueComment = (text: string) => {
    if (!commentTarget) return;
    queueInlineComment({
      filePath: commentTarget.filePath,
      side: commentTarget.side,
      lineStart: commentTarget.line,
      lineEnd: commentTarget.line,
      codeSnippet: commentTarget.snippet,
      comment: text,
    });
    setCommentTarget(null);
  };

  const submitComment = async (text: string) => {
    if (!commentTarget) return;
    await sendInlineComment({
      filePath: commentTarget.filePath,
      side: commentTarget.side,
      lineStart: commentTarget.line,
      lineEnd: commentTarget.line,
      codeSnippet: commentTarget.snippet,
      comment: text,
    });
    setCommentTarget(null);
  };

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Checkpoint diff banner if active */}
      {checkpointDiffView && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--accent-violet)]/30 bg-[var(--accent-violet)]/10 px-3 py-1.5 text-[11px]">
          <span className="truncate text-[var(--accent-violet)]">
            {zh ? `第 ${checkpointDiffView.turn} 轮更改` : `Turn ${checkpointDiffView.turn} changes`} · {checkpointDiffView.summary.replace(/^Turn \d+:\s*/, "")}
          </span>
          {!readOnly && activeThreadId && <RestoreFiles key={checkpointDiffView.checkpointId}
            {...checkpointDiffView} threadId={activeThreadId} />}
          <Action
            type="button"
            onClick={clearCheckpointDiff}
            className="shrink-0 rounded border border-[var(--accent-violet)]/40 bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent-violet)] hover:bg-[var(--bg-hover)]"
          >
            {t("inspector.backToLiveDiff")}
          </Action>
        </div>
      )}

      {/* Queued batch inline comments bar */}
      {queuedComments.length > 0 && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--accent-sky)]/35 bg-[var(--accent-sky)]/10 px-3 py-1.5 text-[11px]">
          <span className="font-medium text-[var(--accent-sky)]">
            {queuedComments.length} queued inline comment{queuedComments.length > 1 ? "s" : ""}
          </span>
          <div className="flex items-center gap-1.5">
            <Action
              type="button"
              onClick={clearQueuedComments}
              className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              {t("inspector.clearBatch")}
            </Action>
            <Action
              type="button"
              onClick={() => void flushQueuedComments()}
              className="inline-flex items-center gap-1 rounded bg-[var(--btn-primary-bg)] px-2.5 py-0.5 text-[10.5px] font-semibold text-[var(--btn-primary-fg)] hover:opacity-90"
            >
              <Send className="h-3 w-3" />
              <span>{t("inspector.sendBatch")}</span>
            </Action>
          </div>
        </div>
      )}

      {/* Diff toolbar (Scope selector + Unified/Split) */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-3 py-1.5">
        <div className="flex items-center gap-2 text-[11px] text-[var(--text-secondary)]">
          {!checkpointDiffView && (
            <div className="flex items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5 text-[10.5px]">
              {(
                [
                  ["base", t("inspector.scope.base")],
                  ["unstaged", t("inspector.scope.unstaged")],
                  ["staged", t("inspector.scope.staged")],
                ] as const
              ).map(([scopeId, label]) => (
                <Action
                  key={scopeId}
                  type="button"
                  onClick={() => setDiffScope(scopeId)}
                  className={`rounded px-1.5 py-0.5 font-medium transition-colors ${
                    diffScope === scopeId
                      ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {label}
                </Action>
              ))}
            </div>
          )}
          <span className="font-mono-num rounded bg-[var(--bg-elevated)] px-1.5 py-px text-[var(--text-primary)]">
            {diff?.files.length ?? 0}{checkpointDiffView && (zh ? " 个文件" : diff?.files.length === 1 ? " file" : " files")}
          </span>
          {diff && (diff.totalAdditions > 0 || diff.totalDeletions > 0) && (
            <span className="font-mono-num text-[11px]">
              <span className="text-[var(--accent-emerald)]">+{diff.totalAdditions}</span>{" "}
              <span className="text-[var(--accent-rose)]">-{diff.totalDeletions}</span>
            </span>
          )}
        </div>

        <div className="flex items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5 text-[10.5px]">
          <Action
            type="button"
            aria-pressed={diffViewMode === "unified"}
            onClick={() => setDiffViewMode("unified")}
            className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium transition-colors ${
              diffViewMode === "unified"
                ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Rows3 className="h-3 w-3" />
            <span>{t("inspector.unified")}</span>
          </Action>
          <Action
            type="button"
            aria-pressed={diffViewMode === "split"}
            onClick={() => setDiffViewMode("split")}
            className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium transition-colors ${
              diffViewMode === "split"
                ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Columns2 className="h-3 w-3" />
            <span>{t("inspector.split")}</span>
          </Action>
        </div>
      </div>

      {/* Changed files selector */}
      {diff && diff.files.length > 0 ? (
        <>
          <div className="flex max-h-28 flex-col gap-0.5 overflow-y-auto border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/60 p-1.5">
            {diff.files.map((f) => {
              const selected = activeFile?.path === f.path;
              const staged = stagedSet.has(f.path);
              const badgeColor =
                f.status === "added"
                  ? "text-[var(--accent-emerald)]"
                  : f.status === "deleted"
                    ? "text-[var(--accent-rose)]"
                    : "text-[var(--accent-amber)]";
              return (
                <div
                  key={f.path}
                  className={`flex items-center justify-between gap-2 rounded-md px-2 py-1 text-[11.5px] ${
                    selected
                      ? "bg-[var(--bg-hover)] text-[var(--text-primary)] font-medium"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]/60 hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Action
                    type="button"
                    onClick={() => {
                      setSelectedDiffFile(f.path);
                      setCommentTarget(null);
                    }}
                    className="font-mono-num flex min-w-0 flex-1 items-center gap-1.5 text-left"
                  >
                    <span className={`w-3 shrink-0 font-bold uppercase ${badgeColor}`}>{f.status[0]}</span>
                    <span className="truncate">{f.path}</span>
                  </Action>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="font-mono-num text-[10.5px]">
                      <span className="text-[var(--accent-emerald)]">+{f.additions}</span>{" "}
                      <span className="text-[var(--accent-rose)]">-{f.deletions}</span>
                    </span>
                    {!checkpointDiffView && activeWorktreeId && (
                      <Action
                        type="button"
                        onClick={() =>
                          void stageFiles(activeWorktreeId, { paths: [f.path], unstage: staged })
                        }
                        className={`inline-flex items-center gap-0.5 rounded border px-1.5 py-px text-[10px] font-medium ${
                          staged
                            ? "border-[var(--accent-emerald)]/40 bg-[var(--accent-emerald)]/10 text-[var(--accent-emerald)]"
                            : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {staged ? <Check className="h-2.5 w-2.5" /> : <Plus className="h-2.5 w-2.5" />}
                        <span>{staged ? t("inspector.unstage") : t("inspector.stage")}</span>
                      </Action>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Click-to-comment hint */}
          {!checkpointDiffView && (
            <div className="flex items-center gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1 text-[10.5px] text-[var(--text-muted)]">
              <MessageSquarePlus className="h-3 w-3 text-[var(--accent-sky)]" />
              <span>{t("inspector.clickLineHint")}</span>
            </div>
          )}

          {/* Diff Code Body */}
          {activeFile && (
            <div className="flex-1 overflow-auto font-mono-num text-[11.5px] leading-[1.5]">
              {activeFile.hunks.map((hunk, hIdx) => (
                <div key={hIdx} className="border-b border-[var(--border-subtle)]">
                  <div className="bg-[var(--bg-elevated)] px-3 py-1 text-[10.5px] text-[var(--accent-sky)]">
                    {hunk.header}
                  </div>

                  {diffViewMode === "unified" ? (
                    <div>
                      {hunk.lines.map((line, lIdx) => {
                        // The protocol preserves the hunk marker for patch export.
                        // It is already displayed above and has no commentable line.
                        if (line.type === "hunk") return null;
                        const key = `u-${hIdx}-${lIdx}`;
                        const bg =
                          line.type === "add"
                            ? "bg-[var(--diff-add-bg)] text-[var(--text-primary)]"
                            : line.type === "del"
                              ? "bg-[var(--diff-del-bg)] text-[var(--text-primary)]"
                              : "text-[var(--text-secondary)]";
                        const sign = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
                        const signColor =
                          line.type === "add"
                            ? "text-[var(--accent-emerald)] font-semibold"
                            : line.type === "del"
                              ? "text-[var(--accent-rose)] font-semibold"
                              : "text-[var(--text-muted)]";
                        return (
                          <div key={key}>
                            <Action
                              type="button"
                              onClick={() => openLineComment(activeFile.path, line, key)}
                              className={`group flex w-full items-stretch text-left hover:bg-[var(--accent-sky)]/10 ${bg}`}
                            >
                              <span className="w-9 shrink-0 select-none border-r border-[var(--border-subtle)] px-1.5 text-right text-[10.5px] text-[var(--text-muted)]">
                                {line.oldLine ?? ""}
                              </span>
                              <span className="w-9 shrink-0 select-none border-r border-[var(--border-subtle)] px-1.5 text-right text-[10.5px] text-[var(--text-muted)]">
                                {line.newLine ?? ""}
                              </span>
                              <span className={`w-5 shrink-0 select-none text-center ${signColor}`}>{sign}</span>
                              <span className="flex-1 whitespace-pre pr-2">{line.content || " "}</span>
                              {!checkpointDiffView && (
                                <span className="hidden shrink-0 items-center px-1.5 text-[var(--accent-sky)] group-hover:inline-flex">
                                  <MessageSquarePlus className="h-3 w-3" />
                                </span>
                              )}
                            </Action>
                            {commentTarget?.key === key && (
                              <div className="px-3 py-1">
                                <InlineCommentBox
                                  target={commentTarget}
                                  onCancel={() => setCommentTarget(null)}
                                  onQueue={queueComment}
                                  onSubmit={submitComment}
                                />
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div>
                      {toSplitRows(hunk.lines).map((row, rIdx) => {
                        const lKey = `sl-${hIdx}-${rIdx}`;
                        const rKey = `sr-${hIdx}-${rIdx}`;
                        return (
                          <div key={rIdx}>
                            <div className="grid grid-cols-2 divide-x divide-[var(--border-subtle)]">
                              <Action
                                type="button"
                                disabled={!row.left}
                                onClick={() => row.left && openLineComment(activeFile.path, row.left, lKey)}
                                className={`flex min-w-0 items-stretch text-left hover:bg-[var(--accent-sky)]/10 disabled:pointer-events-none ${
                                  row.left?.type === "del"
                                    ? "bg-[var(--diff-del-bg)] text-[var(--text-primary)]"
                                    : "text-[var(--text-secondary)]"
                                }`}
                              >
                                <span className="w-8 shrink-0 select-none border-r border-[var(--border-subtle)] px-1 text-right text-[10px] text-[var(--text-muted)]">
                                  {row.left?.oldLine ?? ""}
                                </span>
                                <span className="min-w-0 flex-1 overflow-x-hidden whitespace-pre px-1.5">
                                  {row.left?.content ?? ""}
                                </span>
                              </Action>

                              <Action
                                type="button"
                                disabled={!row.right}
                                onClick={() => row.right && openLineComment(activeFile.path, row.right, rKey)}
                                className={`flex min-w-0 items-stretch text-left hover:bg-[var(--accent-sky)]/10 disabled:pointer-events-none ${
                                  row.right?.type === "add"
                                    ? "bg-[var(--diff-add-bg)] text-[var(--text-primary)]"
                                    : "text-[var(--text-secondary)]"
                                }`}
                              >
                                <span className="w-8 shrink-0 select-none border-r border-[var(--border-subtle)] px-1 text-right text-[10px] text-[var(--text-muted)]">
                                  {row.right?.newLine ?? ""}
                                </span>
                                <span className="min-w-0 flex-1 overflow-x-hidden whitespace-pre px-1.5">
                                  {row.right?.content ?? ""}
                                </span>
                              </Action>
                            </div>
                            {(commentTarget?.key === lKey || commentTarget?.key === rKey) && (
                              <div className="px-3 py-1">
                                <InlineCommentBox
                                  target={commentTarget}
                                  onCancel={() => setCommentTarget(null)}
                                  onQueue={queueComment}
                                  onSubmit={submitComment}
                                />
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </>
      ) : (
        <div className="flex flex-1 items-center justify-center p-6 text-center text-[12px] text-[var(--text-muted)]">
          {t("inspector.noDiff")}
        </div>
      )}

      {/* Bottom Git Stage / AI Draft Commit / Commit & Push Bar */}
      {!checkpointDiffView && activeWorktreeId && (
        <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-sidebar)] p-2.5">
          {pending && <Action className="mb-2 block text-xs text-amber-500" disabled={readOnly || committing}
            onClick={async()=>{setCommitting(true);try{await retryPush(activeWorktreeId);}finally{setCommitting(false);}}}>
            {zh?"仅重试推送":"Retry push only"} · {pending.commitSha.slice(0,8)} → {pending.branch}
          </Action>}
          {review && <section className="mb-2 rounded border border-[var(--border-strong)] p-2 text-xs">
            <strong>{review.snapshot.branch} · {review.push?"Commit & Push":"Commit"}</strong>
            <p className="truncate">{review.message}</p>
            <ul className="my-1 max-h-24 overflow-auto">{review.snapshot.files.filter(f=>f.staged).map(f=><li key={f.path}>{f.path}</li>)}</ul>
            <Action className="mr-4 text-[var(--accent-sky)]" disabled={committing || readOnly || commitMsg!==review.message || review.snapshot.indexTree!==status?.indexTree}
              onClick={()=>void confirmCommit()}>{zh?"确认已审阅的暂存内容":"Confirm staged changes"}</Action>
            <Action disabled={committing} onClick={()=>setReview(undefined)}>{zh?"取消":"Cancel"}</Action>
          </section>}
          <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex items-center gap-1.5">
              <Action
                type="button"
                disabled={!diff || diff.files.length === 0}
                onClick={() => void stageFiles(activeWorktreeId, { all: true })}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
              >
                <Plus className="h-3 w-3" />
                <span>{t("inspector.stageAll")}</span>
              </Action>
              <Action
                type="button"
                disabled={stagedSet.size === 0}
                onClick={() => void stageFiles(activeWorktreeId, { all: true, unstage: true })}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
              >
                <Minus className="h-3 w-3" />
                <span>{t("inspector.unstageAll")}</span>
              </Action>
              <span className="font-mono-num text-[10.5px] text-[var(--text-muted)]">
                {stagedSet.size} {t("inspector.stagedCount")}
              </span>
            </div>

            <Action
              type="button"
              disabled={drafting || !diff || diff.files.length === 0}
              onClick={() => void handleDraft()}
              className="prism-focus inline-flex items-center gap-1 rounded-md border border-[var(--accent-violet)]/35 bg-[var(--accent-violet)]/10 px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent-violet)] hover:bg-[var(--accent-violet)]/18 disabled:opacity-40"
            >
              <Sparkles className="h-3 w-3" />
              <span>{t("inspector.draftCommit")}</span>
            </Action>
          </div>

          <TextField
            rows={2}
            value={commitMsg}
            onChange={(e) => setCommitMsg(e.target.value)}
            placeholder={t("inspector.commitPlaceholder")}
            className="font-mono-num prism-focus w-full resize-none rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
          />

          <div className="mt-1.5 flex items-center justify-end gap-1.5">
            <Action
              type="button"
              disabled={readOnly || !status?.indexTree || !stagedSet.size || !commitMsg.trim() || committing}
              onClick={() => void handleCommit(false)}
              className="prism-focus inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
            >
              <GitCommit className="h-3 w-3" />
              <span>{t("inspector.commit")}</span>
            </Action>
            <Action
              type="button"
              disabled={readOnly || !status?.indexTree || !stagedSet.size || !commitMsg.trim() || committing}
              onClick={() => void handleCommit(true)}
              className="prism-focus inline-flex items-center gap-1 rounded-md bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11px] font-semibold text-[var(--btn-primary-fg)] hover:opacity-90 disabled:opacity-40"
            >
              <Upload className="h-3 w-3" />
              <span>{t("inspector.commitPush")}</span>
            </Action>
          </div>
        </div>
      )}
    </div>
  );
}
