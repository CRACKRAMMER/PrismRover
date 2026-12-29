import { useCallback, useEffect, useRef, useState } from "react";
import {
  Archive,
  ArrowLeft,
  FolderGit2,
  GitBranch,
  HardDrive,
  Loader2,
  LockKeyhole,
  RefreshCw,
  TriangleAlert,
  Trash2,
} from "lucide-react";
import type {
  CleanupExecuteResult,
  WorktreeSafetyHold,
  WorktreeSpaceEntry as Entry,
  WorktreeSpaceReport as Report,
} from "@prism-rover/protocol";
import { Action } from "@/components/ui/Controls";
import { Modal } from "@/components/ui/Modal";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

type Review = { entry: Entry; mode: CleanupExecuteResult["mode"] };

function fmtBytes(bytes: number) {
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(2) + " GiB";
  if (bytes >= 1024 ** 2) return (bytes / 1024 ** 2).toFixed(1) + " MiB";
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + " KiB";
  return String(bytes) + " B";
}

const reasons: Record<string, [string, string]> = {
  active_agent_thread: [
    "请先结束正在执行的任务或处理审批。",
    "Finish the running task or resolve its approval.",
  ],
  active_pty_session: [
    "请先退出此目录中的终端。",
    "Exit the shell running in this checkout.",
  ],
  pending_workflow_hold: [
    "有运行中的工作流、定时任务或待核实的写入。",
    "A workflow, schedule or unconfirmed write still uses this checkout.",
  ],
  queued_input: [
    "还有排队消息，请先发送或撤回。",
    "Send or withdraw queued messages first.",
  ],
  dirty_working_tree: [
    "还有未提交或未跟踪的文件，移除后将丢失。",
    "Dirty worktree. Uncommitted and untracked files will be lost.",
  ],
  ignored_files: [
    "移除时也会删除被 Git 忽略的文件。",
    "Removal also deletes files ignored by Git.",
  ],
  unmerged_branch: [
    "此分支尚未合入默认分支。",
    "This branch has not been merged into the default branch.",
  ],
  unverifiable_git_state: [
    "无法确认当前分支或 Git 状态，请检查目录后刷新。",
    "Check the current branch and Git status, then refresh.",
  ],
  unverifiable_files: [
    "部分路径无法安全核实，已暂停清理。",
    "Some paths could not be verified. Cleanup is blocked.",
  ],
  unverifiable_project_config: [
    "请检查 prover.yaml 中的共享目录配置。",
    "Check the shared directories in prover.yaml.",
  ],
  nested_repository: [
    "工作树内还有其他仓库，无法移除工作树。",
    "Another repository inside this checkout prevents removal.",
  ],
  shared_directory_present: [
    "工作树中有实际的共享目录，无法移除工作树。",
    "A shared directory inside this checkout prevents removal.",
  ],
  main_worktree_protected: ["保留主工作树", "Primary checkout is protected"],
};

const button =
  "prism-focus inline-flex min-h-8 items-center justify-center gap-1.5 rounded-lg px-2.5 text-xs font-medium hover:bg-[var(--bg-hover)] disabled:opacity-50";
const danger = button + " text-[var(--accent-rose)]";
const read = useWorkbenchStore.getState;

function Warnings({ entry, zh }: { entry: Entry; zh: boolean }) {
  const shown = entry.holds.filter(
    (h) =>
      h.code !== "main_worktree_protected" &&
      !(entry.isMain && h.severity === "soft"),
  );
  return shown.map((h: WorktreeSafetyHold) => {
    const Icon = h.severity === "hard" ? LockKeyhole : TriangleAlert;
    return (
      <div
        key={h.code}
        className="flex items-start gap-2 text-xs leading-5 text-[var(--text-secondary)]"
      >
        <Icon
          aria-hidden
          size={14}
          className="mt-0.5 shrink-0 text-[var(--accent-amber)]"
        />
        <span>{reasons[h.code]?.[zh ? 0 : 1] ?? h.message}</span>
      </div>
    );
  });
}

export function WorktreeCleanupModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const host = useWorkbenchStore((s) => s.activeNodeId);
  const access = useWorkbenchStore((s) => s.access);
  return open && host ? (
    <Analysis
      key={JSON.stringify([host, access])}
      nodeId={host}
      readOnly={access !== "control"}
      onClose={onClose}
    />
  ) : null;
}

function Analysis({
  nodeId,
  readOnly,
  onClose,
}: {
  nodeId: string;
  readOnly: boolean;
  onClose: () => void;
}) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const repos = useWorkbenchStore((s) => s.repos);
  const transport = useWorkbenchStore((s) => s.transport);
  const [reports, setReports] = useState<Report[]>([]);
  const [review, setReview] = useState<Review | null>(null);
  const [error, setError] = useState("");
  const [phase, setPhase] = useState<"scanning" | "cleaning" | "ready">(
    "scanning",
  );
  const request = useRef(0);
  const busy = phase !== "ready";
  const active = useCallback(
    () => read().transport === transport && read().activeNodeId === nodeId,
    [nodeId, transport],
  );
  const scan = useCallback(async () => {
    const id = ++request.current;
    setReports([]);
    setReview(null);
    setPhase("scanning");
    setError("");
    try {
      const result = await transport.call("worktree.spaceAnalysis", undefined, {
        nodeId,
        timeoutMs: 120_000,
      });
      if (id === request.current && active()) setReports(result.reports);
    } catch (e) {
      if (id === request.current && active())
        setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (id === request.current && active()) setPhase("ready");
    }
  }, [active, nodeId, transport]);
  useEffect(() => {
    void scan();
    return () => {
      request.current += 1;
    };
  }, [scan]);

  const confirm = async () => {
    if (!review || busy || readOnly || !active() || read().access !== "control")
      return;
    const { entry, mode } = review;
    if (!entry.revision) return;
    const id = ++request.current;
    setPhase("cleaning");
    try {
      const result = await transport.call(
        "worktree.cleanupExecute",
        {
          worktreeId: entry.worktreeId,
          mode,
          expectedRevision: entry.revision,
          acknowledgedHolds:
            mode === "remove_worktree"
              ? entry.holds
                  .filter((h) => h.severity === "soft")
                  .map((h) => h.code)
              : [],
        },
        { nodeId, timeoutMs: 180_000 },
      );
      if (active() && result.removedWorktree) await read().refreshAll();
      if (!active() || id !== request.current) return;
      read().showToast(
        (zh ? "已清理 " : "Reclaimed ") + fmtBytes(result.reclaimedBytes),
        "success",
      );
      void scan();
    } catch (e) {
      if (id !== request.current || !active()) return;
      setPhase("ready");
      setReview(null);
      setReports([]);
      const why = e instanceof Error ? e.message : String(e);
      setError(
        zh && /expired/i.test(why)
          ? "目录已发生变化。请刷新并重新确认清理范围。"
          : why,
      );
    }
  };
  const total = reports.reduce((n, r) => n + r.totalBytes, 0);
  const available = reports.reduce((n, r) => n + r.totalReclaimableBytes, 0);
  const removing = review?.mode === "remove_worktree";
  const title = review
    ? removing
      ? zh
        ? "移除工作树"
        : "Remove worktree"
      : zh
        ? "清理构建目录"
        : "Prune artifacts"
    : zh
      ? "工作树与磁盘空间"
      : "Worktrees and storage";
  const items = reports.flatMap((r) => r.entries);
  return (
    <Modal open onClose={onClose} title={title} maxWidthClass="max-w-[740px]">
      <div className="space-y-3 text-xs" aria-busy={busy}>
        {review ? (
          <div
            key="confirmation"
            data-testid="cleanup-confirm"
            className="space-y-3"
          >
            <div className="flex items-center gap-2 text-[14px] font-semibold">
              <GitBranch aria-hidden size={16} />
              <span className="min-w-0 break-all">
                {review.entry.branch || review.entry.name}
              </span>
              <span className="ml-auto shrink-0 tabular-nums">
                {fmtBytes(
                  removing
                    ? review.entry.totalBytes
                    : review.entry.artifactBytes,
                )}
              </span>
            </div>
            <p className="break-all font-mono text-[var(--text-secondary)]">
              {review.entry.path}
            </p>
            <p className="text-[13px] leading-5">
              {removing
                ? zh
                  ? "此目录和其中的本地修改将永久删除，Git 分支会保留。"
                  : "This permanently deletes the directory and local edits. The Git branch is kept."
                : zh
                  ? "将永久删除下列目录及其内容，包括未跟踪的文件。"
                  : "These directories and their contents, including untracked files, will be permanently deleted."}
            </p>
            {removing ? (
              <Warnings entry={review.entry} zh={zh} />
            ) : (
              <ul className="max-h-[32dvh] divide-y divide-[var(--border-subtle)] overflow-auto rounded-lg border border-[var(--border-subtle)]">
                {review.entry.artifacts.map((a) => (
                  <li
                    key={a.relPath}
                    className="flex justify-between gap-3 px-3 py-2"
                  >
                    <code className="min-w-0 whitespace-pre-wrap break-all">
                      {a.relPath}/
                    </code>
                    <span className="shrink-0 tabular-nums text-[var(--text-muted)]">
                      {a.fileCount} {zh ? "个文件" : "files"} ·{" "}
                      {fmtBytes(a.bytes)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex flex-wrap justify-between gap-2">
              <Action
                type="button"
                autoFocus
                className={button}
                onClick={() => setReview(null)}
                disabled={busy}
              >
                <ArrowLeft size={14} />
                {zh ? "返回" : "Back"}
              </Action>
              <Action
                type="button"
                className={
                  danger +
                  " border border-[var(--accent-rose)]/30 bg-[var(--accent-rose)]/10"
                }
                disabled={busy || readOnly}
                onClick={() => void confirm()}
              >
                {busy ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Trash2 size={14} />
                )}
                {removing
                  ? zh
                    ? "确认移除"
                    : "Confirm removal"
                  : zh
                    ? "确认清理"
                    : "Confirm cleanup"}
              </Action>
            </div>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-[var(--text-secondary)]">
                <HardDrive aria-hidden size={16} />
                {busy ? (
                  <span role="status">
                    {zh ? "正在检查工作树…" : "Checking worktrees…"}
                  </span>
                ) : reports.length > 0 ? (
                  <>
                    <span>
                      {zh ? "已用 " : "Used "}
                      <strong className="font-medium text-[var(--text-primary)]">
                        {fmtBytes(total)}
                      </strong>
                    </span>
                    <span aria-hidden>·</span>
                    <span>
                      {zh ? "预计可清理 " : "Reclaimable "}
                      <strong className="font-medium text-[var(--accent-emerald)]">
                        {fmtBytes(available)}
                      </strong>
                    </span>
                  </>
                ) : null}
              </div>
              <Action
                type="button"
                disabled={busy}
                className={button}
                onClick={() => void scan()}
              >
                <RefreshCw size={14} className={busy ? "animate-spin" : ""} />
                {zh ? "刷新" : "Refresh"}
              </Action>
            </div>
            {error ? (
              <div
                role="alert"
                className="break-words leading-5 text-[var(--accent-rose)]"
              >
                {error}
              </div>
            ) : null}
            {!busy && !error && !items.length ? (
              <p className="py-8 text-center text-[var(--text-muted)]">
                {zh ? "没有可检查的工作树" : "No worktrees to check"}
              </p>
            ) : null}
            {reports.map((r) => {
              const name = repos.find((repo) => repo.id === r.repoId)?.name;
              if (!r.entries.length) return null;
              return (
                <section key={r.repoId} className="space-y-1.5">
                  {name && (
                    <h2 className="flex items-center gap-2 font-semibold text-[var(--text-secondary)]">
                      <FolderGit2 size={15} />
                      <span className="truncate">{name}</span>
                    </h2>
                  )}
                  <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)]">
                    {r.entries.map((entry) => (
                      <div
                        key={entry.worktreeId}
                        data-testid={"cleanup-" + entry.worktreeId}
                        className="space-y-1.5 px-3 py-2.5"
                      >
                        <div className="flex items-center gap-2">
                          <GitBranch
                            size={14}
                            className="shrink-0 text-[var(--text-muted)]"
                          />
                          <span className="min-w-0 break-all text-[13px] font-medium">
                            {entry.branch || entry.name}
                          </span>
                          {entry.isMain && (
                            <span className="rounded-md bg-[var(--bg-elevated)] px-1.5 text-[11px] text-[var(--text-secondary)]">
                              {zh ? "主工作树" : "Primary"}
                            </span>
                          )}
                          <span className="ml-auto shrink-0 tabular-nums">
                            {fmtBytes(entry.totalBytes)}
                          </span>
                        </div>
                        <p className="break-all font-mono text-[11px] text-[var(--text-muted)]">
                          {entry.path}
                        </p>
                        {!!entry.skippedSharedDirs.length && (
                          <p className="break-all text-[var(--text-secondary)]">
                            {zh ? "保留共享目录 " : "Shared directories kept "}
                            {entry.skippedSharedDirs.join(", ")}
                          </p>
                        )}
                        <Warnings entry={entry} zh={zh} />
                        {!entry.revision ? (
                          <p className="text-[var(--text-secondary)]">
                            {zh
                              ? "升级主机后可安全确认清理。"
                              : "Update the host to review cleanup safely."}
                          </p>
                        ) : null}
                        {!readOnly && entry.revision && (
                          <div className="flex flex-wrap justify-end gap-1.5 empty:hidden">
                            {entry.canPruneArtifacts && (
                              <Action
                                type="button"
                                className={button + " bg-[var(--bg-canvas)]"}
                                onClick={() =>
                                  setReview({ entry, mode: "prune_artifacts" })
                                }
                              >
                                <Archive size={14} />
                                {zh ? "清理构建目录" : "Prune artifacts"} ·{" "}
                                {fmtBytes(entry.artifactBytes)}
                              </Action>
                            )}
                            {!entry.isMain &&
                              entry.exists &&
                              !entry.holds.some(
                                (h) => h.severity === "hard",
                              ) && (
                                <Action
                                  type="button"
                                  className={danger}
                                  onClick={() =>
                                    setReview({
                                      entry,
                                      mode: "remove_worktree",
                                    })
                                  }
                                >
                                  <Trash2 size={14} />
                                  {zh ? "移除工作树" : "Remove worktree"}
                                </Action>
                              )}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
              );
            })}
          </>
        )}
      </div>
    </Modal>
  );
}
