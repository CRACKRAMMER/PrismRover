import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, MessageSquare, X } from "lucide-react";
import type { Thread } from "@prism-rover/protocol";
import {
  initialTransport,
  useWorkbenchStore as store,
} from "@/store/useWorkbenchStore";
import { sourceConnection, trustedSource } from "@/store/referenceRelay";
import { isDelegatedThread } from "./needsYou.logic";
import { Action, Field } from "../ui/Controls";
import { ProjectReference, type ReferenceProps } from "./ProjectReference";

type Entry = { chat: Thread; project: string };
type Props = Omit<ReferenceProps, "chat" | "project" | "remote"> & {
  origin: { id: string; label: string; destination: string };
};

export function RemoteConversations({ origin, ...actions }: Props) {
  const zh = store((s) => s.locale === "zh");
  const target = store((s) => s.activeNodeId);
  const nodes = store((s) => s.nodes);
  const ready =
    !!target &&
    target !== origin.id &&
    trustedSource(
      initialTransport,
      nodes.find((n) => n.id === origin.id),
    ) &&
    trustedSource(
      initialTransport,
      nodes.find((n) => n.id === target),
    );
  const [selected, select] = useState<Entry>();
  const [entries, setEntries] = useState<Entry[]>();
  const [query, filter] = useState("");
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    setFailed(false);
    setEntries(undefined);
    select(undefined);
    if (!target || !ready) return;
    const load = async () => {
      const connection = sourceConnection(initialTransport, origin.id, target);
      const [{ repositories }, { threads }] = await Promise.all([
        connection.call("repo.list", undefined),
        connection.call("thread.list", undefined),
      ]);
      if (!active) return;
      const names = new Map(repositories.map((r) => [r.id, r.name]));
      setEntries(
        threads.flatMap((chat) => {
          const project = names.get(chat.repoId);
          return !project ||
            isDelegatedThread(chat) ||
            (chat.lifecycle && !["active", "archived"].includes(chat.lifecycle))
            ? []
            : [{ chat, project }];
        }),
      );
    };
    void load().catch(() => {
      if (active) setFailed(true);
    });
    return () => {
      active = false;
    };
  }, [ready, origin.id, target, attempt]);
  if (ready && selected && target)
    return (
      <ProjectReference
        {...actions}
        {...selected}
        remote={{ ...origin, target }}
        back={() => select(undefined)}
      />
    );
  const shown = (entries ?? []).filter(({ chat, project }) =>
    (project + " " + chat.title)
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  return (
    <>
      <header>
        <Action
          type="button"
          aria-label={zh ? "返回" : "Back"}
          onClick={actions.back}
        >
          <ChevronLeft size={16} />
        </Action>
        <strong>{origin.label}</strong>
        <span>{zh ? "选择来源会话" : "Choose a conversation"}</span>
        <Action
          type="button"
          aria-label={zh ? "关闭" : "Close"}
          onClick={actions.close}
        >
          <X size={15} />
        </Action>
      </header>
      {!ready || failed ? (
        <div role="alert">
          {zh
            ? "请确认两台主机都已连接且可访问。"
            : "Check access to both hosts."}
          {ready && (
            <Action onClick={() => retry((a) => a + 1)}>
              {zh ? "重试" : "Retry"}
            </Action>
          )}
        </div>
      ) : !entries ? (
        <p role="status">{zh ? "正在读取会话…" : "Loading chats…"}</p>
      ) : (
        <>
          <Field
            aria-label={zh ? "筛选会话" : "Filter chats"}
            placeholder={zh ? "搜索项目或会话" : "Find a project or chat"}
            autoFocus
            value={query}
            onChange={(e) => filter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && shown[0]) {
                e.preventDefault();
                select(shown[0]);
              }
            }}
          />
          <div className="ref-chat ref-host-chats">
            {!shown.length && (
              <p>{zh ? "没有匹配的会话" : "No matching chats"}</p>
            )}
            {shown.slice(0, 100).map((row) => (
              <Action
                type="button"
                key={row.chat.id}
                onClick={() => select(row)}
              >
                <MessageSquare size={15} />
                <span>
                  {row.chat.title || row.project}
                  <small>{row.project}</small>
                </span>
                <ChevronRight size={14} />
              </Action>
            ))}
            {shown.length > 100 && (
              <p>{zh ? "请搜索以缩小范围" : "Search to narrow results"}</p>
            )}
          </div>
        </>
      )}
    </>
  );
}
