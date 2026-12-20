import { Action, Field } from "@/components/ui/Controls";
import { useEffect, useState, type KeyboardEvent } from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  HelpCircle,
  Send,
  ShieldAlert,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import type {
  PermissionRequest,
  QuestionRequest,
  Thread,
} from "@prism-rover/protocol";
import { ToolSourceBadge } from "@/components/ui/Badges";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

// Only handle shortcuts while focus is inside this particular request.
// Other controls, dialogs and editors keep their own keyboard behavior.
function handlesShortcut(e: KeyboardEvent<HTMLDivElement>) {
  return (
    !e.defaultPrevented &&
    !e.repeat &&
    !e.nativeEvent.isComposing &&
    e.keyCode !== 229 &&
    !e.metaKey &&
    !e.ctrlKey &&
    !e.altKey &&
    !e.shiftKey &&
    e.currentTarget.contains(e.target as Node) &&
    !(e.target as HTMLElement).closest(
      "input,textarea,select,[contenteditable],fieldset:disabled",
    )
  );
}

function ApprovalSheet({
  permissions,
  onJumpOther,
  otherThreadPerm,
}: {
  permissions: PermissionRequest[];
  otherThreadPerm?: PermissionRequest;
  onJumpOther?: (threadId: string) => void;
}) {
  const t = useT();
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const resolvePermission = useWorkbenchStore((s) => s.resolvePermission);
  const [idx, setIdx] = useState(0);
  const [denying, setDenying] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  const safeIdx = Math.min(idx, Math.max(0, permissions.length - 1));
  const current = permissions[safeIdx];

  useEffect(() => {
    setDenying(false);
    setReason("");
  }, [current?.id]);

  const act = async (decision: "allow_once" | "allow_always" | "deny") => {
    if (!current || busy) return;
    setBusy(true);
    try {
      await resolvePermission(
        current.id,
        decision,
        decision === "deny" ? reason.trim() || undefined : undefined,
      );
      setDenying(false);
      setReason("");
    } finally {
      setBusy(false);
    }
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!current || busy || denying || !handlesShortcut(e)) return;
    const key = e.key.toLowerCase();
    if ((current.single&&key==="a")||!["y", "a", "n"].includes(key)) return;
    e.preventDefault();
    if (key === "n") setDenying(true);
    else void act(key === "y" ? "allow_once" : "allow_always");
  };

  if (!current && otherThreadPerm) {
    return (
      <div className="prism-bottom-sheet mx-auto mb-2 hidden w-full max-w-3xl md:flex items-center justify-between gap-2 rounded-2xl px-3.5 py-2.5 text-[12px]">
        <div className="flex min-w-0 items-center gap-2">
          <ShieldAlert className="h-4 w-4 shrink-0 text-[var(--accent-amber)]" />
          <span className="truncate text-[var(--text-primary)]">
            {t("dock.approval")}: {otherThreadPerm.title}
          </span>
        </div>
        <Action
          type="button"
          onClick={() => onJumpOther?.(otherThreadPerm.threadId)}
          className="prism-focus shrink-0 rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--btn-primary-fg)] hover:opacity-90"
        >
          {t("mobile.jump")}
        </Action>
      </div>
    );
  }

  if (!current) return null;

  return (
    <div
      role="region"
      tabIndex={0}
      onKeyDown={onKey}
      key={current.id}
      aria-label={t("dock.approval")}
      className="prism-bottom-sheet request-sheet mx-auto w-full max-w-3xl rounded-2xl"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-4 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <ShieldAlert className="h-4 w-4 shrink-0 text-[var(--accent-amber)]" />
          <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">
            {t("dock.approval")}
          </span>
          <ToolSourceBadge source={current.source} />
          <span className="font-mono-num rounded bg-[var(--bg-surface)] px-1.5 py-px text-[10px] text-[var(--text-muted)]">
            {current.actionKind}
          </span>
        </div>

        {permissions.length > 1 && (
          <div className="font-mono-num flex shrink-0 items-center gap-1 text-[11px] text-[var(--text-secondary)]">
            <Action
              type="button"
              aria-label={zh ? "上一项审批" : "Previous approval"}
              disabled={busy || safeIdx === 0}
              onClick={() => setIdx((i) => Math.max(0, i - 1))}
              className="rounded p-0.5 hover:bg-[var(--bg-hover)] disabled:opacity-30"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </Action>
            <span>
              {safeIdx + 1} / {permissions.length}
            </span>
            <Action
              type="button"
              aria-label={zh ? "下一项审批" : "Next approval"}
              disabled={busy || safeIdx >= permissions.length - 1}
              onClick={() =>
                setIdx((i) => Math.min(permissions.length - 1, i + 1))
              }
              className="rounded p-0.5 hover:bg-[var(--bg-hover)] disabled:opacity-30"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </Action>
          </div>
        )}
      </div>

      {/* Body */}
      <div className="space-y-2.5 px-4 py-3">
        <p className="text-[13px] font-medium text-[var(--text-primary)]">
          {current.title}
        </p>
        {current.description && current.description !== current.title && (
          <p className="whitespace-pre-wrap text-[12.5px] text-[var(--text-secondary)]">
            {current.description}
          </p>
        )}
        {(current.toolName || current.filePath) && (
          <code className="block text-xs whitespace-pre-wrap">
            {[current.toolName, current.filePath].filter(Boolean).join(" · ")}
          </code>
        )}

        {current.command && (
          <div className="font-mono-num flex items-center gap-2 overflow-x-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-code)] px-3 py-2 text-[12px] text-[var(--text-primary)]">
            <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--accent-amber)]" />
            <span className="select-all whitespace-pre-wrap">
              $ {current.command}
            </span>
          </div>
        )}

        {current.diffPreview && (
          <pre className="font-mono-num max-h-36 overflow-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-code)] p-2.5 text-[11px] text-[var(--text-secondary)]">
            {current.diffPreview}
          </pre>
        )}

        {denying ? (
          <div className="flex flex-col gap-2 sm:flex-row">
            <Field
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") void act("deny");
                if (e.key === "Escape") setDenying(false);
              }}
              placeholder={t("timeline.denyReasonPlaceholder")}
              autoFocus
              className="prism-focus flex-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
            />
            <div className="flex shrink-0 items-center gap-1.5">
              <Action
                type="button"
                disabled={busy}
                onClick={() => void act("deny")}
                className="prism-focus rounded-xl bg-[var(--accent-rose)] px-3 py-1.5 text-[12px] font-medium text-white hover:opacity-90 disabled:opacity-50"
              >
                {t("timeline.confirmDeny")}
              </Action>
              <Action
                type="button"
                onClick={() => setDenying(false)}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                {t("modal.cancel")}
              </Action>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <Action
                type="button"
                disabled={busy}
                onClick={() => void act("allow_once")}
                className="prism-focus inline-flex items-center gap-1.5 rounded-xl bg-[var(--btn-primary-bg)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--btn-primary-fg)] hover:opacity-90 disabled:opacity-50"
              >
                <Check className="h-3.5 w-3.5" />
                <span>{t("timeline.allowOnce")}</span>
                <kbd className="font-mono-num ml-1 hidden rounded bg-white/15 px-1 text-[10px] sm:inline">
                  Y
                </kbd>
              </Action>
              <Action
                type="button"
                hidden={current.single}
                disabled={busy||current.single}
                onClick={() => void act("allow_always")}
                className="prism-focus inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
              >
                <span>{current.toolName?.includes(".")?(zh?"本会话允许":"Allow in this chat"):t("timeline.allowAlways")}</span>
                <kbd className="font-mono-num hidden rounded border border-[var(--border-subtle)] px-1 text-[10px] text-[var(--text-muted)] sm:inline">
                  A
                </kbd>
              </Action>
            </div>
            <Action
              type="button"
              disabled={busy}
              onClick={() => setDenying(true)}
              className="prism-focus inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-rose)] hover:bg-[var(--accent-rose)]/10 disabled:opacity-50"
            >
              <X className="h-3.5 w-3.5" />
              <span>{t("timeline.deny")}</span>
              <kbd className="font-mono-num hidden text-[10px] opacity-70 sm:inline">
                N
              </kbd>
            </Action>
          </div>
        )}
      </div>
    </div>
  );
}

function QuestionSheet({ question }: { question: QuestionRequest }) {
  const t = useT();
  const cancelTurn=useWorkbenchStore(s=>s.cancelTurn);
  const answerQuestion = useWorkbenchStore((s) => s.answerQuestion);
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [customOpen, setCustomOpen] = useState<Record<string, boolean>>({});
  const [customText, setCustomText] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const primaryQ = question.questions[0];

  const toggleOption = (qId: string, label: string, multi: boolean) => {
    if (!multi) {
      setCustomOpen((prev) => ({ ...prev, [qId]: false }));
      setCustomText((prev) => ({ ...prev, [qId]: "" }));
    }
    if (!multi && question.questions.length === 1) {
      // Single-question single-select submits immediately with snappy Codex feel.
      setSelected({ [qId]: [label] });
      void submitWith({ [qId]: [label] });
      return;
    }
    setSelected((prev) => {
      const cur = prev[qId] ?? [];
      if (multi) {
        return {
          ...prev,
          [qId]: cur.includes(label)
            ? cur.filter((x) => x !== label)
            : [...cur, label],
        };
      }
      return { ...prev, [qId]: [label] };
    });
  };

  const submitWith = async (override?: Record<string, string[]>) => {
    if (busy) return;
    const payload: Record<string, string[]> = { ...(override ?? selected) };
    if (!override) {
      for (const item of question.questions) {
        const extra = customText[item.id]?.trim();
        if (extra) {
          const cur = payload[item.id] ?? [];
          payload[item.id] = item.multiSelect ? [...cur, extra] : [extra];
        }
      }
    }
    if (!question.questions.every((q) => payload[q.id]?.length)) return;
    setBusy(true);
    try {
      await answerQuestion(question.id, payload, false);
    } finally {
      setBusy(false);
    }
  };

  const dismiss = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await answerQuestion(question.id, {}, true);
    } finally {
      setBusy(false);
    }
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (busy || !handlesShortcut(e)) return;
    if (e.key === "Escape") {
      e.preventDefault();
      void dismiss();
      return;
    }
    if (question.questions.length !== 1 || !/^[1-9]$/.test(e.key)) return;
    const option = primaryQ.options[Number(e.key) - 1];
    if (option) {
      e.preventDefault();
      toggleOption(primaryQ.id, option.label, primaryQ.multiSelect);
    }
  };

  const complete = question.questions.every(
    (q) => selected[q.id]?.length || customText[q.id]?.trim(),
  );
  const isGrill = question.source === "grill_me";

  return (
    <div
      role="region"
      tabIndex={0}
      onKeyDown={onKey}
      key={question.id}
      aria-label={isGrill ? t("dock.grillMe") : t("dock.question")}
      className="prism-bottom-sheet request-sheet mx-auto w-full max-w-3xl rounded-2xl"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-4 py-2.5">
        <div className="flex items-center gap-2">
          {isGrill ? (
            <Sparkles className="h-4 w-4 text-[var(--accent-violet)]" />
          ) : (
            <HelpCircle className="h-4 w-4 text-[var(--accent-sky)]" />
          )}
          <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">
            {question.title ||
              (isGrill ? t("dock.grillMe") : t("dock.question"))}
          </span>
          {question.totalSteps ? (
            <span className="font-mono-num rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-px text-[10px] text-[var(--text-secondary)]">
              {question.stepIndex} / {question.totalSteps}
            </span>
          ) : null}
        </div>
        <Action type="button" className="ml-auto mr-2 text-xs text-[var(--accent-rose)]" onClick={()=>void cancelTurn().catch(e=>useWorkbenchStore.getState().showToast(String(e),"error"))}>{t("composer.stop")}</Action>
        <Action
          type="button"
          disabled={busy}
          onClick={() => void dismiss()}
          className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <span>{t("dock.skip")}</span>
          <kbd className="font-mono-num hidden text-[10px] sm:inline">Esc</kbd>
        </Action>
      </div>

      {/* Question Items */}
      <div className="space-y-3.5 px-4 py-3">
        {question.questions.map((item) => {
          const picked = selected[item.id] ?? [];
          const showCustom = customOpen[item.id] ?? false;
          return (
            <div key={item.id} className="space-y-2">
              <div>
                <div className="text-[13.5px] font-medium text-[var(--text-primary)]">
                  {item.prompt}
                </div>
                {item.context && (
                  <p className="mt-0.5 text-[12px] text-[var(--text-secondary)]">
                    {item.context}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                {item.options.map((opt, idx) => {
                  const active = picked.includes(opt.label);
                  // Keep the original answer value. Only the badge should say “Recommended”.
                  const label = opt.recommended
                    ? opt.label.replace(/\s*[（(]\s*(?:推荐|recommended)\s*[)）]\s*$/i, "") || opt.label
                    : opt.label;
                  return (
                    <Action
                      key={opt.id}
                      type="button"
                      disabled={busy}
                      aria-pressed={active}
                      onClick={() =>
                        toggleOption(item.id, opt.label, item.multiSelect)
                      }
                      className={`prism-focus flex w-full items-start gap-2.5 rounded-xl border px-3 py-2 text-left transition-colors ${
                        active
                          ? "border-[var(--accent-sky)] bg-[var(--accent-sky)]/10 text-[var(--text-primary)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
                      }`}
                    >
                      <span className="font-mono-num mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[10.5px] font-medium text-[var(--text-secondary)]">
                        {active ? (
                          <Check className="h-3 w-3 text-[var(--accent-sky)]" />
                        ) : (
                          idx + 1
                        )}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5 text-[12.5px] font-medium">
                          <span>{label}</span>
                          {opt.recommended && (
                            <span className="rounded-full bg-[var(--accent-sky)]/15 px-1.5 py-px text-[10px] font-semibold text-[var(--accent-sky)]">
                              {t("dock.recommended")}
                            </span>
                          )}
                        </div>
                        {opt.description && (
                          <div className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
                            {opt.description}
                          </div>
                        )}
                      </div>
                    </Action>
                  );
                })}

                {/* Built-in "Other / Custom reply" row */}
                {item.allowCustom !== false && (
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2">
                    {showCustom ? (
                      <div className="flex items-center gap-2">
                        <Field
                          type="text"
                          aria-label={item.prompt}
                          value={customText[item.id] ?? ""}
                          onChange={(e) =>
                            setCustomText((prev) => ({
                              ...prev,
                              [item.id]: e.target.value,
                            }))
                          }
                          onKeyDown={(e) => {
                            if (
                              e.key === "Enter" &&
                              !e.nativeEvent.isComposing &&
                              e.keyCode !== 229
                            )
                              void submitWith();
                          }}
                          placeholder={t("dock.customPlaceholder")}
                          autoFocus
                          className="min-w-0 flex-1 bg-transparent text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                        />
                        <Action
                          type="button"
                          disabled={
                            busy ||
                            !complete ||
                            !(customText[item.id] ?? "").trim()
                          }
                          onClick={() => void submitWith()}
                          className="prism-focus inline-flex items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--btn-primary-fg)] disabled:opacity-40"
                        >
                          <Send className="h-3 w-3" />
                          <span>{t("dock.submitAnswer")}</span>
                        </Action>
                      </div>
                    ) : (
                      <Action
                        type="button"
                        onClick={() => {
                          if (!item.multiSelect)
                            setSelected((prev) => ({ ...prev, [item.id]: [] }));
                          setCustomOpen((prev) => ({
                            ...prev,
                            [item.id]: true,
                          }));
                        }}
                        className="flex w-full items-center gap-2 text-left text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        <span className="font-mono-num flex h-5 w-5 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[10.5px]">
                          +
                        </span>
                        <span>{t("dock.otherOption")}</span>
                      </Action>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Footer Submit (shown for multi-select or multi-question batches) */}
      {(question.questions.length > 1 || primaryQ?.multiSelect) && (
        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-4 py-2">
          <Action
            type="button"
            disabled={busy || !complete}
            onClick={() => void submitWith()}
            className="prism-focus inline-flex items-center gap-1.5 rounded-xl bg-[var(--btn-primary-bg)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--btn-primary-fg)] hover:opacity-90 disabled:opacity-40"
          >
            <Send className="h-3 w-3" />
            <span>{t("dock.submitAnswer")}</span>
          </Action>
        </div>
      )}
    </div>
  );
}

export function BottomInteractionDock({ thread }: { thread: Thread }) {
  const permissions = useWorkbenchStore((s) => s.permissions);
  const questions = useWorkbenchStore((s) => s.questions);
  const selectThread = useWorkbenchStore((s) => s.selectThread);

  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const threadPerms = permissions.filter(
    (p) => p.status === "pending" && p.threadId === thread.id,
  );
  const otherPerm = permissions.find(
    (p) => p.status === "pending" && p.threadId !== thread.id,
  );
  const threadQuestion = questions.find(
    (q) => q.status === "pending" && q.threadId === thread.id,
  );

  if (threadPerms.length > 0) {
    return (
      <fieldset className="request-dock" disabled={viewOnly}>
        <ApprovalSheet permissions={threadPerms} />
      </fieldset>
    );
  }
  if (threadQuestion) {
    return (
      <fieldset className="request-dock" disabled={viewOnly}>
        <QuestionSheet key={threadQuestion.id} question={threadQuestion} />
      </fieldset>
    );
  }
  if (otherPerm) {
    return (
      <ApprovalSheet
        permissions={[]}
        otherThreadPerm={otherPerm}
        onJumpOther={(tid) => void selectThread(tid)}
      />
    );
  }
  return null;
}
