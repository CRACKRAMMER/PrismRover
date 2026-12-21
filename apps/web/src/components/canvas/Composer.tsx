import { roleFor, RolePicker } from "../ui/RolePicker";
import { product } from "@/platform/workspaces";
import { useState, useEffect, useRef } from "react";
import { ArrowUp, LoaderCircle, Square, X, RefreshCw, CornerDownRight } from "lucide-react";
import type { Thread } from "@prism-rover/protocol";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useOutbox, editDesk } from "@/store/outbox";
import { threadDrafts } from "@/store/threadDrafts";
import { PromptInput } from "./PromptInput";
import {
  emptyMessage,
  type Message,
  newRef,
  restoreMessage,
} from "./PromptExtras";
import { useKeys } from "../modals/Shortcuts";
import { Action } from "../ui/Controls";
import { ModelPicker } from "../ui/ModelPicker";
import { PolicyPicker } from "../ui/PolicyPicker";
import { ContextMeter } from "../ui/ContextMeter";
import { PromptMode } from "../ui/PromptMode";
export function Composer({ thread }: { thread: Thread }) {
  const t = useT(),
    locale = useWorkbenchStore((s) => s.locale),
    zh = locale === "zh",
    viewOnly = useWorkbenchStore((s) => s.access === "view");
  const keys = useKeys();
  const queue = useWorkbenchStore((s) => s.desk?.sessions[thread.id]);
  const grants = useWorkbenchStore((s) =>
    s.threadEvents[thread.id]
      ?.findLast((e) => e.kind === "user_message")
      ?.payload.attachments?.some((a) => a.type === "grant"),
  );
  const delivery = useOutbox((s) => s.delivery);
  const refresh = useWorkbenchStore((s) => s.refreshAgentCommands);
  useEffect(() => {
    void refresh();
  }, [thread.id, thread.provider, refresh]);
  const cancelTurn = useWorkbenchStore((s) => s.cancelTurn);
  const agent = useWorkbenchStore((s) =>
    s.agents.find((a) => a.id === thread.provider),
  );
  const setThreadPolicy = useWorkbenchStore((s) => s.setThreadPolicy);
  const policyRestartBanner = useWorkbenchStore((s) => s.policyRestartBanner);
  const restartThreadRuntime = useWorkbenchStore((s) => s.restartThreadRuntime);
  const dismissPolicyRestart = useWorkbenchStore((s) => s.dismissPolicyRestart);
  const hasThreadPending = useWorkbenchStore(
    (s) =>
      s.permissions.some(
        (p) => p.status === "pending" && p.threadId === thread.id,
      ) ||
      s.questions.some(
        (q) => q.status === "pending" && q.threadId === thread.id,
      ),
  );
  const showError = useWorkbenchStore((s) => s.showToast);

  const host = useWorkbenchStore((s) => s.activeNodeId);
  const key = JSON.stringify([host, thread.id]);
  const [message, edit] = useState<Message>(
    () => threadDrafts.get(key) ?? emptyMessage,
  );
  const [mode, setMode] = useState<"plan" | "execute">(
    () => threadDrafts.get(key)?.mode ?? "execute",
  );
  const [sending, setSending] = useState(false);
  const request = useWorkbenchStore((s) => s.editRequest);
  const [previous, savePrevious] = useState<{
    message: Message;
    mode: "plan" | "execute";
  } | undefined>(() => threadDrafts.get(key)?.previous);
  const [revision, refreshEditor] = useState(0);
  useEffect(() => {
    if (!request || request.threadId !== thread.id || viewOnly || sending)
      return;
    const payload = request.event.payload;
    savePrevious((prev) => prev ?? { message, mode });
    edit(
      restoreMessage({
        text: payload.text,
        attachments: payload.attachments ?? [],
        grillMe:
          payload.grillMe ?? payload.text.includes(keys.workbench + "grill-me"),
      }),
    );
    setMode(payload.mode ?? "execute");
    refreshEditor((n) => n + 1);
    useWorkbenchStore.setState({ editRequest: undefined });
    if (hasThreadPending)
      showError(
        zh
          ? "处理当前提问或审批后可编辑"
          : "Edit after resolving the pending request",
        "info",
      );
  }, [request, thread.id, viewOnly, sending]);
  const restoreDraft = () => {
    if (!previous) return;
    edit(previous.message);
    setMode(previous.mode);
    savePrevious(undefined);
    refreshEditor((n) => n + 1);
  };
  const inFlight = useRef(false);
  const { text, attachments } = message;
  useEffect(() => {
    if (text || attachments.length || previous || mode === "plan")
      threadDrafts.set(key, { ...message, mode, previous });
    else threadDrafts.delete(key);
  }, [key, message, mode, text, attachments, previous]);
  const isWorking = thread.status === "working" || thread.status === "blocked";
  const pending = isWorking || !!queue?.queue.length;
  const canSend =
    !viewOnly &&
    !sending &&
    !hasThreadPending &&
    !!text.trim() &&
    !attachments.some((a) => a.type === "external" && !a.snippet);
  const submit = async (interrupt = false) => {
    if (!canSend || inFlight.current) return;
    const s = useWorkbenchStore.getState();
    if (s.activeNodeId !== host || s.activeThreadId !== thread.id) return;
    inFlight.current = true;
    setSending(true);
    const grillMe =
      message.grillMe ||
      text.trim().split(/\s+/)[0] === keys.workbench + "grill-me";
    const prompt = {
      threadId: thread.id,
      text: text.trim(),
      mode: grillMe ? ("plan" as const) : mode,
      attachments,
      grillMe,
    };
    try {
      const steer =
        delivery === "steer" &&
        thread.provider === "pi" &&
        !attachments.length &&
        !grillMe &&
        mode === "execute" &&
        !queue?.queue.length;
      const ok = pending
        ? await editDesk({
            action: interrupt ? "interrupt" : steer ? "steer" : "queue",
            threadId: thread.id,
            id: newRef(),
            prompt,
          })
        : await s.sendPrompt(prompt.text, prompt.mode, attachments, grillMe);
      if (ok) {
        if (
          pending &&
          !interrupt &&
          delivery === "steer" &&
          (!steer ||
            useWorkbenchStore.getState().desk?.sessions[thread.id]?.queue
              .length)
        )
          s.showToast(
            zh
              ? "当前助手不支持引导，消息已排队"
              : "Steering unavailable. Message queued.",
            "info",
          );
        if (previous) restoreDraft();
        else edit((m) => (m === message ? emptyMessage : m));
        if (!previous) setMode("execute");
      }
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  };
  const showRestartBanner = policyRestartBanner?.threadId === thread.id;

  // Keep draft state mounted while an approval or question occupies the dock.
  if (hasThreadPending) return null;

  return (
    <div className="compose-wrap relative px-3.5 pb-3 pt-1 sm:px-6">
      <div className="mx-auto max-w-[760px]">
        {/* Codex Restart & Resume Notice (only shown when switching CLI flags requires restart) */}
        {showRestartBanner && (
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--accent-amber)]/35 bg-[var(--accent-amber)]/10 px-3 py-2 text-[12px]">
            <span className="text-[var(--text-primary)]">
              {policyRestartBanner.reason}
            </span>
            <div className="flex items-center gap-1.5">
              <Action
                type="button"
                onClick={() => void restartThreadRuntime(thread.id)}
                className="prism-focus inline-flex items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--btn-primary-fg)]"
              >
                <RefreshCw className="h-3 w-3" />
                <span>{t("thread.policy.restartNow")}</span>
              </Action>
              <Action
                type="button"
                onClick={dismissPolicyRestart}
                className="rounded-lg px-2 py-1 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              >
                {t("thread.policy.dismissRestart")}
              </Action>
            </div>
          </div>
        )}

        {isWorking && grants && (
          <div className="queue-row">
            <span>
              {zh ? "本轮包含项目读取授权" : "This turn contains a read grant"}
            </span>
            <Action
              disabled={viewOnly}
              onClick={async () => {
                if (await editDesk({ action: "revoke", threadId: thread.id }))
                  showError(
                    zh ? "已撤销本轮读取权限" : "Read access revoked",
                    "success",
                  );
              }}
            >
              {zh ? "撤销授权" : "Revoke"}
            </Action>
          </div>
        )}
        {queue?.queue.map((q) => (
          <div className="queue-row" key={q.id}>
            <CornerDownRight size={14} />
            <span>{q.text.replace(/\[\[ref:[a-z0-9]+\]\]/g, "@")}</span>
            <Action
              disabled={q.sending || viewOnly}
              title={zh ? "撤回" : "Withdraw"}
              onClick={() =>
                void editDesk({
                  action: "withdraw",
                  threadId: thread.id,
                  id: q.id,
                })
              }
            >
              <X size={14} />
            </Action>
          </div>
        ))}
        {queue?.paused && (
          <Action
            disabled={viewOnly}
            onClick={() =>
              void editDesk({ action: "resume", threadId: thread.id })
            }
          >
            {zh ? "使用当前助手继续队列" : "Resume queue with current agent"}
          </Action>
        )}
        {previous && (
          <div className="edit-notice">
            <span>
              {zh
                ? "重新编辑 · 将作为新消息发送"
                : "Editing · sends a new message"}
            </span>
            <Action type="button" onClick={restoreDraft} disabled={sending}>
              {zh ? "取消编辑" : "Cancel edit"}
            </Action>
          </div>
        )}
        <div className="prompt-box">
          <PromptMode
            disabled={viewOnly}
            plan={mode === "plan"}
            onChange={(v) => setMode(v ? "plan" : "execute")}
          />
          <PromptInput
            key={revision}
            autoFocus={revision > 0}
            value={message}
            onChange={edit}
            plan={mode === "plan"}
            toggle={() => setMode((m) => (m === "plan" ? "execute" : "plan"))}
            submit={() => void submit()}
            disabled={viewOnly || sending}
            worktree={thread.worktreeId}
            provider={thread.provider}
            threadId={thread.id}
          >
            <div
              className="compose-tools"
              key={hasThreadPending || viewOnly ? "blocked" : "active"}
            >
              {roleFor(thread.roleId)?.readOnly || agent?.readOnly ? (
                <span className="text-xs text-[var(--text-muted)]">
                  {locale === "zh" ? "只读模式" : "Read-only"}
                </span>
              ) : agent?.supportsPolicy === false ? (
                <span className="text-xs text-[var(--text-muted)]">
                  {locale === "zh"
                    ? "助手管理权限"
                    : "Agent-managed permissions"}
                </span>
              ) : (
                <PolicyPicker
                  key={thread.id}
                  localActions={(product.localActionAgents as string[]).includes(thread.roleId||thread.provider)}
                  value={thread.policy}
                  disabled={viewOnly || sending || hasThreadPending}
                  onChange={(v) => void setThreadPolicy(thread.id, v)}
                />
              )}
              <RolePicker value={thread.roleId} disabled={viewOnly || sending || pending || hasThreadPending || agent?.roleAccess==="full"}
              onChange={id=>void useWorkbenchStore.getState().handoffThread(thread.id,thread.provider,thread.model,undefined,thread.profileId,thread.reasoningEffort,id)}/>
            </div>
            <div className="compose-model">
              <ContextMeter
                thread={thread}
                model={thread.model}
                profileId={thread.profileId}
              />
              <ModelPicker allowFull={thread.policy==="turbo" && !roleFor(thread.roleId)?.readOnly}
                key={thread.id}
                provider={thread.provider}
                threadId={thread.id}
                value={thread}
                disabled={viewOnly || sending}
                locked={
                  pending || hasThreadPending || thread.status === "blocked"
                }
                apply={(provider, v) =>
                  useWorkbenchStore
                    .getState()
                    .handoffThread(
                      thread.id,
                      provider,
                      v.model,
                      undefined,
                      v.profileId ??
                        (provider === thread.provider && provider !== "api"
                          ? thread.profileId
                          : undefined),
                      v.reasoningEffort,
                    )
                }
              />
            </div>

            <div className="compose-send">
              {isWorking && (
                <Action
                  type="button"
                  disabled={viewOnly}
                  className="stop-turn"
                  title={t("composer.stop")}
                  aria-label={t("composer.stop")}
                  onClick={() =>
                    void cancelTurn().catch((e) =>
                      showError(String(e), "error"),
                    )
                  }
                >
                  <Square size={13} fill="currentColor" />
                </Action>
              )}
              {(!isWorking || text.trim()) && (
                <Action
                  className="wb-send"
                  type="button"
                  disabled={!canSend}
                  aria-busy={sending}
                  title={sending ? (zh ? "正在发送" : "Sending") : pending ? (zh ? "排队" : "Queue") : t("composer.send")}
                  aria-label={
                    sending ? (zh ? "正在发送" : "Sending") : pending ? (zh ? "排队" : "Queue") : t("composer.send")
                  }
                  onClick={() => void submit()}
                >
                  {sending ? (
                    <LoaderCircle className="motion-safe:animate-spin" size={17} />
                  ) : pending ? (
                    <CornerDownRight size={16} />
                  ) : (
                    <ArrowUp size={17} />
                  )}
                </Action>
              )}
            </div>
          </PromptInput>
          {isWorking && text.trim() && (
            <div className="queue-row">
              <span>
                {delivery === "steer" &&
                thread.provider === "pi" &&
                !attachments.length &&
                !message.grillMe &&
                mode === "execute" &&
                !queue?.queue.length
                  ? zh
                    ? "回车引导 Pi"
                    : "Enter to steer Pi"
                  : delivery === "steer"
                    ? zh
                      ? "当前助手不支持原生引导，将自动排队"
                      : "Steering unavailable · will queue"
                    : zh
                      ? "回车排队"
                      : "Enter to queue"}
              </span>
              <Action disabled={!canSend} onClick={() => void submit(true)}>
                {zh ? "中断并发送" : "Interrupt and send"}
              </Action>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
