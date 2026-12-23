import { useEffect, useRef, useState } from "react";
import {
  ArrowUp,
  Loader2,
  MessageSquareDashed,
  PanelRight,
  Square,
  X,
} from "lucide-react";
import type { Thread } from "@prism-rover/protocol";
import { Action, Field } from "@/components/ui/Controls";
import { Reply } from "./ChatParts";
import { useBtwQuickAsk } from "@/store/btwQuickAsk";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

/**
 * Ephemeral floating `/btw` quick-ask card mounted directly above the Composer.
 * Answers side questions without polluting the main thread context; `Esc` closes it,
 * and "Pin to right" promotes it into the right-pane Side Chat tab for deeper follow-ups.
 */
export function BtwQuickAskCard({ thread }: { thread: Thread }) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const transport = useWorkbenchStore((s) => s.transport);
  const threads = useWorkbenchStore((s) => s.threads);
  const threadEvents = useWorkbenchStore((s) => s.threadEvents);
  const streamingDeltas = useWorkbenchStore((s) => s.streamingDeltas);
  const loadThread = useWorkbenchStore((s) => s.loadThread);

  const open = useBtwQuickAsk((s) => s.open);
  const parentThreadId = useBtwQuickAsk((s) => s.parentThreadId);
  const sideThreadId = useBtwQuickAsk((s) => s.sideThreadId);
  const quote = useBtwQuickAsk((s) => s.quote);
  const sending = useBtwQuickAsk((s) => s.sending);
  const error = useBtwQuickAsk((s) => s.error);
  const ask = useBtwQuickAsk((s) => s.ask);
  const pinToRightPane = useBtwQuickAsk((s) => s.pinToRightPane);
  const dismiss = useBtwQuickAsk((s) => s.dismiss);

  const [followUp, setFollowUp] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const visible = open && parentThreadId === thread.id;
  const sideThread = sideThreadId
    ? threads.find((t) => t.id === sideThreadId)
    : undefined;
  const events = sideThreadId ? (threadEvents[sideThreadId] ?? []) : [];
  const liveDelta = sideThreadId
    ? Object.values(streamingDeltas[sideThreadId] ?? {}).join("")
    : "";
  const isWorking =
    sending ||
    sideThread?.status === "working" ||
    sideThread?.status === "blocked";

  useEffect(() => {
    if (visible && sideThreadId && !threadEvents[sideThreadId]) {
      void loadThread(sideThreadId);
    }
  }, [visible, sideThreadId, threadEvents, loadThread]);

  useEffect(() => {
    if (!visible) return;
    if (!sideThreadId) {
      inputRef.current?.focus();
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        dismiss();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [visible, sideThreadId, dismiss]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [events.length, liveDelta]);

  if (!visible) return null;

  const visibleMessages = events.filter(
    (e) => e.kind === "user_message" || e.kind === "assistant_message",
  );

  const submitFollowUp = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = followUp.trim();
    if (!q || isWorking || viewOnly) return;
    setFollowUp("");
    await ask(thread.id, q);
  };

  const stopSide = async () => {
    if (!sideThreadId) return;
    try {
      await transport.call("thread.cancel", { threadId: sideThreadId });
    } catch {
      /* ignore */
    }
  };

  return (
    <div className="px-3.5 pb-1.5 sm:px-6">
      <section
        aria-label={zh ? "/btw 浮层快问" : "/btw quick ask"}
        className="mx-auto max-w-[760px] overflow-hidden rounded-xl border border-[var(--accent-sky)]/35 bg-[var(--bg-surface)] shadow-md"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/80 px-3 py-1.5 text-[11.5px]">
          <div className="flex min-w-0 items-center gap-1.5">
            <MessageSquareDashed className="h-3.5 w-3.5 shrink-0 text-[var(--accent-sky)]" />
            <span className="font-mono-num font-semibold text-[var(--text-primary)]">
              /btw
            </span>
            <span className="truncate text-[var(--text-muted)]">
              {zh
                ? "浮层快问 · 不污染主线程上下文"
                : "Ephemeral side question · isolated from main context"}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {sideThreadId && (
              <Action
                type="button"
                onClick={pinToRightPane}
                title={
                  zh
                    ? "固定到右侧分栏继续多轮讨论"
                    : "Pin to right-pane Side Chat tab"
                }
                className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-[10.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <PanelRight className="h-3 w-3" />
                <span>{zh ? "固定到右侧" : "Pin right"}</span>
              </Action>
            )}
            <Action
              type="button"
              onClick={dismiss}
              title={zh ? "关闭 (Esc)" : "Dismiss (Esc)"}
              aria-label={zh ? "关闭快问" : "Dismiss quick ask"}
              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </Action>
          </div>
        </div>

        {/* Quoted snippet when triggered from assistant text */}
        {quote && (
          <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-3 py-1.5 text-[11px] text-[var(--text-secondary)]">
            <span className="line-clamp-2 italic">“{quote}”</span>
          </div>
        )}

        {/* Messages / Live Answer */}
        {(visibleMessages.length > 0 || liveDelta || isWorking || error) && (
          <div
            ref={scrollRef}
            className="max-h-[260px] space-y-2.5 overflow-y-auto px-3 py-2.5 text-[12.5px]"
          >
            {visibleMessages.map((ev) => {
              if (ev.kind === "user_message") {
                const text = String(
                  (ev.payload as { text?: string }).text ?? "",
                );
                return (
                  <div key={ev.id} className="flex justify-end">
                    <div className="max-w-[85%] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]">
                      {text}
                    </div>
                  </div>
                );
              }
              const text = String((ev.payload as { text?: string }).text ?? "");
              return (
                <div key={ev.id} className="text-[var(--text-primary)]">
                  <Reply text={text} worktreeId={thread.worktreeId} />
                </div>
              );
            })}
            {liveDelta && (
              <div className="text-[var(--text-primary)]">
                <Reply text={liveDelta} worktreeId={thread.worktreeId} />
              </div>
            )}
            {isWorking && !liveDelta && (
              <div className="flex items-center gap-1.5 text-[11.5px] text-[var(--text-muted)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent-sky)]" />
                <span>{zh ? "正在思考…" : "Thinking…"}</span>
              </div>
            )}
            {error && (
              <p className="text-[11.5px] text-[var(--accent-rose)]">{error}</p>
            )}
          </div>
        )}

        {/* Compact Follow-up Input */}
        <form
          onSubmit={(e) => void submitFollowUp(e)}
          className="flex items-center gap-1.5 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-2.5 py-1.5"
        >
          <Field
            ref={inputRef}
            value={followUp}
            onChange={(e) => setFollowUp(e.target.value)}
            disabled={viewOnly}
            placeholder={
              sideThreadId
                ? zh
                  ? "继续追问… (Esc 关闭)"
                  : "Ask a follow-up… (Esc to close)"
                : zh
                  ? "输入顺便想问的问题，不干扰主对话… (Esc 关闭)"
                  : "Ask a quick side question without interrupting the main chat… (Esc to close)"
            }
            className="h-7 flex-1 border-none bg-transparent text-[12px] shadow-none"
          />
          {isWorking ? (
            <Action
              type="button"
              onClick={() => void stopSide()}
              title={zh ? "停止" : "Stop"}
              className="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--accent-rose)]/15 text-[var(--accent-rose)]"
            >
              <Square className="h-3 w-3" />
            </Action>
          ) : (
            <Action
              type="submit"
              disabled={!followUp.trim() || viewOnly}
              title={zh ? "发送快问" : "Ask"}
              className="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--btn-primary-bg)] text-[var(--btn-primary-fg)] disabled:opacity-40"
            >
              <ArrowUp className="h-3.5 w-3.5" />
            </Action>
          )}
        </form>
      </section>
    </div>
  );
}
