import {
  createContext,
  isValidElement,
  memo,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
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
import Markdown, { defaultUrlTransform, type Components } from "react-markdown";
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
import {
  EMPTY_THREAD_DELTAS,
  useStreamingStore,
} from "@/store/useStreamingStore";
import { useBtwQuickAsk } from "@/store/btwQuickAsk";
import { normalizeGluedMarkdownHeadings } from "./markdownAndBtw";
import { splitStreamingMarkdown } from "./streamingMarkdown.logic";
import { resolveCitedFileHref } from "@/lib/workspacePathResolver";
import { platform } from "@/platform";
import { Action, Field } from "@/components/ui/Controls";
import { Modal } from "@/components/ui/Modal";
import { isSafeInlineMediaUrl } from "./toolVisibility.logic";
import { formatClockTime, formatWorkedDuration } from "./eventTimeline.logic";

export { normalizeGluedMarkdownHeadings };

export const MessageActions = memo(function MessageActions({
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
  const [forkOpen, setForkOpen] = useState(false);
  const [forkTitle, setForkTitle] = useState("");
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
        {copied ? <Check size={13} /> : <Copy size={13} />}
      </Action>
      {reply && reply.turn > 0 && !viewOnly && (
        <Action
          type="button"
          aria-label={forkLabel}
          title={
            forkLabel +
            (zh
              ? "（确认后保留至此轮对话，共用当前工作区）"
              : " (confirm to branch through this reply, shared workspace)")
          }
          disabled={forking}
          onClick={() => {
            const currentThread = store
              .getState()
              .threads.find((t) => t.id === threadId);
            const base = currentThread?.title || (zh ? "会话" : "Chat");
            setForkTitle(`↳ ${reply.turn} · ${base}`.slice(0, 120));
            setForkOpen(true);
          }}
        >
          <GitFork size={13} />
        </Action>
      )}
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
          <MessageSquareDashed size={13} />
        </Action>
      )}
      {forkOpen && reply && (
        <Modal
          open
          onClose={() => {
            if (!forking) setForkOpen(false);
          }}
          title={zh ? "确认创建会话分支" : "Branch into new chat?"}
          maxWidthClass="max-w-sm"
        >
          <form
            className="space-y-3"
            data-testid="fork-confirm-dialog"
            onSubmit={async (e) => {
              e.preventDefault();
              if (forking) return;
              setForking(true);
              try {
                await store.getState().forkThread(threadId, reply.id, {
                  title: forkTitle.trim() || undefined,
                });
                setForkOpen(false);
              } finally {
                setForking(false);
              }
            }}
          >
            <p className="text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
              {zh
                ? `将从第 ${reply.turn} 轮回复分支出一条新会话，保留截至此处的对话上下文，工作区文件与 Git 分支保持不变。`
                : `Create a new chat branched at Turn ${reply.turn}. Conversation history up to this point is preserved; workspace files and Git branch remain untouched.`}
            </p>
            <label className="block space-y-1">
              <span className="text-[11.5px] font-medium text-[var(--text-muted)]">
                {zh ? "新分支会话名称" : "New branch chat title"}
              </span>
              <Field
                autoFocus
                value={forkTitle}
                onChange={(e) => setForkTitle(e.target.value)}
                maxLength={140}
                aria-label={zh ? "新分支会话名称" : "New branch chat title"}
              />
            </label>
            <div className="flex items-center justify-end gap-2 pt-1">
              <Action
                type="button"
                disabled={forking}
                onClick={() => setForkOpen(false)}
                className="rounded-lg border border-[var(--border-subtle)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              >
                {zh ? "取消" : "Cancel"}
              </Action>
              <Action
                type="submit"
                disabled={forking}
                className="rounded-lg bg-[var(--btn-primary-bg)] px-3 py-1.5 text-[12px] font-medium text-[var(--btn-primary-fg)] hover:opacity-90 disabled:opacity-50"
              >
                {forking
                  ? zh
                    ? "正在创建…"
                    : "Creating…"
                  : zh
                    ? "确认分支"
                    : "Create branch"}
              </Action>
            </div>
          </form>
        </Modal>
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
          <Pencil size={13} />
        </Action>
      )}
    </div>
  );
});

export function ProgressNote({ ev, worktreeId }: { ev: ThreadEvent<"reasoning">; worktreeId: string }) {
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
  if (note) return <div className="progress-note">
    <div>{header}</div>
    <Reply text={content || summary} worktreeId={worktreeId} />
  </div>;
  if (!content || summary === content)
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

export function LiveStatus({
  threadId,
  startedAt,
}: {
  threadId: string;
  startedAt?: string;
}) {
  const zh = store((s) => s.locale === "zh");
  const streaming = useStreamingStore((s) =>
    Object.values(s.deltas[threadId] ?? EMPTY_THREAD_DELTAS).some(Boolean),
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
  const startMs = startedAt ? Date.parse(startedAt) : NaN;
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (streaming || !Number.isFinite(startMs)) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [startMs, streaming]);
  if (streaming) return null;
  const startClock = formatClockTime(startedAt);
  const elapsedMs = Number.isFinite(startMs) ? Math.max(0, nowMs - startMs) : 0;
  const elapsed = elapsedMs >= 1000 ? formatWorkedDuration(elapsedMs) : "";
  return (
    <div role="status" className="live-step" data-testid="turn-live-timing">
      {thinking ? (
        <Brain size={15} className="animate-pulse" />
      ) : (
        <Activity size={15} className="animate-pulse" />
      )}
      <span>
        {thinking
          ? zh
            ? "正在思考…"
            : "Thinking…"
          : zh
            ? "正在处理…"
            : "Working…"}
      </span>
      {startClock && (
        <span className="font-mono-num text-[11px] text-[var(--text-muted)]">
          · {zh ? "开始" : "Started"} {startClock}
          {elapsed ? ` · ${zh ? "已运行 " : ""}${elapsed}` : ""}
        </span>
      )}
    </div>
  );
}

function ReplyCodeBlock({ children }: { children?: ReactNode }) {
  const zh = store((s) => s.locale === "zh");
  const [copied, setCopied] = useState(false);
  let lang = "";
  let rawCode = "";
  const child = Array.isArray(children) ? children[0] : children;
  if (isValidElement<{ className?: string; children?: ReactNode }>(child)) {
    const cls = child.props.className ?? "";
    const m = cls.match(/language-([\w+-]+)/i);
    if (m) lang = m[1];
    rawCode = String(child.props.children ?? "").replace(/\n$/, "");
  }
  return (
    <div className="reply-code-block">
      <div className="reply-code-head">
        <span className="font-mono-num">{lang || "code"}</span>
        <button
          type="button"
          className="reply-code-copy"
          onClick={() => {
            void platform.clipboard.writeText(rawCode).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1400);
            });
          }}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? (zh ? "已复制" : "Copied") : zh ? "复制" : "Copy"}</span>
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  );
}

const ReplyWorktreeContext = createContext<string>("");

function resolveWorkspaceRootsLazy(worktreeId: string) {
  const s = store.getState();
  const linked = linkedFolders({
    worktrees: s.worktrees,
    folderTargets: s.folderTargets,
    folderLinks: s.folderLinks,
    activeWorktreeId: worktreeId || s.activeWorktreeId,
    activeThreadId: s.activeThreadId,
  });
  return [
    ...s.worktrees.map((w) => ({
      id: w.id,
      path: w.path,
      isPrimary: w.id === (worktreeId || s.activeWorktreeId),
      isLinkedFolder: false,
    })),
    ...linked.map((w) => ({
      id: w.id,
      path: w.path,
      isPrimary: false,
      isLinkedFolder: true,
    })),
  ];
}

function ReplyLink({
  href,
  children,
}: {
  href?: string;
  children?: ReactNode;
}) {
  const worktreeId = useContext(ReplyWorktreeContext);
  if (!href) return <>{children}</>;
  if (/^https?:\/\//i.test(href)) {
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
  }
  const trimmed = href.trim();
  if (
    !trimmed ||
    trimmed.startsWith("#") ||
    /^(?:mailto|tel|javascript|data):/i.test(trimmed) ||
    /(^|\/)\.\.(\/|$)/.test(trimmed)
  ) {
    return <>{children}</>;
  }
  // For absolute/file:// paths, verify lazily against current roots snapshot (0 Zustand subscriptions).
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("file://") ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    if (!resolveCitedFileHref(trimmed, resolveWorkspaceRootsLazy(worktreeId))) {
      return <>{children}</>;
    }
  }
  return (
    <button
      type="button"
      onClick={() => {
        const resolved = resolveCitedFileHref(
          href,
          resolveWorkspaceRootsLazy(worktreeId),
        );
        if (!resolved) return;
        const s = store.getState();
        if (resolved.worktreeId && resolved.worktreeId !== s.activeWorktreeId) {
          void s.selectWorktree(resolved.worktreeId);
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
}

const REMARK_PLUGINS = [gfm, cjkStrong];

const REPLY_URL_TRANSFORM = (url: string) =>
  isSafeInlineMediaUrl(url) ? url : defaultUrlTransform(url);

const MARKDOWN_COMPONENTS: Components = {
  img: ({ src, alt }) =>
    src && isSafeInlineMediaUrl(src) ? (
      <img
        src={src}
        alt={alt || "Image"}
        className="my-2 max-h-72 max-w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] object-contain"
        loading="lazy"
      />
    ) : (
      <span>{alt}</span>
    ),
  pre: ({ children }) => <ReplyCodeBlock>{children}</ReplyCodeBlock>,
  a: ({ href, children }) => <ReplyLink href={href}>{children}</ReplyLink>,
  table: ({ children }) => (
    <div className="reply-table">
      <table>{children}</table>
    </div>
  ),
};

const MarkdownBlock = memo(function MarkdownBlock({
  markdown,
}: {
  markdown: string;
}) {
  return (
    <Markdown
      remarkPlugins={REMARK_PLUGINS}
      urlTransform={REPLY_URL_TRANSFORM}
      skipHtml
      components={MARKDOWN_COMPONENTS}
    >
      {markdown}
    </Markdown>
  );
});

export const StreamingReply = memo(function StreamingReply({
  text,
  worktreeId,
}: {
  text: string;
  worktreeId: string;
}) {
  const normalized = useMemo(() => normalizeGluedMarkdownHeadings(text), [text]);
  const { stableBlocks, activeTail } = useMemo(
    () => splitStreamingMarkdown(normalized),
    [normalized],
  );
  return (
    <ReplyWorktreeContext.Provider value={worktreeId}>
      <div className="chat-reply">
        {stableBlocks.map((block, idx) => (
          <MarkdownBlock key={idx} markdown={block} />
        ))}
        {activeTail && <MarkdownBlock markdown={activeTail} />}
      </div>
    </ReplyWorktreeContext.Provider>
  );
});

// Render safe data: images natively while blocking arbitrary untrusted remote hosts.
// Subscribes to 0 Zustand slices; workspace file roots resolve lazily on link click.
export const Reply = memo(function Reply({
  text,
  worktreeId,
  streaming = false,
}: {
  text: string;
  worktreeId: string;
  streaming?: boolean;
}) {
  const normalized = useMemo(
    () => (streaming ? "" : normalizeGluedMarkdownHeadings(text)),
    [streaming, text],
  );
  if (streaming) {
    return <StreamingReply text={text} worktreeId={worktreeId} />;
  }
  return (
    <ReplyWorktreeContext.Provider value={worktreeId}>
      <div className="chat-reply">
        <MarkdownBlock markdown={normalized} />
      </div>
    </ReplyWorktreeContext.Provider>
  );
});

export { streamingReplyText as streamingText } from "./eventTimeline.logic";
