import { useCallback, useEffect, useState } from "react";
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Circle,
  Compass,
  Loader2,
  MessageSquare,
  RefreshCw,
  Send,
} from "lucide-react";
import type { ReviewTour } from "@prism-rover/protocol";
import { Action, Field } from "@/components/ui/Controls";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

export function ReviewTourView({
  worktreeId,
  threadId,
}: {
  worktreeId: string;
  threadId: string | null;
}) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const readOnly = useWorkbenchStore((s) => s.access === "view");
  const showToast = useWorkbenchStore((s) => s.showToast);

  const [tour, setTour] = useState<ReviewTour | null>(null);
  const [loading, setLoading] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);

  const loadTour = useCallback(async () => {
    if (!worktreeId) return;
    setLoading(true);
    try {
      const res = await useWorkbenchStore
        .getState()
        .transport.call("review.buildTour", { worktreeId, staged: false });
      setTour(res);
      setActiveIdx((prev) => Math.min(prev, Math.max(0, res.stops.length - 1)));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setLoading(false);
    }
  }, [worktreeId, showToast]);

  useEffect(() => {
    void loadTour();
  }, [loadTour]);

  const activeStop = tour?.stops[activeIdx];

  const toggleRead = async (stopId: string, nextRead: boolean) => {
    if (!tour || readOnly) return;
    try {
      await useWorkbenchStore.getState().transport.call("review.markStopRead", {
        tourKey: tour.tourKey,
        stopId,
        repoId: tour.repoId,
        worktreeId: tour.worktreeId,
        headSha: tour.headSha,
        read: nextRead,
      });
      setTour((prev) => {
        if (!prev) return prev;
        const stops = prev.stops.map((s) =>
          s.stopId === stopId ? { ...s, read: nextRead } : s,
        );
        return {
          ...prev,
          readCount: stops.filter((s) => s.read).length,
          stops,
        };
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const askStop = async () => {
    if (!threadId || !activeStop || !question.trim() || asking || readOnly) return;
    setAsking(true);
    try {
      await useWorkbenchStore.getState().transport.call("review.askStop", {
        threadId,
        stopId: activeStop.stopId,
        question: question.trim(),
      });
      setQuestion("");
      showToast(
        zh ? "已将该审阅站的追问发送给当前 Agent" : "Sent review stop question to Agent",
        "success",
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setAsking(false);
    }
  };

  if (loading && !tour) {
    return (
      <div className="flex items-center justify-center gap-2 py-12 text-xs text-[var(--text-muted)]">
        <Loader2 size={14} className="animate-spin" />
        <span>{zh ? "正在生成分站式代码导览…" : "Building guided review tour…"}</span>
      </div>
    );
  }

  if (!tour || tour.stops.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 py-12 text-center text-xs text-[var(--text-muted)]">
        <Compass size={18} />
        <span>{zh ? "当前工作区暂无可导览的未提交变更" : "No uncommitted changes for review tour"}</span>
        <Action
          type="button"
          onClick={() => void loadTour()}
          className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] text-[var(--text-primary)]"
        >
          {zh ? "刷新导览" : "Refresh tour"}
        </Action>
      </div>
    );
  }

  const riskBadge = (level: string) =>
    level === "high"
      ? "border-[var(--accent-rose)]/40 bg-[var(--accent-rose)]/10 text-[var(--accent-rose)]"
      : level === "medium"
        ? "border-[var(--accent-amber)]/40 bg-[var(--accent-amber)]/10 text-[var(--accent-amber)]"
        : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]";

  return (
    <div className="flex flex-1 flex-col overflow-hidden text-xs">
      {/* Progress & Stepper Rail */}
      <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/60 p-2.5 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
            <Compass size={13.5} className="text-[var(--accent-sky)]" />
            <span>
              {zh
                ? `导览进度 ${tour.readCount}/${tour.stops.length} 站`
                : `Tour ${tour.readCount}/${tour.stops.length} stops`}
            </span>
            <span className="font-mono-num text-[10.5px] text-[var(--text-muted)]">
              ({tour.totalFiles} files · +{tour.totalAdditions} -{tour.totalDeletions})
            </span>
          </div>
          <Action
            type="button"
            onClick={() => void loadTour()}
            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            title={zh ? "重新聚类导览" : "Rebuild tour"}
          >
            <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
          </Action>
        </div>

        <div className="flex gap-1.5 overflow-x-auto pb-0.5">
          {tour.stops.map((st, idx) => (
            <Action
              key={st.stopId}
              type="button"
              onClick={() => setActiveIdx(idx)}
              className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-1 text-[11px] transition-colors ${
                idx === activeIdx
                  ? "border-[var(--accent-sky)] bg-[var(--accent-sky)]/12 text-[var(--text-primary)] font-medium"
                  : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              {st.read ? (
                <CheckCircle2 size={11.5} className="text-[var(--accent-emerald)]" />
              ) : (
                <Circle size={11.5} className="text-[var(--text-muted)]" />
              )}
              <span>
                #{st.index} {st.title}
              </span>
            </Action>
          ))}
        </div>
      </div>

      {/* Active Stop Card */}
      {activeStop && (
        <div className="flex-1 overflow-y-auto p-3 space-y-3">
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="font-semibold text-[var(--text-primary)]">
                  #{activeStop.index} · {activeStop.title}
                </span>
                <span
                  className={`rounded border px-1.5 py-px text-[10px] uppercase ${riskBadge(activeStop.riskLevel)}`}
                >
                  {activeStop.riskLevel}
                </span>
              </div>
              <Action
                type="button"
                disabled={readOnly}
                onClick={() => void toggleRead(activeStop.stopId, !activeStop.read)}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] ${
                  activeStop.read
                    ? "border-[var(--accent-emerald)]/40 bg-[var(--accent-emerald)]/10 text-[var(--accent-emerald)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)]"
                }`}
              >
                <CheckCircle2 size={12} />
                <span>
                  {activeStop.read
                    ? zh
                      ? "已审阅"
                      : "Reviewed"
                    : zh
                      ? "标记本站已读"
                      : "Mark read"}
                </span>
              </Action>
            </div>
            <p className="text-[11.5px] text-[var(--text-secondary)]">{activeStop.summary}</p>
            <div className="flex flex-wrap gap-1">
              {activeStop.files.map((fp) => (
                <span
                  key={fp}
                  className="font-mono-num rounded bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)]"
                >
                  {fp}
                </span>
              ))}
            </div>
          </div>

          {activeStop.excerpts.map((ex) => (
            <div
              key={ex.path}
              className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]"
            >
              <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono-num text-[11px]">
                <span className="truncate font-medium text-[var(--text-primary)]">{ex.path}</span>
                <span className="shrink-0 text-[10.5px]">
                  <span className="text-[var(--accent-emerald)]">+{ex.additions}</span>{" "}
                  <span className="text-[var(--accent-rose)]">-{ex.deletions}</span>
                </span>
              </div>
              <pre className="overflow-x-auto p-2 font-mono-num text-[11px] leading-relaxed">
                {ex.lines.map((line, i) => {
                  const cls = line.startsWith("+")
                    ? "bg-[var(--accent-emerald)]/10 text-[var(--accent-emerald)]"
                    : line.startsWith("-")
                      ? "bg-[var(--accent-rose)]/10 text-[var(--accent-rose)]"
                      : "text-[var(--text-secondary)]";
                  return (
                    <div key={i} className={`px-1 ${cls}`}>
                      {line}
                    </div>
                  );
                })}
              </pre>
            </div>
          ))}
        </div>
      )}

      {/* Footer: Ask Agent about Stop + Prev/Next Navigation */}
      {activeStop && (
        <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/70 p-2.5 space-y-2">
          {threadId && !readOnly && (
            <div className="flex items-center gap-1.5">
              <MessageSquare size={13} className="shrink-0 text-[var(--text-muted)]" />
              <Field
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void askStop();
                  }
                }}
                placeholder={
                  zh
                    ? `就第 #${activeStop.index} 站向当前 Agent 追问…`
                    : `Ask Agent about Stop #${activeStop.index}…`
                }
                className="prism-focus flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
              />
              <Action
                type="button"
                disabled={asking || !question.trim()}
                onClick={() => void askStop()}
                className="inline-flex items-center gap-1 rounded-md bg-[var(--btn-primary-bg)] px-2.5 py-1.5 text-[11px] text-[var(--btn-primary-fg)] disabled:opacity-50"
              >
                <Send size={11.5} />
                <span>{zh ? "追问" : "Ask"}</span>
              </Action>
            </div>
          )}
          <div className="flex items-center justify-between">
            <Action
              type="button"
              disabled={activeIdx <= 0}
              onClick={() => setActiveIdx((i) => Math.max(0, i - 1))}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] disabled:opacity-40"
            >
              <ChevronLeft size={13} />
              <span>{zh ? "上一站" : "Previous"}</span>
            </Action>
            <span className="font-mono-num text-[11px] text-[var(--text-muted)]">
              {activeIdx + 1} / {tour.stops.length}
            </span>
            <Action
              type="button"
              disabled={activeIdx >= tour.stops.length - 1}
              onClick={() => setActiveIdx((i) => Math.min(tour.stops.length - 1, i + 1))}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] disabled:opacity-40"
            >
              <span>{zh ? "下一站" : "Next"}</span>
              <ChevronRight size={13} />
            </Action>
          </div>
        </div>
      )}
    </div>
  );
}
