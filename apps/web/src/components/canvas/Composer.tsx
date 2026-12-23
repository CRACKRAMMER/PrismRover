import { roleFor, RolePicker } from "../ui/RolePicker";
import { product } from "@/platform/workspaces";
import { useState, useEffect, useMemo, useRef } from "react";
import {
  Archive,
  ArrowUp,
  ArrowUpToLine,
  BookmarkPlus,
  CornerDownRight,
  LoaderCircle,
  Mic,
  MicOff,
  Pencil,
  RefreshCw,
  Square,
  Trash2,
  X,
} from "lucide-react";
import type { Thread } from "@prism-rover/protocol";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useOutbox, editDesk } from "@/store/outbox";
import { usePromptStash } from "@/store/promptStash";
import { useTerminalDrawer } from "@/store/terminalDrawer";
import { parseBtwCommand, useBtwQuickAsk } from "@/store/btwQuickAsk";
import {
  buildPromptHistory,
  navigatePromptHistory,
  type PromptHistoryState,
} from "@/store/promptHistory";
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
import { ModelPicker, type FanOutTarget } from "../ui/ModelPicker";
import { useV2Store } from "@/store/useV2Store";
import { PolicyPicker } from "../ui/PolicyPicker";
import { ContextMeter } from "../ui/ContextMeter";
import { PromptMode } from "../ui/PromptMode";
import { useSpeechDictation } from "@/hooks/useSpeechDictation";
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
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [stashOpen, setStashOpen] = useState(false);
  const [fanOutTargets, setFanOutTargets] = useState<FanOutTarget[]>([]);
  const stashEntries = usePromptStash((s) => s.entries);
  const stashPrompt = usePromptStash((s) => s.stash);
  const popStash = usePromptStash((s) => s.pop);
  const removeStash = usePromptStash((s) => s.remove);
  const request = useWorkbenchStore((s) => s.editRequest);
  const [previous, savePrevious] = useState<{
    message: Message;
    mode: "plan" | "execute";
  } | undefined>(() => threadDrafts.get(key)?.previous);
  const [revision, refreshEditor] = useState(0);
  const threadEventList = useWorkbenchStore((s) => s.threadEvents[thread.id]);
  const promptHistoryEntries = useMemo(
    () =>
      buildPromptHistory(
        (threadEventList ?? [])
          .filter((e) => e.kind === "user_message")
          .map((e) => e.payload.text),
      ),
    [threadEventList],
  );
  const historyRef = useRef<PromptHistoryState>({ cursor: null, draft: "" });
  useEffect(() => {
    historyRef.current = { cursor: null, draft: "" };
  }, [thread.id]);

  // Listen for floating assistant selection "Quote" action.
  useEffect(() => {
    const onQuote = (ev: Event) => {
      const detail = (ev as CustomEvent<{ threadId?: string; text?: string }>).detail;
      if (!detail || detail.threadId !== thread.id || !detail.text?.trim() || viewOnly) {
        return;
      }
      const quoted = detail.text
        .trim()
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
      edit((prev) => {
        const prefix = prev.text.trim() ? `${prev.text.trimEnd()}\n\n` : "";
        return restoreMessage({
          text: `${prefix}${quoted}\n\n`,
          attachments: prev.attachments,
          grillMe: prev.grillMe,
        });
      });
      historyRef.current = { cursor: null, draft: "" };
      refreshEditor((n) => n + 1);
    };
    window.addEventListener("rover-quote-composer", onQuote);
    return () => window.removeEventListener("rover-quote-composer", onQuote);
  }, [thread.id, viewOnly]);

  const handleHistoryNav = (direction: "up" | "down"): boolean => {
    // Only enter history when empty, or keep navigating while already browsing history.
    if (historyRef.current.cursor === null && direction === "up" && text.trim()) {
      return false;
    }
    const step = navigatePromptHistory({
      entries: promptHistoryEntries,
      state: historyRef.current,
      currentText: text,
      direction,
    });
    if (!step) return false;
    historyRef.current = { cursor: step.cursor, draft: step.draft };
    edit(
      restoreMessage({
        text: step.text,
        attachments: [],
        grillMe: false,
      }),
    );
    refreshEditor((n) => n + 1);
    return true;
  };
  const dictation = useSpeechDictation((cleaned) => {
    if (!cleaned || viewOnly) return;
    edit((prev) => {
      const sep = prev.text && !prev.text.endsWith(" ") && !prev.text.endsWith("\n") ? " " : "";
      return restoreMessage({
        text: `${prev.text}${sep}${cleaned}`,
        attachments: prev.attachments,
        grillMe: prev.grillMe,
      });
    });
    refreshEditor((n) => n + 1);
  });
  const pendingTerminalAtt = useTerminalDrawer(
    (s) => s.pendingComposerAttachment,
  );
  const consumeTerminalAtt = useTerminalDrawer(
    (s) => s.consumeComposerAttachment,
  );
  useEffect(() => {
    if (!pendingTerminalAtt || viewOnly) return;
    const refId = newRef();
    const att = { ...pendingTerminalAtt.attachment, refId };
    edit((prev) => {
      const nextText = prev.text
        ? `${prev.text}${prev.text.endsWith(" ") || prev.text.endsWith("\n") ? "" : " "}[[ref:${refId}]] `
        : `[[ref:${refId}]] `;
      return restoreMessage({
        text: nextText,
        attachments: [...prev.attachments, att],
        grillMe: prev.grillMe,
      });
    });
    refreshEditor((n) => n + 1);
    consumeTerminalAtt(pendingTerminalAtt.id);
  }, [pendingTerminalAtt, consumeTerminalAtt, viewOnly]);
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
    setEditingQueueId(null);
    if (!previous) {
      edit(emptyMessage);
      setMode("execute");
      refreshEditor((n) => n + 1);
      return;
    }
    edit(previous.message);
    setMode(previous.mode);
    savePrevious(undefined);
    refreshEditor((n) => n + 1);
  };
  const handleStashCurrent = () => {
    if (viewOnly || (!text.trim() && !attachments.length)) return;
    const saved = stashPrompt({
      scopeKey: key,
      text: message.text,
      doc: message.doc,
      attachments: message.attachments,
      mode,
      grillMe: message.grillMe,
    });
    if (saved) {
      edit(emptyMessage);
      setMode("execute");
      setEditingQueueId(null);
      savePrevious(undefined);
      refreshEditor((n) => n + 1);
      showError(
        zh ? "草稿已暂存至暂存栈" : "Draft stashed",
        "success",
      );
    }
  };
  const handleRestoreStash = (id: string) => {
    if (text.trim() || attachments.length) {
      stashPrompt({
        scopeKey: key,
        text: message.text,
        doc: message.doc,
        attachments: message.attachments,
        mode,
        grillMe: message.grillMe,
      });
    }
    const popped = popStash(id);
    if (!popped) return;
    edit(
      restoreMessage({
        text: popped.text,
        attachments: popped.attachments,
        grillMe: popped.grillMe,
      }),
    );
    setMode(popped.mode);
    setStashOpen(false);
    refreshEditor((n) => n + 1);
  };
  const startEditQueueItem = (q: NonNullable<typeof queue>["queue"][number]) => {
    if (q.sending || viewOnly) return;
    savePrevious((prev) => prev ?? { message, mode });
    setEditingQueueId(q.id);
    const p = q.prompt;
    edit(
      restoreMessage({
        text: p?.text ?? q.text,
        attachments: p?.attachments ?? [],
        grillMe: p?.grillMe,
      }),
    );
    setMode(p?.mode ?? "execute");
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
  const worktreeObj = useWorkbenchStore((s) =>
    s.worktrees.find((w) => w.id === thread.worktreeId),
  );
  const isFanOutReady = fanOutTargets.length >= 2 && !!worktreeObj && worktreeObj.kind !== "folder";
  const submit = async (interrupt = false) => {
    if (!canSend || inFlight.current) return;
    const s = useWorkbenchStore.getState();
    if (s.activeNodeId !== host || s.activeThreadId !== thread.id) return;
    const btw = parseBtwCommand(text, keys.workbench);
    if (btw) {
      edit(emptyMessage);
      refreshEditor((n) => n + 1);
      if (btw.question) {
        void useBtwQuickAsk.getState().ask(thread.id, btw.question);
      } else {
        useBtwQuickAsk.getState().openDraft(thread.id);
      }
      return;
    }
    if (isFanOutReady && worktreeObj) {
      inFlight.current = true;
      setSending(true);
      try {
        await useV2Store.getState().startRacing({
          repoId: worktreeObj.repoId,
          baseBranch: worktreeObj.branch || "main",
          prompt: text.trim(),
          candidates: fanOutTargets.map((t) => ({
            provider: t.provider,
            model: t.model,
            profileId: t.profileId,
          })),
        });
        edit(emptyMessage);
        setFanOutTargets([]);
        refreshEditor((n) => n + 1);
        s.openToolTab("racing");
      } catch (err) {
        showError(err instanceof Error ? err.message : String(err), "error");
      } finally {
        inFlight.current = false;
        setSending(false);
      }
      return;
    }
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
      const ok = editingQueueId
        ? await editDesk({
            action: "update_queue",
            threadId: thread.id,
            id: editingQueueId,
            text: prompt.text,
            prompt,
          })
        : pending
          ? await editDesk({
              action: interrupt ? "interrupt" : steer ? "steer" : "queue",
              threadId: thread.id,
              id: newRef(),
              prompt,
            })
          : await s.sendPrompt(prompt.text, prompt.mode, attachments, grillMe);
      if (ok) {
        if (editingQueueId) {
          s.showToast(zh ? "已原地更新排队消息" : "Updated queued message", "success");
          setEditingQueueId(null);
        } else if (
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
        historyRef.current = { cursor: null, draft: "" };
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
        {queue?.queue.map((q, idx) => (
          <div
            className={`queue-row ${editingQueueId === q.id ? "ring-1 ring-[var(--accent-sky)]/60" : ""}`}
            key={q.id}
          >
            <CornerDownRight size={14} className="shrink-0" />
            <span className="min-w-0 flex-1 truncate">
              {q.text.replace(/\[\[ref:[a-z0-9]+\]\]/g, "@")}
              {!!q.prompt?.attachments?.length && (
                <small className="ml-1.5 text-[10px] text-[var(--text-muted)]">
                  · {q.prompt.attachments.length} {zh ? "附件" : "att"}
                </small>
              )}
            </span>
            <div className="flex shrink-0 items-center gap-0.5">
              {idx > 0 && !q.sending && (
                <Action
                  disabled={viewOnly}
                  title={zh ? "移到队首" : "Move to front"}
                  onClick={() =>
                    void editDesk({
                      action: "move_queue_top",
                      threadId: thread.id,
                      id: q.id,
                    })
                  }
                >
                  <ArrowUpToLine size={13} />
                </Action>
              )}
              <Action
                disabled={q.sending || viewOnly}
                title={zh ? "原地编辑" : "Edit in place"}
                onClick={() => startEditQueueItem(q)}
              >
                <Pencil size={13} />
              </Action>
              <Action
                disabled={q.sending || viewOnly}
                title={zh ? "撤回" : "Withdraw"}
                onClick={() => {
                  if (editingQueueId === q.id) restoreDraft();
                  void editDesk({
                    action: "withdraw",
                    threadId: thread.id,
                    id: q.id,
                  });
                }}
              >
                <X size={14} />
              </Action>
            </div>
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
        {(previous || editingQueueId) && (
          <div className="edit-notice">
            <span>
              {editingQueueId
                ? zh
                  ? "正在原地编辑排队消息 · 保存后保持原队列顺序"
                  : "Editing queued message in place · preserves queue order"
                : zh
                  ? "重新编辑 · 将作为新消息发送"
                  : "Editing · sends a new message"}
            </span>
            <Action type="button" onClick={restoreDraft} disabled={sending}>
              {zh ? "取消编辑" : "Cancel edit"}
            </Action>
          </div>
        )}
        {stashOpen && stashEntries.length > 0 && (
          <div className="mb-2 max-h-48 space-y-1 overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2 text-[11.5px] shadow-sm">
            <div className="flex items-center justify-between px-1 pb-1 text-[10.5px] font-medium text-[var(--text-muted)]">
              <span>
                {zh
                  ? `草稿暂存栈 (${stashEntries.length})`
                  : `Prompt Stash (${stashEntries.length})`}
              </span>
              <Action
                type="button"
                onClick={() => setStashOpen(false)}
                className="rounded p-0.5 hover:bg-[var(--bg-hover)]"
              >
                <X size={12} />
              </Action>
            </div>
            {stashEntries.map((item) => (
              <div
                key={item.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5"
              >
                <Action
                  type="button"
                  onClick={() => handleRestoreStash(item.id)}
                  className="min-w-0 flex-1 text-left"
                >
                  <div className="truncate text-[var(--text-primary)]">
                    {item.preview}
                  </div>
                  <div className="font-mono-num text-[10px] text-[var(--text-muted)]">
                    {item.mode === "plan" ? "Plan · " : ""}
                    {item.attachments.length > 0
                      ? `${item.attachments.length} ${zh ? "个上下文芯片 · " : "chips · "}`
                      : ""}
                    {new Date(item.createdAt).toLocaleTimeString([], {
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </div>
                </Action>
                <Action
                  type="button"
                  onClick={() => removeStash(item.id)}
                  aria-label={zh ? "删除暂存" : "Delete stash"}
                  className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--accent-rose)]"
                >
                  <Trash2 size={12} />
                </Action>
              </div>
            ))}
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
            onChange={(next) => {
              if (historyRef.current.cursor !== null && next.text !== message.text) {
                historyRef.current = { cursor: null, draft: "" };
              }
              edit(next);
            }}
            plan={mode === "plan"}
            toggle={() => setMode((m) => (m === "plan" ? "execute" : "plan"))}
            submit={() => void submit()}
            onStash={handleStashCurrent}
            onHistoryNav={handleHistoryNav}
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
              {!viewOnly && (text.trim() || attachments.length > 0) && (
                <Action
                  type="button"
                  onClick={handleStashCurrent}
                  title={zh ? "暂存当前草稿 (Ctrl/Cmd+Shift+S)" : "Stash draft (Ctrl/Cmd+Shift+S)"}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <BookmarkPlus size={13} />
                </Action>
              )}
              {stashEntries.length > 0 && (
                <Action
                  type="button"
                  onClick={() => setStashOpen((v) => !v)}
                  title={zh ? "打开草稿暂存栈" : "Open prompt stash"}
                  className={`inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[10.5px] font-medium ${
                    stashOpen
                      ? "bg-[var(--accent-sky)]/15 text-[var(--accent-sky)]"
                      : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Archive size={12} />
                  <span className="font-mono-num">{stashEntries.length}</span>
                </Action>
              )}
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
                fanOutTargets={fanOutTargets}
                onFanOutChange={
                  worktreeObj && worktreeObj.kind !== "folder"
                    ? setFanOutTargets
                    : undefined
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
                      undefined,
                      v.instanceId ?? "",
                    )
                }
              />
            </div>

            <div className="compose-send">
              {dictation.backend !== "none" && !viewOnly && (
                <Action
                  type="button"
                  disabled={dictation.transcribing}
                  aria-pressed={dictation.listening}
                  title={
                    dictation.listening
                      ? zh
                        ? "停止语音听写"
                        : "Stop dictation"
                      : zh
                        ? "语音听写（自动口语清洗与技术词典纠偏）"
                        : "Voice dictation (auto filler cleanup & glossary)"
                  }
                  aria-label={zh ? "语音听写" : "Voice dictation"}
                  onClick={() => void dictation.toggle()}
                  className={`rounded-md p-1.5 transition-colors ${
                    dictation.listening
                      ? "bg-[var(--accent-rose)]/15 text-[var(--accent-rose)]"
                      : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {dictation.transcribing ? (
                    <LoaderCircle className="motion-safe:animate-spin" size={15} />
                  ) : dictation.listening ? (
                    <MicOff size={15} />
                  ) : (
                    <Mic size={15} />
                  )}
                </Action>
              )}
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
                  className={isFanOutReady ? "wb-send w-auto px-2.5 text-[11.5px] font-medium" : "wb-send"}
                  type="button"
                  disabled={!canSend}
                  aria-busy={sending}
                  title={
                    isFanOutReady
                      ? zh
                        ? `并行发送至 ${fanOutTargets.length} 个模型竞速`
                        : `Fan-out to ${fanOutTargets.length} models`
                      : sending
                        ? zh
                          ? "正在发送"
                          : "Sending"
                        : pending
                          ? zh
                            ? "排队"
                            : "Queue"
                          : t("composer.send")
                  }
                  aria-label={
                    isFanOutReady
                      ? zh
                        ? `并行发送 (${fanOutTargets.length})`
                        : `Fan-out (${fanOutTargets.length})`
                      : sending
                        ? zh
                          ? "正在发送"
                          : "Sending"
                        : pending
                          ? zh
                            ? "排队"
                            : "Queue"
                          : t("composer.send")
                  }
                  onClick={() => void submit()}
                >
                  {sending ? (
                    <LoaderCircle className="motion-safe:animate-spin" size={17} />
                  ) : isFanOutReady ? (
                    <span>
                      {zh
                        ? `并行 (${fanOutTargets.length})`
                        : `Race (${fanOutTargets.length})`}
                    </span>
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
