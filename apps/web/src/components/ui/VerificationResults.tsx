import type { ThreadEvent, VerificationReport } from "@prism-rover/protocol";
import { CheckCircle2, CircleAlert, Pencil } from "lucide-react";
import { Action } from "./Controls";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";

export function VerificationResults({
  report,
}: {
  report: VerificationReport;
}) {
  const zh = store((s) => s.locale === "zh");
  const failed = report.checks.filter((c) => !c.passed).length;
  return (
    <details className="group mx-2 my-1 max-h-[34vh] shrink-0 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)]">
      <summary className="cursor-pointer select-none px-3 py-2">
        <span className="inline-flex max-w-full flex-wrap items-center gap-2 align-middle">
          {report.passed ? (
            <CheckCircle2 size={14} className="text-[var(--accent-emerald)]" />
          ) : (
            <CircleAlert size={14} className="text-[var(--accent-rose)]" />
          )}
          {report.passed
            ? zh
              ? "验证通过"
              : "Checks passed"
            : zh
              ? "验证失败"
              : "Verification failed"}
          <span className="text-[var(--text-secondary)]">
            {report.checks.length - failed}/{report.checks.length}
          </span>
          {report.autoFixRound > 0 && (
            <span className="text-[var(--text-secondary)]">
              {zh ? "自动修复" : "Auto-fix"} {report.autoFixRound}
            </span>
          )}
          <time
            dateTime={report.createdAt}
            className="text-[var(--text-muted)]"
            title={report.createdAt}
          >
            {new Date(report.createdAt).toLocaleTimeString()}
          </time>
        </span>
      </summary>
      {report.checks.map((c, i) => (
        <div
          key={i}
          className="border-t border-[var(--border-subtle)] px-3 py-2"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-1">
            <span
              className={
                c.passed
                  ? "break-all text-[var(--accent-emerald)]"
                  : "break-all text-[var(--accent-rose)]"
              }
            >
              {c.passed ? "✓" : "✗"} {c.name || "#" + (i + 1)}
            </span>
            <span className="font-mono text-[var(--text-secondary)]">
              {c.durationMs} ms · {zh ? "退出码" : "exit"} {c.exitCode}
            </span>
          </div>
          <pre
            dir="ltr"
            className="mt-1 select-text whitespace-pre-wrap break-all rounded-md bg-[var(--bg-canvas)] p-2 font-mono text-[11.5px]"
          >
            {c.command}
            {c.outputTail ? "\n" + c.outputTail : ""}
          </pre>
        </div>
      ))}
    </details>
  );
}

export function VerificationFailure({
  event,
}: {
  event: ThreadEvent<"verification_failed">;
}) {
  const zh = store((s) => s.locale === "zh");
  const canEdit = store(
    (s) =>
      s.activeThreadId === event.threadId &&
      s.access === "control" &&
      s.threads.some(
        (t) =>
          t.id === event.threadId &&
          t.turnCount === event.turn &&
          !["working", "blocked"].includes(t.status),
      ),
  );
  const { report, suggestedPrompt } = event.payload;
  return (
    <div data-event-id={event.id}>
      <VerificationResults report={report} />
      {canEdit && suggestedPrompt && (
        <Action
          type="button"
          className="mx-2 inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          onClick={() => {
            const current = store.getState();
            if (
              current.activeThreadId !== event.threadId ||
              current.access !== "control"
            )
              return;
            // Keep the previous draft restorable, exactly like editing a sent prompt.
            store.setState({
              editRequest: {
                threadId: event.threadId,
                event: {
                  ...event,
                  kind: "user_message",
                  payload: { text: suggestedPrompt, mode: "execute" },
                },
              },
            });
          }}
        >
          <Pencil size={13} />
          {zh ? "编辑修复请求" : "Edit fix request"}
        </Action>
      )}
    </div>
  );
}
