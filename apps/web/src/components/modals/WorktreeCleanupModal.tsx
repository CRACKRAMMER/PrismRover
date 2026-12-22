import { useCallback, useEffect, useState } from "react";
import {
  HardDrive,
  Loader2,
  Lock,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import type { WorktreeSpaceEntry, WorktreeSpaceReport } from "@prism-rover/protocol";
import { Action } from "@/components/ui/Controls";
import { Modal } from "@/components/ui/Modal";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

function fmtBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KiB`;
  return `${bytes} B`;
}

export function WorktreeCleanupModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const readOnly = useWorkbenchStore((s) => s.access === "view");
  const showToast = useWorkbenchStore((s) => s.showToast);

  const [reports, setReports] = useState<WorktreeSpaceReport[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const scan = useCallback(async () => {
    setLoading(true);
    try {
      const res = await useWorkbenchStore
        .getState()
        .transport.call("worktree.spaceAnalysis", undefined);
      setReports(res.reports ?? []);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    if (open) void scan();
  }, [open, scan]);

  const execute = async (
    entry: WorktreeSpaceEntry,
    mode: "prune_artifacts" | "remove_worktree",
    ackSoftHolds = false,
  ) => {
    if (readOnly) return;
    setBusyId(entry.worktreeId);
    try {
      const acknowledgedHolds = ackSoftHolds
        ? entry.holds.filter((h) => h.severity === "soft").map((h) => h.code)
        : [];
      const res = await useWorkbenchStore
        .getState()
        .transport.call("worktree.cleanupExecute", {
          worktreeId: entry.worktreeId,
          mode,
          acknowledgedHolds,
        });
      showToast(
        zh
          ? `已回收 ${fmtBytes(res.reclaimedBytes)}（${mode === "prune_artifacts" ? "构建缓存" : "Worktree"}）`
          : `Reclaimed ${fmtBytes(res.reclaimedBytes)}`,
        "success",
      );
      await scan();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusyId(null);
    }
  };

  if (!open) return null;

  const totalBytes = reports.reduce((s, r) => s + r.totalBytes, 0);
  const totalReclaimable = reports.reduce((s, r) => s + r.totalReclaimableBytes, 0);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={zh ? "Worktree 磁盘空间分析与安全持锁清理" : "Worktree Space Analysis & Safe Cleanup"}
      subtitle={
        zh
          ? "自动跳过 prover.yaml 共享依赖软链（sharedDirectories），并对脏文件/未合入分支/活跃会话施加 Fail-Closed 安全锁。"
          : "Skips sharedDirectories symlinks and enforces Fail-Closed safety holds for dirty files, unmerged branches, and active sessions."
      }
    >
      <div className="space-y-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3">
          <div className="flex items-center gap-2 font-mono-num">
            <HardDrive size={14} className="text-[var(--accent-sky)]" />
            <span>
              {zh ? "总占用" : "Total"}: <strong>{fmtBytes(totalBytes)}</strong>
            </span>
            <span>·</span>
            <span className="text-[var(--accent-emerald)]">
              {zh ? "可安全回收" : "Reclaimable"}: <strong>{fmtBytes(totalReclaimable)}</strong>
            </span>
          </div>
          <Action
            type="button"
            disabled={loading}
            onClick={() => void scan()}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px]"
          >
            {loading ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
            <span>{zh ? "重新扫描" : "Rescan"}</span>
          </Action>
        </div>

        <div className="max-h-[55vh] space-y-2.5 overflow-y-auto pr-1">
          {reports.flatMap((rep) =>
            rep.entries.map((entry) => {
              const hasHard = entry.holds.some((h) => h.severity === "hard");
              const hasSoft = entry.holds.some((h) => h.severity === "soft");
              const busy = busyId === entry.worktreeId;
              return (
                <div
                  key={entry.worktreeId}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                        <span className="font-mono-num">{entry.branch || entry.name}</span>
                        {entry.isMain && (
                          <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-px text-[10px] text-[var(--text-muted)]">
                            main
                          </span>
                        )}
                      </div>
                      <div className="font-mono-num text-[10.5px] text-[var(--text-muted)]">
                        {entry.path}
                      </div>
                    </div>
                    <div className="font-mono-num text-right text-[11px]">
                      <div className="font-medium text-[var(--text-primary)]">
                        {fmtBytes(entry.totalBytes)}
                      </div>
                      <div className="text-[10.5px] text-[var(--accent-amber)]">
                        {zh ? "构建缓存" : "Artifacts"}: {fmtBytes(entry.artifactBytes)}
                      </div>
                    </div>
                  </div>

                  {entry.skippedSharedDirs.length > 0 && (
                    <div className="font-mono-num text-[10.5px] text-[var(--accent-emerald)]">
                      {zh ? "已保护共享依赖软链: " : "Protected sharedDirectories: "}
                      {entry.skippedSharedDirs.join(", ")}
                    </div>
                  )}

                  {entry.holds.length > 0 && (
                    <div className="space-y-1">
                      {entry.holds.map((h) => (
                        <div
                          key={h.code}
                          className={`flex items-center gap-1.5 rounded px-2 py-1 text-[11px] ${
                            h.severity === "hard"
                              ? "bg-[var(--accent-rose)]/10 text-[var(--accent-rose)]"
                              : "bg-[var(--accent-amber)]/10 text-[var(--accent-amber)]"
                          }`}
                        >
                          {h.severity === "hard" ? <Lock size={11.5} /> : <ShieldAlert size={11.5} />}
                          <span>{h.message}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                    {entry.canPruneArtifacts && (
                      <Action
                        type="button"
                        disabled={busy || readOnly}
                        onClick={() => void execute(entry, "prune_artifacts", false)}
                        className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                      >
                        {zh
                          ? `清理构建缓存 (${fmtBytes(entry.artifactBytes)})`
                          : `Prune artifacts (${fmtBytes(entry.artifactBytes)})`}
                      </Action>
                    )}
                    {!entry.isMain && !hasHard && (
                      <Action
                        type="button"
                        disabled={busy || readOnly}
                        onClick={() => void execute(entry, "remove_worktree", hasSoft)}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-rose)]/40 bg-[var(--accent-rose)]/10 px-2.5 py-1 text-[11px] text-[var(--accent-rose)] hover:bg-[var(--accent-rose)]/20 disabled:opacity-50"
                      >
                        <Trash2 size={11.5} />
                        <span>
                          {hasSoft
                            ? zh
                              ? "确认风险并移除 Worktree"
                              : "Acknowledge & remove"
                            : zh
                              ? "安全移除 Worktree"
                              : "Remove worktree"}
                        </span>
                      </Action>
                    )}
                  </div>
                </div>
              );
            }),
          )}
        </div>
      </div>
    </Modal>
  );
}
