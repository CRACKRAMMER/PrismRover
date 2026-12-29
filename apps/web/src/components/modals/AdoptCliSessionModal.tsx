import { useEffect, useRef, useState } from "react";
import {
  Download,
  FolderGit2,
  Loader2,
  MessageSquare,
  RefreshCw,
  Search,
} from "lucide-react";
import type { ExternalCliSessionSummary } from "@prism-rover/protocol";
import { Action, Field, Choice } from "@/components/ui/Controls";
import { Modal } from "@/components/ui/Modal";
import { ProviderBadge } from "@/components/ui/Badges";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

import { importDestinations } from "./cliHistory.logic";
import "./vaultSearch.css";
import "./cliHistory.css";

export function AdoptCliSessionModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const node = useWorkbenchStore((s) => s.activeNodeId);
  const owner = useWorkbenchStore((s) => s.canManageAgents && s.access==="control");
  if (!open || !owner) return null;
  return <AdoptCliSessionBody key={node} onClose={onClose} />;
}

function AdoptCliSessionBody({ onClose }: { onClose: () => void }) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const transport = useWorkbenchStore((s) => s.transport);
  const worktrees = useWorkbenchStore((s) => s.worktrees);
  const activeWorktreeId = useWorkbenchStore((s) => s.activeWorktreeId);
  const refreshAll = useWorkbenchStore((s) => s.refreshAll);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const showToast = useWorkbenchStore((s) => s.showToast);

  const repos = useWorkbenchStore((s) => s.repos);
  const canImport = useWorkbenchStore((s) => s.access === "control");
  const [target, setTarget] = useState(activeWorktreeId ?? "");
  const candidates = importDestinations(repos, worktrees);
  const activeWorktree = candidates.find((w) => w.id === target);
  const [sessions, setSessions] = useState<ExternalCliSessionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [adoptingId, setAdoptingId] = useState("");
  const [providerFilter, setProviderFilter] = useState("");
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState("");
  const [reload, setReload] = useState(0);
  const [selection, setSelection] = useState("");
  const scope = JSON.stringify([
    target,
    activeWorktree?.path,
    providerFilter,
    reload,
  ]);
  const [requested, setRequested] = useState<{
    scope: string;
    cursor: string;
  }>();
  const [next, setNext] = useState("");
  const [skipped, setSkipped] = useState(0);
  const [limited, setLimited] = useState(false);
  const cursor = requested?.scope === scope ? requested.cursor : undefined;
  const mounted = useRef(false);
  const t = (zhText: string, en: string) => (zh ? zhText : en);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let current = true;
    setLoading(true);
    setError("");
    setConfirm("");
    if (!cursor) {
      setRequested(undefined);
      setSessions([]);
      setNext("");
      setLimited(false);
      setSkipped(0);
    }
    void transport
      .call("session.listExternal", {
        worktreePath: activeWorktree?.path,
        provider: providerFilter || undefined,
        limit: 50,
        cursor,
      })
      .then(
        (value) => {
          if (!current) return;
          setSelection(scope);
          setSessions((old) =>
            cursor ? [...old, ...value.sessions] : value.sessions,
          );
          setNext(value.nextCursor ?? "");
          setLimited(value.catalogLimited ?? false);
          setSkipped((old) => (cursor ? old : 0) + (value.skipped ?? 0));
        },
        (err) => {
          if (!current) return;
          setNext("");
          const reason = err instanceof Error ? err.message : String(err);
          if (cursor) {
            setSessions([]);
            setSelection("");
            setError(
              zh
                ? "无法继续读取记录，请刷新后重新选择。"
                : "History may have changed. Refresh to load the list again.",
            );
          } else {
            setError(reason);
          }
        },
      )
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [scope, transport, activeWorktree?.path, providerFilter, cursor]);

  const handleAdopt = async (
    s: ExternalCliSessionSummary,
    mode: "copy" | "resume",
  ) => {
    const here = () =>
      mounted.current && useWorkbenchStore.getState().transport === transport;
    if (
      !canImport ||
      loading ||
      adoptingId ||
      scope !== selection ||
      !activeWorktree ||
      !s.revision ||
      !here()
    )
      return;
    setAdoptingId(s.filePath);
    setConfirm("");
    setError("");
    try {
      const res = await transport.call("session.adoptExternal", {
        provider: s.provider,
        externalSessionId: s.externalSessionId,
        filePath: s.filePath,
        worktreeId: activeWorktree.id,
        expectedRevision: s.revision,
        mode,
      });
      if (!here()) return;
      await refreshAll();
      if (!here()) return;
      await selectThread(res.thread.id);
      if (!here()) return;
      showToast(
        t(
          "已导入 " + res.importedMessages + " 条消息",
          "Imported " + res.importedMessages + " messages",
        ),
        "success",
      );
      onClose();
    } catch (err) {
      if (!here()) return;
      const message = err instanceof Error ? err.message : String(err);
      setError(
        /transcript changed|refresh the CLI/i.test(message)
          ? t(
              "原会话已更新或不可用，请刷新后重新选择。",
              "The source changed or is unavailable. Refresh and select it again.",
            )
          : /already open/i.test(message)
            ? t(
                "此原生会话已打开，可改为导入副本。",
                "This session is already open. Import a copy instead.",
              )
            : message,
      );
    } finally {
      if (here()) setAdoptingId("");
    }
  };

  const filtered = (scope === selection ? sessions : []).filter((s) => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return [
      s.title,
      s.cwd ?? "",
      s.model ?? "",
      s.externalSessionId,
      s.provider,
    ]
      .join(" ")
      .toLowerCase()
      .includes(q);
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={t("导入本机 CLI 会话", "Import local CLI history")}
      subtitle={t(
        "副本独立保存。只有原工作区能续接同一条 CLI 会话。",
        "Copies have independent history. Only the original workspace can continue the same CLI session.",
      )}
      maxWidthClass="max-w-[680px]"
    >
      <div className="history-search cli-history">
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0">{t("导入到", "Import into")}</span>
          <Choice
            aria-label={t("目标工作区", "Target workspace")}
            className="min-w-0 flex-1"
            disabled={!!adoptingId}
            title={activeWorktree?.path}
            value={activeWorktree?.id ?? ""}
            onChange={(e) => setTarget(e.target.value)}
          >
            <option value="">{t("选择工作区", "Select a workspace")}</option>
            {candidates.map((w) => (
              <option key={w.id} value={w.id}>
                {w.label}
              </option>
            ))}
          </Choice>
        </div>
        {!canImport && (
          <p role="status">
            {t(
              "联系主机授权控制后方可导入。",
              "Control access is required to import.",
            )}
          </p>
        )}
        {error && (
          <p role="alert" className="text-[var(--accent-rose)]">
            {error}
          </p>
        )}
        <div className="history-field">
          <Search size={16} aria-hidden />
          <Field
            type="search"
            value={query}
            aria-label={t("筛选历史", "Filter history")}
            onChange={(e) => {
              setQuery(e.target.value);
              setConfirm("");
            }}
            placeholder={t(
              "按标题、目录或模型筛选…",
              "Filter by title, folder, or model…",
            )}
          />
        </div>
        <div className="history-scopes">
          <div role="group" aria-label={t("来源", "Source")}>
            {[
              { id: "", label: zh ? "全部" : "All" },
              { id: "codex", label: "Codex" },
              { id: "claude_code", label: "Claude Code" },
            ].map((opt) => (
              <Action
                key={opt.id || "all"}
                type="button"
                aria-pressed={providerFilter === opt.id}
                disabled={!!adoptingId}
                onClick={() => setProviderFilter(opt.id)}
              >
                {opt.label}
              </Action>
            ))}
          </div>
          <Action
            type="button"
            disabled={loading || !!adoptingId}
            onClick={() => setReload((n) => n + 1)}
            aria-label={t("刷新", "Refresh")}
            className="history-refresh"
          >
            <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
            <span>{zh ? "刷新" : "Refresh"}</span>
          </Action>
        </div>

        <div className="cli-rows">
          {loading && sessions.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-10 text-[var(--text-muted)]">
              <Loader2 size={15} className="animate-spin" />
              <span>
                {zh
                  ? "正在扫描本机 CLI 会话…"
                  : "Scanning local CLI transcripts…"}
              </span>
            </div>
          ) : !filtered.length && error ? null : filtered.length === 0 ? (
            <div className="py-10 text-center text-[var(--text-muted)]">
              {query.trim()
                ? t(
                    "没有匹配的历史记录，试试其他关键词。",
                    "No history matches. Try a different filter.",
                  )
                : t(
                    "未找到可导入的本机 CLI 会话。",
                    "No local CLI history found.",
                  )}
            </div>
          ) : (
            filtered.map((s) => (
              <div
                key={`${s.provider}:${s.externalSessionId}:${s.filePath}`}
                className="cli-row"
              >
                <div className="cli-record">
                  <div className="cli-meta">
                    <ProviderBadge provider={s.provider} />
                    {s.model && (
                      <span className="truncate" title={s.model}>
                        {s.model}
                      </span>
                    )}
                    {s.matchedWorktree && (
                      <span className="cli-match">
                        {t("当前工作区", "This workspace")}
                      </span>
                    )}
                  </div>
                  <strong>{s.title}</strong>
                  <div className="cli-meta">
                    <span>
                      <MessageSquare size={13} />
                      {s.messageCount} {t("条消息", "messages")}
                    </span>
                    <time dateTime={s.updatedAt}>
                      {new Date(s.updatedAt).toLocaleString(
                        zh ? "zh-CN" : "en",
                        { dateStyle: "medium", timeStyle: "short" },
                      )}
                    </time>
                  </div>
                  {s.cwd && s.cwd !== activeWorktree?.path && (
                    <div className="cli-path" title={s.cwd}>
                      <FolderGit2 size={14} />
                      <bdi>{s.cwd}</bdi>
                    </div>
                  )}
                </div>
                <div className="cli-actions">
                  {s.canResume && (
                    <Action
                      type="button"
                      disabled={
                        !canImport ||
                        loading ||
                        !!adoptingId ||
                        !activeWorktree ||
                        !s.revision
                      }
                      aria-expanded={confirm === s.filePath}
                      onClick={() =>
                        setConfirm(confirm === s.filePath ? "" : s.filePath)
                      }
                    >
                      {t("续接原会话", "Continue original")}
                    </Action>
                  )}
                  <Action
                    type="button"
                    disabled={
                      !canImport ||
                      loading ||
                      !!adoptingId ||
                      !activeWorktree ||
                      !s.revision
                    }
                    onClick={() => void handleAdopt(s, "copy")}
                    className="cli-copy"
                  >
                    {adoptingId === s.filePath ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : (
                      <Download size={14} />
                    )}
                    {t("导入副本", "Import copy")}
                  </Action>
                </div>
                {(s.truncated || !s.revision) && (
                  <p className="w-full text-[var(--text-secondary)]">
                    {!s.revision
                      ? t(
                          "请先升级主机后刷新。",
                          "Update the host and refresh first.",
                        )
                      : t(
                          "内容已截取，仅导入近期可读文本，最多 200 条。",
                          "Partial history. Only recent readable text will be imported, up to 200 messages.",
                        )}
                  </p>
                )}
                {confirm === s.filePath && (
                  <div
                    role="group"
                    className="flex w-full flex-wrap items-center gap-2 border-t border-[var(--border-subtle)] pt-2"
                  >
                    <p className="grow">
                      {t(
                        "后续消息会写入原生 CLI 会话，请先确认该会话已停止运行。",
                        "Future messages will use the original CLI session. Make sure it is no longer running.",
                      )}
                    </p>
                    <Action type="button" onClick={() => setConfirm("")}>
                      {t("取消", "Cancel")}
                    </Action>
                    <Action
                      type="button"
                      disabled={
                        !canImport || loading || !!adoptingId || !activeWorktree
                      }
                      onClick={() => void handleAdopt(s, "resume")}
                    >
                      {t("确认续接", "Confirm continuation")}
                    </Action>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
        {scope === selection && (next || limited || skipped > 0) && (
          <div className="cli-footer" role="status">
            <span>
              {t(
                "已加载 " + sessions.length + " 条",
                "Loaded " + sessions.length,
              )}
              {skipped > 0 &&
                t(
                  "，跳过 " + skipped + " 份无法读取的记录",
                  " · " + skipped + " unreadable or empty",
                )}
              {limited &&
                !next &&
                t(
                  "。每种助手最多显示最近 250 份记录。",
                  " · Up to 250 recent files per assistant.",
                )}
            </span>
            {next && (
              <Action
                type="button"
                disabled={loading || !!adoptingId}
                onClick={() => setRequested({ scope, cursor: next })}
              >
                {loading
                  ? t("正在读取…", "Loading…")
                  : t("加载更早的会话", "Load older sessions")}
              </Action>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
