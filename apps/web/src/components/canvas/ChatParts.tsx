import { useState, memo } from "react";
import {
  Check,
  Copy,
  GitFork,
  CornerUpLeft,
  Pencil,
  Brain,
  ChevronRight,
  MessageSquareDashed,
  MessageSquareText,
  ListChecks,
  Activity,
} from "lucide-react";
import Markdown from "react-markdown";
import gfm from "remark-gfm";
import { findAndReplace } from "mdast-util-find-and-replace";

// CommonMark leaves **问题？**我 literal. Handle that boundary only on
// parsed text nodes, leaving inline code, code blocks and links intact.
function cjkStrong() {
  return (tree: Parameters<typeof findAndReplace>[0]) => {
    findAndReplace(tree, [
      /\*\*([^*\n]+[。？！：，、；”」）])\*\*(?=\p{Script=Han})/gu,
      (_match: string, value: string) =>
        ({ type: "strong", children: [{ type: "text", value }] }) as const,
    ]);
  };
}
import type { ThreadEvent } from "@prism-rover/protocol";
import { linkedFolders } from "@/store/folders";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { useBtwQuickAsk } from "@/store/btwQuickAsk";
import { normalizeGluedMarkdownHeadings } from "./markdownAndBtw";
import { resolveCitedFileHref } from "@/lib/workspacePathResolver";
import { platform } from "@/platform";
import { Action } from "@/components/ui/Controls";

export { normalizeGluedMarkdownHeadings };

export function MessageActions({
  text,
  prompt,
  reply,
  threadId,
}: {
  text: string;
  prompt?: ThreadEvent<"user_message">;
  reply?: ThreadEvent<"assistant_message">;
  threadId: string;
}) {
  const zh = store((s) => s.locale === "zh");
  const viewOnly = store((s) => s.access === "view");
  const parent = reply?.payload.forkedFrom;
  const available = store(
    (s) => !!parent && s.threads.some((t) => t.id === parent),
  );
  const [forking, setForking] = useState(false);
  const forkLabel = zh ? "从此处分支到新会话" : "Branch into new chat";
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      const refs = prompt?.payload.attachments;
      await platform.clipboard.writeText(
        refs
          ? text.replace(
              /\[\[ref:([a-z0-9]+)\]\]/g,
              (raw, id) => refs.find((a) => a.refId === id)?.label ?? raw,
            )
          : text,
      );
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      store
        .getState()
        .showToast(zh ? "无法写入剪贴板" : "Clipboard unavailable", "error");
    }
  };
  const copyLabel = zh ? "复制" : "Copy";
  const editLabel = zh ? "重新编辑" : "Edit prompt";
  return (
    <div className="chat-actions">
      <Action
        type="button"
        title={copyLabel}
        aria-label={copyLabel}
        onClick={() => void copy()}
      >
        {copied ? <Check size={15} /> : <Copy size={15} />}
      </Action>
      {reply && !viewOnly && (
        <Action
          type="button"
          title={zh ? "顺便问一句 (/btw)" : "Ask a side question (/btw)"}
          aria-label={zh ? "顺便问一句 (/btw)" : "Ask a side question (/btw)"}
          onClick={() => {
            const sel =
              typeof window !== "undefined"
                ? window.getSelection()?.toString().trim() ?? ""
                : "";
            const excerpt = sel || text.trim().slice(0, 220);
            useBtwQuickAsk.getState().openDraft(threadId, excerpt);
          }}
        >
          <MessageSquareDashed size={15} />
        </Action>
      )}
      {reply && reply.turn > 0 && !viewOnly && (
        <Action
          type="button"
          aria-label={forkLabel}
          title={
            forkLabel +
            (zh
              ? "（保留至此的对话，共用当前工作区）"
              : " (through this reply, shared workspace)")
          }
          disabled={forking}
          onClick={async () => {
            setForking(true);
            try {
              await store.getState().forkThread(threadId, reply.id);
            } finally {
              setForking(false);
            }
          }}
        >
          <GitFork size={15} />
        </Action>
      )}
      {parent && (
        <span className="text-xs text-[var(--text-muted)]">
          {parent === "import" && reply?.payload.imported ? (
            zh ? "已导入对话" : "Imported conversation"
          ) : available ? (
            <Action
              type="button"
              title={zh ? "返回原会话" : "Return to original chat"}
              onClick={() => void store.getState().selectThread(parent)}
            >
              <CornerUpLeft size={14} />
              {zh ? "原会话" : "Original chat"}
            </Action>
          ) : zh ? (
            "会话分支"
          ) : (
            "Branched chat"
          )}
        </span>
      )}
      {prompt && !viewOnly && (
        <Action
          type="button"
          title={editLabel}
          aria-label={editLabel}
          onClick={() =>
            store.setState({ editRequest: { threadId, event: prompt } })
          }
        >
          <Pencil size={15} />
        </Action>
      )}
    </div>
  );
}

export function ProgressNote({ ev }: { ev: ThreadEvent<"reasoning"> }) {
  const zh = store((s) => s.locale === "zh");
  const { phase, summary, content, durationMs } = ev.payload;
  const note = phase === "agentMessage",
    plan = phase === "plan";
  const Icon = note ? MessageSquareText : plan ? ListChecks : Brain;
  const label = note
    ? zh
      ? "进度"
      : "Progress"
    : plan
      ? zh
        ? "计划"
        : "Plan"
      : zh
        ? "思考摘要"
        : "Reasoning summary";
  const header = (
    <>
      <Icon size={14} />
      <span>{label}</span>
      {!note && durationMs > 0 && (
        <small>{(durationMs / 1000).toFixed(1)}s</small>
      )}
    </>
  );
  if (note || !content || summary === content)
    return (
      <div className="progress-note">
        <div>{header}</div>
        <p>{content || summary}</p>
      </div>
    );
  return (
    <details className="progress-note">
      <summary>
        {header}
        <ChevronRight size={13} />
      </summary>
      <p>{content}</p>
    </details>
  );
}

export function LiveStatus({ threadId }: { threadId: string }) {
  const zh = store((s) => s.locale === "zh");
  const streaming = store((s) =>
    Object.values(s.streamingDeltas[threadId] ?? {}).some(Boolean),
  );
  const thinking = store((s) => {
    const events = s.threadEvents[threadId] ?? [];
    const last = events.findLast(
      (e) =>
        e.kind === "user_message" ||
        e.kind === "tool_call" ||
        e.kind === "tool_result" ||
        e.kind === "assistant_message" ||
        e.kind === "reasoning",
    );
    return last?.kind === "user_message" || last?.kind === "tool_result";
  });
  if (streaming) return null;
  return (
    <div role="status" className="live-step">
      {thinking ? (
        <Brain size={15} className="animate-pulse" />
      ) : (
        <Activity size={15} className="animate-pulse" />
      )}
      {thinking
        ? zh
          ? "正在思考…"
          : "Thinking…"
        : zh
          ? "正在处理…"
          : "Working…"}
    </div>
  );
}

// Never load remote images from model text or hand arbitrary schemes to the OS.
export const Reply = memo(function Reply({
  text,
  worktreeId,
}: {
  text: string;
  worktreeId: string;
}) {
  const worktrees = store((s) => s.worktrees);
  const folderTargets = store((s) => s.folderTargets);
  const folderLinks = store((s) => s.folderLinks);
  const activeWorktreeId = store((s) => s.activeWorktreeId);
  const activeThreadId = store((s) => s.activeThreadId);
  const linked = linkedFolders({
    worktrees,
    folderTargets,
    folderLinks,
    activeWorktreeId: worktreeId || activeWorktreeId,
    activeThreadId,
  });
  const roots = [
    ...worktrees.map((w) => ({
      id: w.id,
      path: w.path,
      isPrimary: w.id === worktreeId,
      isLinkedFolder: false,
    })),
    ...linked.map((w) => ({
      id: w.id,
      path: w.path,
      isPrimary: false,
      isLinkedFolder: true,
    })),
  ];
  return (
    <div className="chat-reply">
      <Markdown
        remarkPlugins={[gfm, cjkStrong]}
        skipHtml
        components={{
          img: ({ alt }) => <span>{alt}</span>,
          a: ({ href, children }) => {
            if (!href) return <>{children}</>;
            if (/^https?:\/\//i.test(href))
              return (
                <a
                  href={href}
                  onClick={(e) => {
                    e.preventDefault();
                    void platform.openExternal(href);
                  }}
                >
                  {children}
                </a>
              );
            const resolved = resolveCitedFileHref(href, roots);
            if (!resolved) return <>{children}</>;
            return (
              <button
                type="button"
                onClick={() => {
                  const s = store.getState();
                  if (resolved.worktreeId && resolved.worktreeId !== s.activeWorktreeId) {
                    s.selectWorktree(resolved.worktreeId);
                  }
                  s.openFileInEditor(
                    resolved.relativePath,
                    resolved.line,
                    resolved.folderId,
                  );
                }}
              >
                {children}
              </button>
            );
          },
          table: ({ children }) => (
            <div className="reply-table">
              <table>{children}</table>
            </div>
          ),
        }}
      >
        {normalizeGluedMarkdownHeadings(text)}
      </Markdown>
    </div>
  );
});

export function streamingText(text: string) {
  // Hide an incomplete question fence as well as its JSON during streaming.
  return text
    .split(/```prover-question/i, 1)[0]
    .replace(/(?:^|\n)```[a-z-]*$/i, (tail) =>
      "```prover-question".startsWith(tail.trimStart().toLowerCase())
        ? ""
        : tail,
    );
}
