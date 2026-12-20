import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ContextAttachment } from "@prism-rover/protocol";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { Action, Choice, Field } from "../ui/Controls";
import { FileText, Search, Check } from "lucide-react";
import { Modal } from "../ui/Modal";

const sensitive =
  /(^|[\\/])(\.git|\.ssh|\.aws|\.gnupg|\.env.*|\.npmrc|\.netrc|\.pypirc|id_(rsa|ed25519).*|.*(?:secret|credentials|token).*|.*\.(?:key|p12|pfx|pem|kdbx))($|[\\/])/i;
const limit = 12000;
export function ProjectReference({
  target,
  local,
  add,
  close,
  initialRepo,
  provider,
}: {
  provider: string;
  initialRepo?: string;
  target: string;
  local: boolean;
  add: (a: ContextAttachment) => void;
  close: () => void;
}) {
  const zh = store((s) => s.locale === "zh");
  const transport = store((s) => s.transport);
  const repos = store((s) => s.repos);
  const trees = store((s) => s.worktrees);
  const threads = store((s) => s.threads);
  const repo = trees.find((w) => w.id === target)?.repoId;
  const sources = trees.filter((w) =>
    local
      ? w.id === target
      : w.repoId !== repo &&
        w.status === "ready" &&
        repos.some((r) => r.id === w.repoId),
  );
  const [choice, choose] = useState(
    () => sources.find((t) => t.repoId === initialRepo)?.id ?? "",
  );
  const source = choice ? sources.find((w) => w.id === choice) : sources[0];
  const id = source?.id;
  const name = (w: (typeof trees)[number]) =>
    repos.find((r) => r.id === w.repoId)?.name + " / " + w.branch;
  const [session, select] = useState("");
  const [query, search] = useState("");
  const [paths, list] = useState<string[]>([]);
  const [message, setMessage] = useState("");
  const [data, load] = useState<
    {
      label: string;
      text: string;
      event?: string;
      cursor?: number;
      revision?: string;
    }[]
  >([]);
  const [grant, permit] = useState(false);
  const [before, page] = useState<number[]>([]);
  const [idx, pick] = useState(0);
  const [file, read] = useState("");
  const [range, lines] = useState([1, 1]);
  const current = data[idx];
  const results = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const list = results.current;
    const selected = list?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!list || !selected || !current) return;
    const sync = () => {
      const row = selected.getBoundingClientRect();
      const box = list.getBoundingClientRect();
      if (row.bottom > box.bottom) list.scrollTop += row.bottom - box.bottom;
      else if (row.top < box.top) list.scrollTop += row.top - box.top;
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(list);
    return () => observer.disconnect();
  }, [current, file]);
  const all = current?.text.split("\n") ?? [];
  const [start = 1, end = 1] = range;
  const excerpt = all.slice(start - 1, end).join("\n");
  const valid =
    Number.isInteger(start) &&
    Number.isInteger(end) &&
    start > 0 &&
    start <= end &&
    end <= all.length &&
    excerpt.trim() &&
    excerpt.length <= limit;
  function reset() {
    page([]);
    permit(false);
    read("");
    load([]);
    pick(0);
    list([]);
    setMessage("");
  }
  useEffect(() => {
    if (!id) return;
    let alive = true;
    const timer = setTimeout(
      async () => {
        setMessage("…");
        try {
          let next: typeof data = [];
          if (session) {
            const result = await transport.call("reference.preview", {
              worktreeId: id,
              threadId: session,
              before: before.at(-1),
            });
            next = (result.messages ?? []).map((e) => ({
              label:
                "#" +
                e.turn +
                " " +
                (e.kind === "user_message" ? (zh ? "用户" : "User") : "Agent"),
              text: e.text,
              event: e.id,
              cursor: e.eventId,
            }));
          } else if (file) {
            const result = await transport.call("reference.preview", {
              worktreeId: id,
              path: file,
            });
            next = [
              {
                label: file,
                text: result.content ?? "",
                revision: result.revision,
              },
            ];
          } else {
            const result = await transport.call("fs.searchFiles", {
              worktreeId: id,
              query,
              limit: 80,
            });
            if (!alive) return;
            const items = result.files
              .filter(
                (f) =>
                  local ||
                  (!sensitive.test(f.path) && (f.size ?? 0) <= 512 * 1024),
              )
              .map((f) => f.path);
            list(items);
            setMessage(
              items.length ? "" : zh ? "没有可用文件" : "No eligible files",
            );
            return;
          }
          if (!alive) return;
          load(next);
          pick(0);
          lines([1, Math.min(40, next[0]?.text.split("\n").length ?? 1)]);
          setMessage(next.length ? "" : zh ? "没有可引用消息" : "No messages");
        } catch {
          if (alive)
            setMessage(
              zh
                ? "无法读取，请选择 512 KB 以内的文本或有效会话。"
                : "Choose a text file up to 512 KB or an available session.",
            );
        }
      },
      file || session ? 0 : 140,
    );
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [id, file, session, query, transport, zh, local, before]);
  const title = local
    ? zh
      ? "工作区文件"
      : "Workspace files"
    : zh
      ? "引用其他项目"
      : "Reference another project";
  return (
    <Modal
      open
      onClose={close}
      title={title}
      subtitle={
        grant
          ? zh
            ? "授权助手在本轮读取所选行的最新内容，可随时撤销后续读取。"
            : "Allow live reads of these lines during this turn. Revoke at any time."
          : local
            ? undefined
            : zh
              ? "仅发送选中行的快照。内容将保存在目标草稿和会话中，发送前请排除敏感信息。"
              : "Only selected lines are shared. They are saved in the target draft and chat. Check for secrets."
      }
    >
      <div className="project-reference" data-preview={!!current || undefined}>
        {!source ? (
          <p>
            {zh
              ? "请先在同一主机打开另一个项目。"
              : "Open another project on this host first."}
          </p>
        ) : (
          <>
            {!local && (
              <div className="ref-source">
                <Choice
                  aria-label={zh ? "来源项目" : "Source project"}
                  value={id}
                  onChange={(e) => {
                    reset();
                    choose(e.target.value);
                    select("");
                    search("");
                  }}
                >
                  {sources.map((w) => (
                    <option key={w.id} value={w.id}>
                      {name(w)}
                    </option>
                  ))}
                </Choice>
                <Choice
                  aria-label={zh ? "来源内容" : "Source content"}
                  value={session}
                  onChange={(e) => {
                    reset();
                    select(e.target.value);
                  }}
                >
                  <option value="">{zh ? "项目文件" : "Project files"}</option>
                  {threads
                    .filter((t) => t.worktreeId === id)
                    .map((t) => (
                      <option key={t.id} value={t.id}>
                        {zh ? "会话" : "Chat"} · {t.title}
                      </option>
                    ))}
                </Choice>
              </div>
            )}
            {!session && (
              <>
                <label className="ref-search">
                  <Search size={16} aria-hidden />
                  <Field
                    aria-label={zh ? "搜索文件" : "Find file"}
                    type="search"
                    value={query}
                    placeholder={zh ? "搜索文件" : "Find file"}
                    onChange={(e) => {
                      reset();
                      search(e.target.value);
                    }}
                  />
                </label>
                <div
                  ref={results}
                  className="ref-items"
                  role="group"
                  aria-label={zh ? "文件列表" : "Files"}
                >
                  {paths.map((path) => (
                    <Action
                      key={path}
                      title={path}
                      aria-label={path}
                      type="button"
                      aria-pressed={file === path}
                      onClick={() => {
                        if (local) {
                          add({ type: "file", path, label: path });
                          close();
                          return;
                        }
                        if (file !== path) {
                          load([]);
                          permit(false);
                          read(path);
                        }
                      }}
                    >
                      <FileText size={16} aria-hidden />
                      <span>{path.slice(path.lastIndexOf("/") + 1)}</span>
                      <small dir="auto">
                        {path.slice(0, Math.max(0, path.lastIndexOf("/")))}
                      </small>
                      {file === path && <Check size={15} aria-hidden />}
                    </Action>
                  ))}
                </div>
              </>
            )}
            {message && <p role="status">{message}</p>}
            {session && (
              <div className="ref-lines">
                <Action
                  disabled={!before.length}
                  onClick={() => {
                    load([]);
                    page(before.slice(0, -1));
                  }}
                >
                  {zh ? "较新消息" : "Newer"}
                </Action>
                <Action
                  disabled={data.length < 30}
                  onClick={() => {
                    page([...before, data.at(-1)!.cursor!]);
                    load([]);
                  }}
                >
                  {zh ? "较早消息" : "Older"}
                </Action>
              </div>
            )}
            {current && (
              <>
                {file && provider === "api" && (
                  <Choice
                    aria-label={zh ? "引用方式" : "Reference mode"}
                    value={grant ? "grant" : "snapshot"}
                    onChange={(e) => permit(e.target.value === "grant")}
                  >
                    <option value="snapshot">
                      {zh ? "选中行快照" : "Snapshot"}
                    </option>
                    <option value="grant">
                      {zh
                        ? "本轮按需只读 · 最多 8 次 / 30 分钟"
                        : "Live read for this turn · 8 reads / 30 min"}
                    </option>
                  </Choice>
                )}
                <div className="ref-details">
                  {file && <strong title={file}>{file}</strong>}
                  <small>{zh ? "接收助手" : "Recipient"} · {provider}</small>
                </div>
                {session && (
                  <Choice
                    aria-label={zh ? "选择消息" : "Choose message"}
                    value={idx}
                    onChange={(e) => {
                      const n = Number(e.target.value);
                      pick(n);
                      lines([
                        1,
                        Math.min(40, data[n]!.text.split("\n").length),
                      ]);
                    }}
                  >
                    {data.map((m, i) => (
                      <option key={i} value={i}>
                        {m.label} · {m.text.slice(0, 60)}
                      </option>
                    ))}
                  </Choice>
                )}
                <div className="ref-lines ref-range">
                  {zh ? "行" : "Lines"}
                  <Field
                    aria-label={zh ? "起始行" : "From"}
                    type="number"
                    min={1}
                    max={all.length}
                    value={start || ""}
                    onChange={(e) => lines([Number(e.target.value), end])}
                  />
                  –
                  <Field
                    aria-label={zh ? "结束行" : "To"}
                    type="number"
                    min={1}
                    max={all.length}
                    value={end || ""}
                    onChange={(e) => lines([start, Number(e.target.value)])}
                  />{" "}
                  / {all.length}
                </div>
                <pre>{excerpt.slice(0, limit)}</pre>
                <div className="ref-lines">
                  {excerpt.length} / {limit}
                  <Action
                    disabled={!valid}
                    onClick={() => {
                      const label =
                        name(source) +
                        " · " +
                        (session
                          ? (threads.find((t) => t.id === session)?.title ??
                              "") + " "
                          : "") +
                        current.label +
                        " L" +
                        start +
                        "–" +
                        end;
                      add({
                        type: grant ? "grant" : "project",
                        sourceId: id,
                        sourcePath: file || undefined,
                        sourceRevision: current.revision,
                        sourceThread: session || undefined,
                        sourceEvent: current.event,
                        label,
                        lineStart: start,
                        lineEnd: end,
                        snippet: grant ? undefined : excerpt,
                      });
                      close();
                    }}
                  >
                    {grant
                      ? zh
                        ? "授权本轮读取"
                        : "Grant this turn"
                      : zh
                        ? "引用选中行"
                        : "Attach selected lines"}
                  </Action>
                </div>
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
