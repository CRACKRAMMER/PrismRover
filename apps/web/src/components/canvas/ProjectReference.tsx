import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  ContextAttachment,
  RpcResult,
  Thread,
} from "@prism-rover/protocol";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { Action } from "../ui/Controls";
import { ChevronLeft, X } from "lucide-react";

type Entry = NonNullable<RpcResult<"reference.preview">["messages"]>[number];
type Props = {
  provider: string;
  chat: Thread;
  project: string;
  add: (a: ContextAttachment) => void;
  close: () => void;
  back: () => void;
};

export function ProjectReference({
  chat,
  project,
  provider,
  add,
  close,
  back,
}: Props) {
  const zh = store((s) => s.locale === "zh");
  const transport = store((s) => s.transport);
  const list = useRef<HTMLDivElement>(null);
  const [messages, setMessages] = useState<Entry[]>([]);
  const [selected, select] = useState<string[]>([]);
  const [before, page] = useState<number>();
  const [more, setMore] = useState<number>();
  const [status, setStatus] = useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    setStatus("loading");
    transport
      .call("reference.preview", {
        worktreeId: chat.worktreeId,
        threadId: chat.id,
        before,
      })
      .then(({ messages: rows = [] }) => {
        if (!active) return;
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
  }, [chat.id, chat.worktreeId, transport, before, attempt]);

  useLayoutEffect(() => {
    if (!before && list.current)
      list.current.scrollTop = list.current.scrollHeight;
  }, [messages, before]);
  const chosen = messages.filter((m) => selected.includes(m.id));
  // The host reconstructs this snapshot independently using the selected event IDs.
  const snippet = chosen
    .map(
      (m) =>
        `[${m.turn} · ${m.kind === "user_message" ? "User" : "Assistant"}]\n${m.text}`,
    )
    .join("\n\n");
  const tooLarge = snippet.length > 12000 || chosen.length > 30;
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
            <Action onClick={() => recent(1)}>
              {zh ? "最近一轮" : "Last turn"}
            </Action>
            <Action onClick={() => recent(3)}>
              {zh ? "最近三轮" : "Last 3 turns"}
            </Action>
            <Action onClick={() => select([])}>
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
          {tooLarge && (
            <p role="alert">
              {zh
                ? "请缩小范围，最多 30 条消息、12,000 字符。"
                : "Select up to 30 messages and 12,000 characters."}
            </p>
          )}
          <div className="ref-lines">
            <small>
              {zh ? `已选 ${chosen.length} 条` : `${chosen.length} selected`} ·{" "}
              {zh ? "仅引用所选快照" : "Snapshot only"} → {provider}
            </small>
            <Action
              data-attach-chat=""
              type="button"
              disabled={!chosen.length || tooLarge || status !== "ready"}
              onClick={() => {
                add({
                  type: "project",
                  sourceId: chat.worktreeId,
                  sourceThread: chat.id,
                  sourceEvents: chosen.map((m) => m.id),
                  snippet,
                  label: `${project} · ${chat.title} (${chosen.length})`,
                });
              }}
            >
              {zh ? "引用对话" : "Attach chat"}
            </Action>
          </div>
        </>
      )}
    </>
  );
}
