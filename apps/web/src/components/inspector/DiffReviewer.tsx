import {toSplitRows} from "./patchFind.logic";
import {usePatchFind} from "./PatchFind";
import {useKeyActions} from "@/shortcuts/actions";
import { VerificationResults } from "@/components/ui/VerificationResults";
import { useVerificationReview } from "@/components/inspector/VerificationReview";
import { useInlineReview, ReviewShelf } from "./InlineReview";
import { editLine, freshness, sameView } from "./inlineReview.logic";
import { Modal } from "../ui/Modal";
import { Action, TextField } from "@/components/ui/Controls";
import { useMemo, useState } from "react";
import {
  Columns2,
  Compass,
  Download,
  GitCommit,
  MessageSquarePlus,
  Minus,
  History,
  Play,
  Plus,
  Rows3,
  Send,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import type { GitDiffLine } from "@prism-rover/protocol";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";
import { ReviewTourView } from "./ReviewTourView";

import { HunkActions } from "./HunkActions";
import { ReviewImage } from "./ReviewImage";
import { GitStatusNotice } from "./GitStatusNotice";
import { useSelectedPatch, ReviewFileList, PatchNotice } from "./ReviewFileList";
import { canConfirmCommit, commitSnapshot, turnChangeLabel } from "./gitReview.logic";
import "./gitReview.css";

function RestoreFiles({ threadId, checkpointId, turn }: {
  threadId: string; checkpointId: string; turn: number;
}) {
  const zh = useWorkbenchStore(s => s.locale === "zh");
  const forkMessageId = useWorkbenchStore((s) => {
    const evs = s.threadEvents[threadId] ?? [];
    for (let i = evs.length - 1; i >= 0; i--) {
      const ev = evs[i];
      if (
        ev.kind === "assistant_message" &&
        ev.turn > 0 &&
        ev.turn <= turn &&
        typeof ev.payload?.text === "string" &&
        ev.payload.text.trim().length > 0
      ) {
        return ev.id;
      }
    }
    return undefined;
  });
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
        ? `原地恢复将先创建安全备份（备份失败或目录已变更将中止写入），再恢复 ${preview.changed} 个受跟踪/检查点文件。暂存区（${preview.staged} 个文件）、无关未跟踪文件、共享目录与原会话都将保留。若不想改动当前目录，可选择仅从此处创建副本会话。`
        : `In-place restore creates a mandatory safety backup first (aborting if backup fails or the workspace drifted), then restores ${preview.changed} tracked/checkpoint file(s). Your staged index (${preview.staged} file(s)), unrelated untracked files, shared directories, and current session are preserved. To leave files untouched, fork a session copy instead.`}</p>
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <Action type="button" onClick={() => setPreview(undefined)}>{zh ? "取消" : "Cancel"}</Action>
        {forkMessageId && (
          <Action type="button" className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[var(--text-primary)]"
            onClick={() => {
              setPreview(undefined);
              const state = useWorkbenchStore.getState();
              if (state.activeThreadId === threadId && state.access !== "view") {
                void state.forkThread(threadId, forkMessageId);
              }
            }}>{zh ? "从此处创建副本会话" : "Fork session copy"}</Action>
        )}
        <Action type="button" className="rounded-lg bg-[var(--accent-amber)] px-3 py-2 text-white"
          onClick={() => {
            setPreview(undefined);
            const state = useWorkbenchStore.getState();
            if (state.activeThreadId === threadId && state.checkpointDiffView?.checkpointId === checkpointId && state.access !== "view")
              void state.rollbackCheckpoint(threadId, checkpointId, preview.revision, { truncateConversation: false });
          }}>{zh ? "备份并原地恢复" : "Back up and restore"}</Action>
      </div>
    </Modal>}
  </>;
}

function InlineCommentBox({
  review,
}: {
  review: ReturnType<typeof useInlineReview>;
}) {
  const t = useT();
  const {batch:{editing, busy:sending},update,send:submit}=review;
  if(!editing)return null;
  const target=editing.input;
  const comment=target.comment;
  const setComment=(comment:string)=> update(b=>b.busy||b.editing!==editing?b:{
    ...b, editing:{...editing,input:{...target,comment}},
  });
  const onCancel=()=>update(b=>b.busy?b:{...b,editing:undefined});
  const send=()=>{ if(comment.trim()&&!sending)void submit(false); };
  const onQueue=(text:string)=> update(b=>b.busy||b.editing!==editing?b:{
    ...b, editing:undefined,rows:[...b.rows,{...editing,input:{...target,comment:text}}],
  });
  return (
    <div className="fixed inset-x-0 bottom-0 z-40 rounded-t-xl border-t border-[var(--accent-sky)]/50 bg-[var(--bg-surface)] p-3 shadow-2xl md:static md:my-1 md:rounded-lg md:border md:border-[var(--accent-sky)]/45 md:bg-[var(--bg-surface)] md:p-2.5 md:shadow-md">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-[var(--accent-sky)]">
          <MessageSquarePlus className="h-3.5 w-3.5 shrink-0" />
          <span>{t("inspector.commentTitle")}</span>
          <span className="font-mono-num truncate text-[var(--text-secondary)]">
            {target.filePath}:{target.lineStart}
          </span>
        </div>
        <Action type="button" onClick={onCancel} className="text-[var(--text-muted)] hover:text-[var(--text-primary)]">
          <X className="h-3.5 w-3.5" />
        </Action>
      </div>
      <pre className="font-mono-num mb-2 overflow-x-auto rounded border border-[var(--border-subtle)] bg-[var(--bg-code)] px-2 py-1 text-[11px] text-[var(--text-primary)]">
        {target.codeSnippet}
      </pre>
      <TextField
        rows={2}
        maxLength={8192}
        disabled={sending}
        autoFocus
        value={comment}
        onChange={(e) => setComment(e.target.value)}
        onKeyDown={(e) => {
          if(e.nativeEvent.isComposing||e.keyCode===229)return;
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
  const diffScope = useWorkbenchStore((s) => s.diffScope);
  const setDiffScope = useWorkbenchStore((s) => s.setDiffScope);
  const stageFiles = useWorkbenchStore((s) => s.stageFiles);
  const draftCommitMessage = useWorkbenchStore((s) => s.draftCommitMessage);
  const commitChanges = useWorkbenchStore((s) => s.commitChanges);

  const [commitMsg, setCommitMsg] = useState("");
  const [drafting, setDrafting] = useState(false);
  const retryPush = useWorkbenchStore(s=>s.retryPush);
  const pendingKey=useWorkbenchStore(s=>JSON.stringify([s.activeNodeId,activeWorktreeId]));
  const pending = useWorkbenchStore(s=>s.pendingPush[pendingKey]);
  const dismissPending=()=>useWorkbenchStore.setState(s=>{
    if(s.pendingPush[pendingKey]!==pending)return s;
    const next={...s.pendingPush};
    delete next[pendingKey];
    return {pendingPush:next};
  });
  const zh = useWorkbenchStore(s=>s.locale==="zh");
  const readOnly = useWorkbenchStore(s=>s.access==="view");
  const [review,setReview] = useState<{snapshot:typeof gitStatusMap[string];push:boolean;message:string}>();
  const [committing, setCommitting] = useState(false);
  const [tourMode, setTourMode] = useState(false);

  const ignoreWhitespace = useWorkbenchStore((s) => s.diffIgnoreWhitespace);
  const setIgnoreWhitespace = useWorkbenchStore((s) => s.setDiffIgnoreWhitespace);
  const verification = useVerificationReview(activeWorktreeId, activeThreadId);
  const exportAuditBundle = useV2Store((s) => s.exportAuditBundle);
  const verifying = useV2Store((s) => !!s.loading.verification);
  const latestReport = useV2Store((s) => s.verificationReports[activeThreadId || activeWorktreeId || ""]);

  const handleExportAudit = async () => {
    if (!activeThreadId) return;
    const bundle = await exportAuditBundle(activeThreadId, activeWorktreeId ?? undefined);
    if (!bundle) return;
    const blob = new Blob([bundle.markdown], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = bundle.fileName || "prismrover-audit.md";
    a.click();
    URL.revokeObjectURL(url);
    useWorkbenchStore.getState().showToast(
      zh ? `已导出审计包 ${bundle.fileName}` : `Exported audit bundle ${bundle.fileName}`,
      "success",
    );
  };

  const liveDiff = activeWorktreeId ? gitDiffMap[activeWorktreeId] : undefined;
  const status = activeWorktreeId ? gitStatusMap[activeWorktreeId] : undefined;
  const gitFailure=useWorkbenchStore(s=>activeWorktreeId?s.gitFailures[activeWorktreeId]:undefined);
  const conflicts=useMemo(()=>status?.files.filter(f=>!!f.conflict)??[],[status]);
  const fileByPath=useMemo(()=>new Map(status?.files.map(f=>[f.path,f])),[status]);
  const current = sameView(liveDiff,diffScope,ignoreWhitespace);
  const pushMatches=!!pending && status?.branch===pending.branch && status.headSha===pending.commitSha;
  const publishable = !!status && !!commitSnapshot(status) && !gitFailure;
  const confirmable = !!review && commitMsg===review.message && publishable && current
    && canConfirmCommit(commitSnapshot(review.snapshot),status,liveDiff);
  const diff = checkpointDiffView ? checkpointDiffView.diff : current?liveDiff:undefined;

  const stagedSet = useMemo(() => {
    const s = new Set<string>();
    for (const f of status?.files ?? []) if (f.staged) s.add(f.path);
    return s;
  }, [status]);

  const { active: activeFile, display, retry } = useSelectedPatch(diff,selectedDiffFile,checkpointDiffView?.checkpointId);
  const patchFind=usePatchFind(zh, tourMode && !checkpointDiffView ? undefined : activeFile ?? undefined, diffViewMode==="split",
    JSON.stringify([activeWorktreeId, folderId, checkpointDiffView?.checkpointId, diffScope,activeFile?.path]));
  useKeyActions(({action})=>{
    if(action!=="editor"||!activeFile?.path||checkpointDiffView||activeFile.status==="deleted")return false;
    useWorkbenchStore.getState().openFileInEditor(activeFile.path,undefined,folderId);
    return true;
  });

  const handleDraft = async () => {
    if (!activeWorktreeId || readOnly || drafting || commitMsg.trim()) return;
    const host=useWorkbenchStore.getState().transport;
    setDrafting(true);
    try {
      const res = await draftCommitMessage(activeWorktreeId);
      if(host===useWorkbenchStore.getState().transport && res.message?.trim())
        setCommitMsg(current=>current.trim()?current:res.message);
    } catch(error) {
      if(host===useWorkbenchStore.getState().transport)
        useWorkbenchStore.getState().showToast(error instanceof Error?error.message:String(error),"error");
    } finally {
      setDrafting(false);
    }
  };

  const handleCommit = async (pushAfter: boolean) => {
    if (!activeWorktreeId || !commitMsg.trim()) return;
    if (!status || !publishable || readOnly) return;
    if (ignoreWhitespace) setIgnoreWhitespace(false);
    setReview({snapshot:status,push:pushAfter,message:commitMsg});
    setDiffScope("staged");
  };

  const confirmCommit=async()=>{
    if(!review || !activeWorktreeId || committing || readOnly || !confirmable) return;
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

  const inline=useInlineReview(!readOnly && !checkpointDiffView && !!activeThreadId);
  const target=inline.batch.editing;
  const commentTarget=target && !tourMode && target.input.filePath===activeFile?.path
    && freshness(target.input,display)==="current" && target.lineKey.startsWith(diffViewMode==="unified"?"u-":"s")
    ? target.lineKey : undefined;
  const openLineComment = (filePath: string, line: GitDiffLine, lineKey: string) => {
    const reviewRevision=activeFile?.reviewRevision;
    if (!inline.key || !reviewRevision || line.type==="hunk") return;
    const side = line.type === "del" ? "old" : "new";
    const num = side==="new" ? line.newLine : line.oldLine;
    if(!num)return;
    const id=crypto.randomUUID();
    inline.update(b=>editLine(b,{id,lineKey,input:{
      filePath,reviewRevision,scope:diffScope,ignoreWhitespace,side,lineStart:num,lineEnd:num,
      codeSnippet:line.content,comment:"",
    }}));
  };

  return (
    <div ref={patchFind.root} tabIndex={-1} className="patch-review flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Checkpoint diff banner if active */}
      {checkpointDiffView && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--accent-violet)]/30 bg-[var(--accent-violet)]/10 px-3 py-1.5 text-[11px]">
          <span className="truncate text-[var(--accent-violet)]">
            {turnChangeLabel(checkpointDiffView.turn, checkpointDiffView.summary, zh)}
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

      <ReviewShelf review={inline} diff={checkpointDiffView ? liveDiff:display} editorVisible={!!commentTarget}/>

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
          {diff && !diff.files.some(f=>f.countsUnknown) && (diff.totalAdditions > 0 || diff.totalDeletions > 0) && (
            <span className="font-mono-num text-[11px]">
              <span className="text-[var(--accent-emerald)]">+{diff.totalAdditions}</span>{" "}
              <span className="text-[var(--accent-rose)]">-{diff.totalDeletions}</span>
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {!checkpointDiffView && (
            <Action
              type="button"
              aria-pressed={ignoreWhitespace}
              title={zh ? "忽略空白差异 (-w)" : "Ignore whitespace (-w)"}
              onClick={() => setIgnoreWhitespace(!ignoreWhitespace)}
              className={`font-mono-num rounded-md border px-1.5 py-0.5 text-[10.5px] font-medium ${
                ignoreWhitespace
                  ? "border-[var(--accent-sky)]/50 bg-[var(--accent-sky)]/12 text-[var(--accent-sky)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              -w
            </Action>
          )}
          {patchFind.trigger}
          {!checkpointDiffView && activeWorktreeId && !readOnly && (
            <Action
              type="button"
              disabled={verifying}
              title={zh ? "运行 prover.yaml 验证门禁" : "Run Verification Gates"}
              onClick={verification.toggle}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              <Play className="h-3 w-3 text-[var(--accent-emerald)]" />
              <span>{zh ? "验证" : "Gates"}</span>
            </Action>
          )}
          {activeThreadId && (
            <Action
              type="button"
              title={zh ? "导出审阅与审计包 (Markdown)" : "Export Audit Bundle (Markdown)"}
              onClick={() => void handleExportAudit()}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Download className="h-3 w-3" />
              <span>{zh ? "审计" : "Audit"}</span>
            </Action>
          )}
          <div className="flex items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5 text-[10.5px]">
            <Action
              type="button"
              aria-pressed={!tourMode && diffViewMode === "unified"}
              onClick={() => {
                setTourMode(false);
                setDiffViewMode("unified");
              }}
              className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium transition-colors ${
                !tourMode && diffViewMode === "unified"
                  ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Rows3 className="h-3 w-3" />
              <span>{t("inspector.unified")}</span>
            </Action>
            <Action
              type="button"
              aria-pressed={!tourMode && diffViewMode === "split"}
              onClick={() => {
                setTourMode(false);
                setDiffViewMode("split");
              }}
              className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium transition-colors ${
                !tourMode && diffViewMode === "split"
                  ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Columns2 className="h-3 w-3" />
              <span>{t("inspector.split")}</span>
            </Action>
            {!checkpointDiffView && activeWorktreeId && (
              <Action
                type="button"
                aria-pressed={tourMode}
                onClick={() => setTourMode((v) => !v)}
                className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium transition-colors ${
                  tourMode
                    ? "bg-[var(--bg-surface)] text-[var(--accent-sky)] shadow-xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Compass className="h-3 w-3" />
                <span>{zh ? "导览" : "Tour"}</span>
              </Action>
            )}
          </div>
        </div>
      </div>

      {!checkpointDiffView && activeWorktreeId && <GitStatusNotice
        status={status} conflicts={conflicts} id={activeWorktreeId} folderId={folderId} zh={zh} readOnly={readOnly}/>}
      {!checkpointDiffView && !readOnly && verification.sheet}
      {!checkpointDiffView && !verification.sheet && latestReport?.worktreeId === activeWorktreeId &&
        latestReport && <VerificationResults report={latestReport}/>}
      {tourMode && !checkpointDiffView && activeWorktreeId ? (
        <ReviewTourView worktreeId={activeWorktreeId} threadId={activeThreadId} />
      ) : diff && diff.files.length > 0 ? (
        <>
          {display && <ReviewFileList
            key={JSON.stringify([display.worktreeId,display.staged,display.baseRef,checkpointDiffView?.checkpointId])}
            diff={display} activePath={activeFile?.path} files={fileByPath}
            allowWrites={!checkpointDiffView&&!!activeWorktreeId&&!readOnly}
          />}

          {/* Click-to-comment hint */}
          {!checkpointDiffView && !!inline.key && activeFile?.reviewRevision && !!activeFile.hunks.length && (
            <div className="flex items-center gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1 text-[10.5px] text-[var(--text-muted)]">
              <MessageSquarePlus className="h-3 w-3 text-[var(--accent-sky)]" />
              <span>{t("inspector.clickLineHint")}</span>
            </div>
          )}

          {/* Diff Code Body (plus Image Diff swipe/side-by-side viewer) */}
          {patchFind.bar}
          {activeFile && (
            <div key={activeFile.path} className="min-h-0 flex-1 overflow-auto font-mono-num text-[12.5px] leading-[1.6]">
              <PatchNotice file={activeFile} retry={retry} historical={!!checkpointDiffView} folderId={folderId}/>
              {!activeFile.preview && <ReviewImage key={activeFile.path + activeFile.reviewRevision}
                diff={diff} file={activeFile} live={!checkpointDiffView} />}
              {!activeFile.preview && activeFile.hunks.map((hunk, hIdx) => (
                <div key={hIdx} className="border-b border-[var(--border-subtle)]">
                  <div className="flex flex-wrap items-center justify-between gap-2 bg-[var(--bg-elevated)] px-3 py-1 text-[10.5px] text-[var(--accent-sky)]">
                    <span className="truncate">{hunk.header}</span>
                    {!checkpointDiffView && !fileByPath.get(activeFile.path)?.conflict && !ignoreWhitespace && (diffScope!=="base" || !stagedSet.has(activeFile.path))
                      && activeWorktreeId && !readOnly && activeFile.status==="modified" && activeFile.reviewRevision && (
                      <HunkActions key={activeFile.reviewRevision} zh={zh} staged={diffScope==="staged"}
                        review={{worktreeId:activeWorktreeId, path:activeFile.path, hunkIndex:hIdx,
                          reviewRevision:activeFile.reviewRevision, baseRef:diffScope==="base"?"HEAD":undefined}} />
                    )}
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
                              <span className="flex-1 whitespace-pre pr-2">{patchFind.content(line) || " "}</span>
                              {!!inline.key && activeFile.reviewRevision && (
                                <span className="hidden shrink-0 items-center px-1.5 text-[var(--accent-sky)] group-hover:inline-flex">
                                  <MessageSquarePlus className="h-3 w-3" />
                                </span>
                              )}
                            </Action>
                            {commentTarget === key && (
                              <div className="px-3 py-1">
                                <InlineCommentBox review={inline}/>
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
                                  {patchFind.content(row.left)}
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
                                  {patchFind.content(row.right)}
                                </span>
                              </Action>
                            </div>
                            {(commentTarget === lKey || commentTarget === rKey) && (
                              <div className="px-3 py-1">
                                <InlineCommentBox review={inline}/>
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
          {!checkpointDiffView && (gitFailure || conflicts.length) ? null : diff ? t("inspector.noDiff") : (zh?"正在读取差异…":"Loading changes…")}
        </div>
      )}

      {/* Commands that modify the index or publish are controller-only. */}
      {!checkpointDiffView && activeWorktreeId && !readOnly && (
        <div className="git-publish border-t border-[var(--border-subtle)] bg-[var(--bg-sidebar)] p-2.5">
          {pending && <div className="pending-push" data-testid="pending-push">
            <span>{zh?"提交已保存，推送未确认":"Committed locally · Push unconfirmed"}</span>
            <Action disabled={readOnly || committing || !pushMatches}
              onClick={async()=>{setCommitting(true);try{await retryPush(activeWorktreeId);}finally{setCommitting(false);}}}>
              {zh?"仅重试推送":"Retry push only"} · {pending.commitSha.slice(0,8)} → {pending.branch}
            </Action>
            <Action disabled={committing} aria-label={zh?"关闭推送提醒":"Dismiss push reminder"}
              title={zh?"保留本地提交，关闭提醒":"Keep the local commit and dismiss"} onClick={dismissPending}>
              <X size={14}/>
            </Action>
            {status&&!pushMatches&&<small>{zh?"当前分支或提交已改变，请在 Git 中核对推送目标。":"The branch or tip changed. Review the target in Git."}</small>}
          </div>}
          {review && <section className="mb-2 rounded border border-[var(--border-strong)] p-2 text-xs">
            <strong>{review.snapshot.branch} · {t(review.push?"inspector.commitPush":"inspector.commit")}</strong>
            <p className="truncate">{review.message}</p>
            <ul className="my-1 max-h-24 overflow-auto">{review.snapshot.files.filter(f=>f.staged).slice(0,32).map(f=><li key={f.path}>{f.path}</li>)}
              {stagedSet.size>32&&<li>{zh?"请在文件列表中查看全部 ":"See all staged files in the list · "}{stagedSet.size}</li>}</ul>
            {!confirmable && <p role="status" className="mb-1 text-[var(--text-secondary)]">
              {diffScope!=="staged"||ignoreWhitespace ? (zh?"请查看完整暂存差异。":"Show all staged changes to confirm.") :
                !current&&!gitFailure ? (zh?"正在核对暂存内容…":"Checking staged files…") :
                  (zh?"审查内容已变化，请取消后重新确认。":"Review changed. Cancel and review again.")}</p>}
            <Action className="mr-4 text-[var(--accent-sky)] disabled:opacity-45" disabled={committing || readOnly || !confirmable}
              onClick={()=>void confirmCommit()}>{zh?"确认已审阅的暂存内容":"Confirm staged changes"}</Action>
            <Action disabled={committing} onClick={()=>setReview(undefined)}>{zh?"取消":"Cancel"}</Action>
          </section>}
          <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <Action
                type="button"
                disabled={!!conflicts.length || !!gitFailure || committing || !status?.files.some(f=>!!f.worktreeStatus)}
                onClick={() => void stageFiles(activeWorktreeId, { all: true })}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
              >
                <Plus className="h-3 w-3" />
                <span>{t("inspector.stageAll")}</span>
              </Action>
              <Action
                type="button"
                disabled={!!conflicts.length || !!gitFailure || committing || stagedSet.size === 0}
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
              disabled={drafting || !diff || diff.files.length === 0 || !!commitMsg.trim()}
              title={zh ? "在本地根据变更生成提交说明" : "Generate a local summary from changed files"}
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
              disabled={readOnly || !publishable || !commitMsg.trim() || committing || !!review}
              onClick={() => void handleCommit(false)}
              className="prism-focus inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
            >
              <GitCommit className="h-3 w-3" />
              <span>{t("inspector.commit")}</span>
            </Action>
            <Action
              type="button"
              disabled={readOnly || !publishable || !commitMsg.trim() || committing || !!review}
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
