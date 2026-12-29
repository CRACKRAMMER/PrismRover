import { useEffect, useId, useState } from "react";
import { ChevronRight } from "lucide-react";
import { useWorkbenchStore as useStore } from "@/store/useWorkbenchStore";
import { displayReply } from "../canvas/eventTimeline.logic";
import { Reply } from "../canvas/ChatParts";
import { exactReply, type replyAnchor } from "./workflowReply.logic";

type Anchor = NonNullable<ReturnType<typeof replyAnchor>>;

export function WorkflowReply({
  anchor,
  worktreeId,
}: {
  anchor: Anchor;
  worktreeId: string;
}) {
  const host = useStore((s) => s.activeNodeId);
  const access = useStore((s) => s.access);
  const zh = useStore((s) => s.locale === "zh");
  const [open, expand] = useState(false);
  const id = useId();
  return (
    <div className="flow-reply">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => expand(!open)}
      >
        <ChevronRight
          aria-hidden
          size={14}
          className={open ? "rotate-90" : ""}
        />
        {zh
          ? open
            ? "收起答复"
            : "查看答复"
          : open
            ? "Hide reply"
            : "View reply"}{" "}
        · {zh ? "第 " + anchor.turn + " 轮" : "Turn " + anchor.turn}
      </button>
      {open && (
        <section
          id={id}
          role="region"
          aria-label={zh ? "Agent 答复" : "Agent reply"}
          tabIndex={0}
        >
          <ReplyBody
            key={JSON.stringify([host, access, anchor])}
            anchor={anchor}
            worktreeId={worktreeId}
            zh={zh}
          />
        </section>
      )}
    </div>
  );
}

function ReplyBody({
  anchor,
  worktreeId,
  zh,
}: {
  anchor: Anchor;
  worktreeId: string;
  zh: boolean;
}) {
  const transport = useStore((s) => s.transport);
  const [result, save] = useState<{ source: typeof transport; text: string }>();
  const { threadId, eventId, turn } = anchor;
  useEffect(() => {
    let live = true;
    void transport
      .call("thread.events", { threadId, afterEventId: eventId - 1, limit: 1 })
      .then(({ events }) =>
        displayReply(exactReply({ threadId, eventId, turn }, events[0]) ?? ""),
      )
      .catch(() => "")
      .then((text) => {
        if (live) save({ source: transport, text: text ?? "" });
      });
    return () => {
      live = false;
    };
  }, [transport, threadId, eventId, turn]);
  if (!result || result.source !== transport)
    return (
      <small role="status">{zh ? "正在读取答复…" : "Loading reply…"}</small>
    );
  if (!result.text)
    return (
      <small role="status">
        {zh
          ? "此轮答复暂不可用。请核对会话后再继续。"
          : "This reply is unavailable. Check the session before continuing."}
      </small>
    );
  return <Reply text={result.text} worktreeId={worktreeId} />;
}
