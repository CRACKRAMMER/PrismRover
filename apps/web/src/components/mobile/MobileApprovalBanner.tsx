import { useState } from "react";
import { Action } from "@/components/ui/Controls";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CloudOff,
  Mic,
  MicOff,
  Send,
  X,
} from "lucide-react";
import { scopeOf, useDocuments } from "@/store/documents";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  onresult:
    | ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void)
    | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

export function MobileApprovalBanner() {
  const t = useT();
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const permissions = useWorkbenchStore((s) => s.permissions);
  const questions = useWorkbenchStore((s) => s.questions);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const resolvePermission = useWorkbenchStore((s) => s.resolvePermission);
  const nodeId = useWorkbenchStore((s) => s.activeNodeId);
  const host = useWorkbenchStore(
    (s) => s.nodes.find((n) => n.id === nodeId)?.name,
  );
  const threads = useWorkbenchStore((s) => s.threads);
  const repos = useWorkbenchStore((s) => s.repos);
  const trees = useWorkbenchStore((s) => s.worktrees);
  const [expanded, expand] = useState("");
  const [selected, select] = useState("");
  const [busy, setBusy] = useState("");
  const [queueOpen, toggleQueue] = useState(false);
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const connectionPhase = useWorkbenchStore((s) => s.connectionState.phase);
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const thread = useWorkbenchStore(
    (s) => s.mobileTab === "chat" && s.activeThreadId,
  );
  const scope = useWorkbenchStore(scopeOf);
  const inDocument = useDocuments((s) =>
    s.tabs.some((tab) => tab.scope === scope && tab.id === s.active),
  );

  const offlineQueue = useV2Store((s) => s.offlineQueue);
  const enqueueOffline = useV2Store((s) => s.enqueueOffline);
  const flushOfflineQueue = useV2Store((s) => s.flushOfflineQueue);
  const [listening, setListening] = useState(false);

  const pending = [...permissions, ...questions].filter(
    (p) => p.status === "pending" && (inDocument || p.threadId !== thread),
  );
  pending.sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
  const first = pending.find((p) => p.id === selected) ?? pending[0];
  const origin = threads.find((t) => t.id === first?.threadId);
  const project = trees.find((t) => t.id === origin?.worktreeId);
  const details =
    first && "actionKind" in first
      ? [first.description, first.command, first.filePath, first.diffPreview]
          .filter(Boolean)
          .join("\n")
      : "";
  const decide = async (decision: "allow_once" | "deny") => {
    if (busy || viewOnly || !first || connectionPhase !== "open") return;
    setBusy(first.id);
    try {
      await resolvePermission(first.id, decision);
    } finally {
      setBusy("");
    }
  };

  const startVoiceToTask = () => {
    const win = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionLike;
      webkitSpeechRecognition?: new () => SpeechRecognitionLike;
    };
    const Ctor = win.SpeechRecognition ?? win.webkitSpeechRecognition;
    if (!Ctor) {
      useWorkbenchStore
        .getState()
        .showToast(
          zh
            ? "请使用系统键盘麦克风输入语音任务"
            : "Use your device keyboard mic for voice-to-task",
          "info",
        );
      return;
    }
    const worktreeId = threads.find((t) => t.id === activeThreadId)?.worktreeId;
    if (!activeThreadId || !nodeId || !worktreeId || listening) return;
    const rec = new Ctor();
    rec.lang = zh ? "zh-CN" : "en-US";
    rec.interimResults = false;
    setListening(true);
    rec.onresult = (ev) => {
      const transcript = ev.results?.[0]?.[0]?.transcript?.trim();
      if (!transcript) return;
      const id = enqueueOffline({
        nodeId,
        worktreeId,
        threadId: activeThreadId,
        mode: "execute",
        kind: "prompt",
        text: transcript,
      });
      if (connectionPhase === "open") void flushOfflineQueue(id);
    };
    rec.onerror = () => setListening(false);
    rec.onend = () => setListening(false);
    rec.start();
  };

  if (!first && offlineQueue.length === 0) return null;
  const approval = first ? "actionKind" in first : false;

  return (
    <div className="flex shrink-0 flex-col md:hidden">
      {/* Offline Prompt / Comment Queue Banner */}
      {offlineQueue.length > 0 && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs">
          <button
            type="button"
            aria-expanded={queueOpen}
            onClick={() => toggleQueue(!queueOpen)}
            className="flex items-center gap-1.5 text-[var(--text-secondary)]"
          >
            <CloudOff className="h-3.5 w-3.5 text-[var(--accent-sky)]" />
            <span>
              {zh
                ? `离线队列中有 ${offlineQueue.length} 条任务等待发送`
                : `${offlineQueue.length} offline queued item(s)`}
            </span>
          </button>
          {connectionPhase === "open" && !viewOnly && (
            <Action
              type="button"
              onClick={() => void flushOfflineQueue()}
              className="inline-flex items-center gap-1 rounded-md bg-[var(--btn-primary-bg)] px-2 py-0.5 text-[11px] font-semibold text-[var(--btn-primary-fg)]"
            >
              <Send className="h-3 w-3" />
              <span>{zh ? "立即发送" : "Flush"}</span>
            </Action>
          )}
        </div>
      )}

      {/* Sticky Approval / Quick-Action Banner + Voice-to-Task */}
      {queueOpen &&
        offlineQueue.map((item) => (
          <div
            key={item.id}
            className="flex items-center gap-2 px-3 py-2 text-xs"
          >
            <span className="min-w-0 flex-1 truncate">
              {item.nodeId ?? (zh ? "来源未知" : "Unknown host")} · {item.text}
            </span>
            <Action
              onClick={() => void navigator.clipboard.writeText(item.text)}
            >
              {zh ? "复制" : "Copy"}
            </Action>
            <Action
              onClick={() => useV2Store.getState().removeOfflineItem(item.id)}
            >
              {zh ? "撤回" : "Withdraw"}
            </Action>
          </div>
        ))}
      {first && (
        <div className="flex min-h-11 items-center gap-2 border-b border-[var(--accent-amber)]/35 bg-[var(--accent-amber)]/10 px-3 py-2">
          <Action
            type="button"
            onClick={() => void selectThread(first.threadId)}
            className="flex min-w-0 flex-1 items-center gap-2 text-left"
          >
            <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--accent-amber)]" />
            <span className="min-w-0 flex-1">
              <span className="block text-xs font-semibold">
                {approval ? t("dock.approval") : t("dock.question")} ·{" "}
                {pending.length}
                <span className="block truncate font-normal">
                  {[
                    host,
                    repos.find((r) => r.id === project?.repoId)?.name,
                    project?.branch,
                    origin?.title,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </span>
              <span className="block truncate text-xs text-[var(--text-secondary)]">
                {approval
                  ? ("command" in first && first.command) || first.title
                  : first.title ||
                    ("questions" in first ? first.questions[0]?.prompt : "")}
              </span>
            </span>
          </Action>
          {pending.length > 1 && (
            <Action
              onClick={() =>
                select(
                  pending[(pending.indexOf(first) + 1) % pending.length].id,
                )
              }
            >
              {zh ? "下一项" : "Next"}
            </Action>
          )}
          {approval &&
          !viewOnly &&
          expanded !== first.id &&
          !(
            "actionKind" in first &&
            first.actionKind === "other" &&
            first.toolName === "read_file" &&
            !first.diffPreview &&
            !first.command
          ) ? (
            <Action onClick={() => expand(first.id)}>
              {zh ? "查看详情" : "Review"}
            </Action>
          ) : approval && !viewOnly ? (
            <div className="flex shrink-0 items-center gap-1">
              <Action
                type="button"
                aria-label={zh ? "放行一次" : "Allow once"}
                disabled={!!busy || connectionPhase !== "open"}
                onClick={() => void decide("allow_once")}
                className="inline-flex h-8 items-center gap-1 rounded-lg bg-[var(--accent-emerald)] px-2 text-xs font-semibold text-white"
              >
                <Check className="h-3.5 w-3.5" />
                <span>{zh ? "放行" : "Allow"}</span>
              </Action>
              <Action
                type="button"
                aria-label={zh ? "拒绝" : "Deny"}
                disabled={!!busy || connectionPhase !== "open"}
                onClick={() => void decide("deny")}
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--accent-rose)]/40 bg-[var(--accent-rose)]/15 text-[var(--accent-rose)]"
              >
                <X className="h-3.5 w-3.5" />
              </Action>
            </div>
          ) : (
            <Action
              type="button"
              onClick={() => void selectThread(first.threadId)}
              className="inline-flex shrink-0 items-center gap-1 text-xs"
            >
              <span>{t("mobile.jump")}</span>
              <ArrowRight className="h-4 w-4 shrink-0" />
            </Action>
          )}
          {!viewOnly && activeThreadId && (
            <Action
              type="button"
              aria-label={zh ? "语音下达任务" : "Voice to task"}
              onClick={startVoiceToTask}
              className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border ${
                listening
                  ? "border-[var(--accent-rose)] bg-[var(--accent-rose)]/20 text-[var(--accent-rose)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
              }`}
            >
              {listening ? (
                <MicOff className="h-3.5 w-3.5" />
              ) : (
                <Mic className="h-3.5 w-3.5" />
              )}
            </Action>
          )}
        </div>
      )}
      {first && expanded === first.id && (
        <div className="max-h-40 overflow-auto border-b px-3 py-2 text-xs">
          <pre className="whitespace-pre-wrap break-all">
            {first.title}
            {"\n"}
            {details}
          </pre>
          <Action onClick={() => expand("")}>{zh ? "收起" : "Collapse"}</Action>
        </div>
      )}
    </div>
  );
}
