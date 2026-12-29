import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  ContextAttachment,
  RpcParams,
  RpcResult,
  Thread,
} from "@prism-rover/protocol";
import { confirmDeviceExcerpt, sourceConnection } from "@/store/referenceRelay";
import {
  initialTransport,
  useWorkbenchStore as store,
} from "@/store/useWorkbenchStore";
import { Action } from "../ui/Controls";
import { selectionFor } from "./projectReference.logic";
import { ChevronLeft, X } from "lucide-react";

type Entry = NonNullable<RpcResult<"reference.preview">["messages"]>[number];
export type ReferenceProps = {
  remote?: { id: string; label: string; target: string; destination: string };
  provider: string;
  threadId?: string;
  draft?: RpcParams<"reference.authorize">["draft"];
  chat: Thread;
  project: string;
  add: (a: ContextAttachment) => void;
  close: () => void;
  back: () => void;
};

export function ProjectReference({
  chat,
  project,
  remote,
  provider,
  threadId,
  draft,
  add,
  close,
  back,
}: ReferenceProps) {
  const zh = store((s) => s.locale === "zh");
  const transport = store((s) => s.transport);
  const target =
    store((s) => s.threads.find((t) => t.id === threadId)) ?? draft;
  const profile = store((s) =>
    s.apiProfiles.find((p) => p.id === target?.profileId),
  );
  const model = target?.model || profile?.model;
  const recipient = [profile?.name || provider, model]
    .filter(Boolean)
    .join(" / ");
  const scope = useRef("");
  const canRead =
    !remote && provider === "api" && !!target?.profileId && !!model;
  const [explicit, choose] = useState<"read" | "snapshot">();
  const list = useRef<HTMLDivElement>(null);
  const [messages, setMessages] = useState<Entry[]>([]);
  const [selected, select] = useState<string[]>([]);
  const [before, page] = useState<number>();
  const [more, setMore] = useState<number>();
  const [status, setStatus] = useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [attaching, setAttaching] = useState(false);
  const [problem, setProblem] = useState(false);
  const activePanel = useRef(true);
  useLayoutEffect(() => {
    activePanel.current = true;
    return () => {
      activePanel.current = false;
    };
  }, []);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    setStatus("loading");
    const load = async () => {
      const connection = remote
        ? sourceConnection(initialTransport, remote.id, remote.target)
        : transport;
      return connection.call("reference.preview", {
        worktreeId: chat.worktreeId,
        threadId: chat.id,
        before,
      });
    };
    void load()
      .then(({ messages: rows = [], scope: version }) => {
        if (!active) return;
        if (remote && (!version || (before && scope.current !== version)))
          throw new Error("source changed");
        scope.current = version ?? "";
        const batch = rows.filter((m) => m.text.trim()).reverse();
        setMessages((previous) => (before ? [...batch, ...previous] : batch));
        if (!before)
          select(
            batch.filter((m) => m.turn === batch.at(-1)?.turn).map((m) => m.id),
          );
        setMore(rows.length === 30 ? rows.at(-1)?.eventId : undefined);
        setStatus("ready");
      })
      .catch(() => {
        if (active) setStatus("error");
      });
    return () => {
      active = false;
    };
  }, [
    chat.id,
    chat.worktreeId,
    transport,
    before,
    attempt,
    remote?.id,
    remote?.target,
  ]);

  useLayoutEffect(() => {
    if (!before && list.current)
      list.current.scrollTop = list.current.scrollHeight;
  }, [messages, before]);
  const {
    chosen,
    preview: snippet,
    tooLarge,
    onDemand,
  } = selectionFor(messages, selected, canRead, explicit);
  async function confirmSelection() {
    if (attaching || tooLarge || !chosen.length) return;
    const selection = {
      sourceId: chat.worktreeId,
      sourceThread: chat.id,
      ...(onDemand && { onDemand: true }),
      sourceEvents: chosen.map((m) => m.id),
    };
    setAttaching(true);
    setProblem(false);
    try {
      if (remote) {
        const revision = await confirmDeviceExcerpt(
          initialTransport,
          transport,
          remote.id,
          remote.target,
          {
            worktreeId: chat.worktreeId,
            threadId: chat.id,
            sourceEvents: selection.sourceEvents,
            scope: scope.current,
          },
          snippet,
          { threadId, draft },
        );
        if (activePanel.current && transport === store.getState().transport) {
          add({
            type: "device_excerpt",
            sourceRevision: revision,
            label:
              remote.label + " · " + chat.title + " (" + chosen.length + ")",
          });
        }
        return;
      }
      const { revision } = await transport.call("reference.authorize", {
        ...selection,
        threadId,
        draft,
        confirmed: true,
        preview: snippet,
      });
      if (activePanel.current && transport === store.getState().transport) {
        add({
          type: "project",
          ...selection,
          sourceRevision: revision,
          ...(onDemand ? {} : { snippet }),
          label:
            project +
            " · " +
            chat.title +
            " (" +
            chosen.length +
            ")" +
            (onDemand ? (zh ? " · 按需" : " · On demand") : ""),
        });
      }
    } catch {
      if (activePanel.current) setProblem(true);
    } finally {
      if (activePanel.current) setAttaching(false);
    }
  }
  function recent(count: number) {
    const turns = new Set(
      [...new Set(messages.map((m) => m.turn))].slice(-count),
    );
    select(messages.filter((m) => turns.has(m.turn)).map((m) => m.id));
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }
  return (
    <>
      <header>
        <Action
          type="button"
          aria-label={zh ? "返回会话列表" : "Back to chats"}
          onClick={back}
        >
          <ChevronLeft size={16} />
        </Action>
        <strong title={project}>{project}</strong>
        <span title={chat.title}>{chat.title}</span>
        <Action
          type="button"
          aria-label={zh ? "关闭" : "Close"}
          onClick={close}
        >
          <X size={15} />
        </Action>
      </header>
      {status === "loading" && (
        <p role="status">{zh ? "正在读取对话…" : "Loading conversation…"}</p>
      )}
      {status === "error" && (
        <div role="alert">
          {zh ? "无法读取来源会话。" : "Could not load this chat."}
          <Action onClick={() => retry(attempt + 1)}>
            {zh ? "重试" : "Retry"}
          </Action>
        </div>
      )}
      {!messages.length && !more && status === "ready" && (
        <p role="status">
          {zh ? "此会话暂无可引用的消息。" : "No messages to reference yet."}
        </p>
      )}
      {(!!messages.length || !!more) && (
        <>
          <div className="ref-tools">
            <Action disabled={attaching} onClick={() => recent(1)}>
              {zh ? "最近一轮" : "Last turn"}
            </Action>
            <Action disabled={attaching} onClick={() => recent(3)}>
              {zh ? "最近三轮" : "Last 3 turns"}
            </Action>
            <Action disabled={attaching} onClick={() => select([])}>
              {zh ? "清空选择" : "Clear"}
            </Action>
          </div>
          <div className="ref-chat" ref={list}>
            {more && (
              <Action disabled={status !== "ready"} onClick={() => page(more)}>
                {zh ? "加载更早的消息" : "Load earlier messages"}
              </Action>
            )}
            {messages.map((m) => (
              <label key={m.id}>
                <input
                  type="checkbox"
                  disabled={attaching}
                  checked={selected.includes(m.id)}
                  onChange={(e) =>
                    select(
                      e.target.checked
                        ? [...selected, m.id]
                        : selected.filter((id) => id !== m.id),
                    )
                  }
                />
                <span>
                  <small>
                    {m.kind === "user_message"
                      ? zh
                        ? "用户"
                        : "User"
                      : zh
                        ? "助手"
                        : "Assistant"}{" "}
                    · {zh ? `第 ${m.turn} 轮` : `Turn ${m.turn}`}
                  </small>
                  {m.text}
                </span>
              </label>
            ))}
          </div>
          {problem && (
            <p role="alert">
              {zh
                ? "无法确认这份快照，请重新选择消息。"
                : "Could not verify this snapshot. Please reselect the messages."}
            </p>
          )}
          {tooLarge && (
            <p role="alert">
              {zh
                ? "请缩小范围，最多 30 条消息、12,000 字符。"
                : "Select up to 30 messages and 12,000 characters."}
            </p>
          )}
          {canRead && (
            <div
              className="ref-delivery"
              role="group"
              aria-label={zh ? "引用方式" : "Reference mode"}
            >
              <Action
                type="button"
                disabled={attaching}
                aria-pressed={onDemand}
                onClick={() => choose("read")}
              >
                {zh ? "按需读取" : "On demand"}
              </Action>
              <Action
                type="button"
                disabled={attaching}
                aria-pressed={!onDemand}
                onClick={() => choose("snapshot")}
              >
                {zh ? "发送快照" : "Snapshot"}
              </Action>
              <small>
                {onDemand
                  ? zh
                    ? "仅本轮可读取所选消息"
                    : "Selected messages only, this turn"
                  : zh
                    ? "所选原文随消息发送"
                    : "Send selected text with prompt"}
              </small>
            </div>
          )}
          {remote && (
            <small className="ref-transfer-note">
              {zh
                ? "发送时经此设备转交所选原文并保存在目标会话。两台主机均需在线。"
                : "Selected text passes through this device when you send. Both hosts must be online. The destination chat keeps a copy."}
            </small>
          )}
          <div className="ref-lines">
            <small>
              {zh ? `已选 ${chosen.length} 条` : `${chosen.length} selected`} ·{" "}
              {!canRead && (zh ? "仅支持快照 · " : "Snapshot only · ")}
              {remote && remote.label + " → " + remote.destination + " · "}
              {recipient}
            </small>
            <Action
              data-attach-chat=""
              type="button"
              disabled={
                attaching || !chosen.length || tooLarge || status !== "ready"
              }
              onClick={() => void confirmSelection()}
            >
              {zh ? "引用对话" : "Attach chat"}
            </Action>
          </div>
        </>
      )}
    </>
  );
}
