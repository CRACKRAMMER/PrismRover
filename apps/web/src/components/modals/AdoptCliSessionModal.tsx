import { useCallback, useEffect, useState } from "react";
import {
  Download,
  FolderGit2,
  Loader2,
  MessageSquare,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { Dialog } from "@crackrammer/prism-design-react";
import type { ExternalCliSessionSummary } from "@prism-rover/protocol";
import { Action, Field } from "@/components/ui/Controls";
import { ProviderBadge } from "@/components/ui/Badges";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

export function AdoptCliSessionModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const transport = useWorkbenchStore((s) => s.transport);
  const worktrees = useWorkbenchStore((s) => s.worktrees);
  const activeWorktreeId = useWorkbenchStore((s) => s.activeWorktreeId);
  const refreshAll = useWorkbenchStore((s) => s.refreshAll);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const showToast = useWorkbenchStore((s) => s.showToast);

  const activeWorktree =
    worktrees.find((w) => w.id === activeWorktreeId) ?? worktrees[0];

  const [sessions, setSessions] = useState<ExternalCliSessionSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [adoptingId, setAdoptingId] = useState<string | null>(null);
  const [providerFilter, setProviderFilter] = useState<string>("");
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await transport.call("session.listExternal", {
        worktreePath: activeWorktree?.path,
        provider: providerFilter || undefined,
        limit: 50,
      });
      setSessions(res.sessions ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [transport, activeWorktree?.path, providerFilter]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const handleAdopt = async (s: ExternalCliSessionSummary) => {
    if (!activeWorktree) {
      showToast(
        zh ? "请先打开一个项目工作区再导入会话" : "Open a workspace first to adopt a session",
        "error",
      );
      return;
    }
    setAdoptingId(s.externalSessionId);
    try {
      const res = await transport.call("session.adoptExternal", {
        provider: s.provider,
        externalSessionId: s.externalSessionId,
        filePath: s.filePath,
        worktreeId: activeWorktree.id,
        title: s.title,
      });
      await refreshAll();
      await selectThread(res.thread.id);
      showToast(
        zh
          ? `已收编本机 ${s.provider} 会话（导入 ${res.importedMessages} 条消息）`
          : `Adopted local ${s.provider} session (${res.importedMessages} messages)`,
        "success",
      );
      onClose();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setAdoptingId(null);
    }
  };

  const filtered = sessions.filter((s) => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return [s.title, s.cwd ?? "", s.model ?? "", s.externalSessionId, s.provider]
      .join(" ")
      .toLowerCase()
      .includes(q);
  });

  if (!open) return null;

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Dialog.Content
        className="prism-modal flex max-h-[82vh] w-[min(680px,94vw)] flex-col overflow-hidden p-0"
        aria-label={zh ? "导入本机 CLI 会话" : "Adopt Local CLI Session"}
      >
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3">
          <div className="space-y-0.5">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
              <Download size={15} className="text-[var(--accent-sky)]" />
              <span>
                {zh
                  ? "收编本机 CLI 历史会话 (Adopt)"
                  : "Adopt Local CLI Sessions"}
              </span>
            </h2>
            <p className="text-[11px] text-[var(--text-muted)]">
              {zh
                ? "扫描本机 ~/.codex/sessions 与 ~/.claude/projects，一键转为结构化原生会话并保留续接 ID。"
                : "Scan ~/.codex/sessions and ~/.claude/projects to import local CLI transcripts into native PrismRover chat."}
            </p>
          </div>
          <Action
            type="button"
            onClick={onClose}
            aria-label={zh ? "关闭" : "Close"}
            className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
          >
            <X size={16} />
          </Action>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5 text-xs">
          <div className="flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
            {[
              { id: "", label: zh ? "全部" : "All" },
              { id: "codex", label: "Codex" },
              { id: "claude_code", label: "Claude Code" },
            ].map((opt) => (
              <Action
                key={opt.id || "all"}
                type="button"
                onClick={() => setProviderFilter(opt.id)}
                className={`rounded-md px-2 py-1 text-[11px] font-medium ${
                  providerFilter === opt.id
                    ? "bg-[var(--btn-primary-bg)] text-[var(--btn-primary-fg)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                }`}
              >
                {opt.label}
              </Action>
            ))}
          </div>
          <div className="flex min-w-[180px] flex-1 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1">
            <Search size={13} className="text-[var(--text-muted)]" />
            <Field
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={zh ? "按标题、目录或模型筛选…" : "Filter by title, cwd, model…"}
              className="w-full bg-transparent text-[11.5px] focus:outline-none"
            />
          </div>
          <Action
            type="button"
            disabled={loading}
            onClick={() => void load()}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
            <span>{zh ? "刷新" : "Refresh"}</span>
          </Action>
        </div>

        <div className="flex-1 space-y-2 overflow-y-auto p-4 text-xs">
          {error && (
            <div className="rounded-lg border border-[var(--accent-rose)]/40 bg-[var(--accent-rose)]/10 p-3 text-[var(--accent-rose)]">
              {error}
            </div>
          )}
          {loading && sessions.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-10 text-[var(--text-muted)]">
              <Loader2 size={15} className="animate-spin" />
              <span>{zh ? "正在扫描本机 CLI 会话…" : "Scanning local CLI transcripts…"}</span>
            </div>
          ) : filtered.length === 0 ? (
            <div className="py-10 text-center text-[var(--text-muted)]">
              {zh
                ? "未在本机 ~/.codex/sessions 或 ~/.claude/projects 中发现可导入的会话。"
                : "No adoptable transcripts found in ~/.codex/sessions or ~/.claude/projects."}
            </div>
          ) : (
            filtered.map((s) => (
              <div
                key={`${s.provider}:${s.externalSessionId}:${s.filePath}`}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 hover:border-[var(--border-strong)]"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <ProviderBadge provider={s.provider} />
                    {s.matchedWorktree && (
                      <span className="rounded bg-[var(--accent-emerald)]/15 px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-emerald)]">
                        {zh ? "匹配当前目录" : "Matches workspace"}
                      </span>
                    )}
                    <strong className="truncate text-[12.5px] text-[var(--text-primary)]">
                      {s.title}
                    </strong>
                  </div>
                  <div className="font-mono-num flex flex-wrap items-center gap-2 text-[10.5px] text-[var(--text-muted)]">
                    <span className="inline-flex items-center gap-1">
                      <MessageSquare size={11} />
                      {s.messageCount} {zh ? "条消息" : "msgs"}
                    </span>
                    {s.model && <span>· {s.model}</span>}
                    {s.cwd && (
                      <span className="inline-flex max-w-[260px] items-center gap-1 truncate" title={s.cwd}>
                        <FolderGit2 size={11} className="shrink-0" />
                        <span className="truncate">{s.cwd}</span>
                      </span>
                    )}
                    <span>· {new Date(s.updatedAt).toLocaleString()}</span>
                  </div>
                </div>
                <Action
                  type="button"
                  disabled={!!adoptingId || !activeWorktree}
                  onClick={() => void handleAdopt(s)}
                  className="prism-focus inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[var(--btn-primary-bg)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--btn-primary-fg)] disabled:opacity-45"
                >
                  {adoptingId === s.externalSessionId ? (
                    <Loader2 size={12.5} className="animate-spin" />
                  ) : (
                    <Download size={12.5} />
                  )}
                  <span>{zh ? "导入会话" : "Adopt"}</span>
                </Action>
              </div>
            ))
          )}
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}
