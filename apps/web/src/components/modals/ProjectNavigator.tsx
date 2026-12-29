import { openStarter } from "@/shortcuts/starter";
import { useEffect, useId, useRef, useState } from "react";
import {
  CaseSensitive,
  Check,
  FileText,
  Folder,
  GitBranch,
  LoaderCircle,
  Search,
} from "lucide-react";
import { features } from "@/platform/workspaces";
import {
  useWorkbenchStore as store,
  type WorkbenchState,
} from "@/store/useWorkbenchStore";
import { shortcuts } from "@/shortcuts/registry.logic";
import { Modal } from "../ui/Modal";
import { keepScratch, scratchText, starterDrafts } from "@/store/starterDrafts";
import { Action, Field, TextField } from "../ui/Controls";
import {
  type JumpMode,
  type Entry,
  treeChoices,
  nextChoice,
  appendSearchPage,
} from "./projectNavigator.logic";
import "./projectNavigator.css";

type Request = NonNullable<WorkbenchState["navigatorRequest"]>;
type Page = {
  items: Entry[];
  omitted?: number;
  branches?: string[];
  skipped?: number;
  next?: string;
  truncated?: boolean;
};
const empty: Page = { items: [] };
const close = () => store.setState({ navigatorRequest: undefined });

export default function ProjectNavigator({ request }: { request: Request }) {
  const current = store((s) => s.activeWorktreeId);
  const host = store((s) => s.activeNodeId);
  const trees = store((s) => s.worktrees);
  const repos = store((s) => s.repos);
  const transport = store((s) => s.transport);
  const control = store((s) => s.access === "control");
  const zh = store((s) => s.locale === "zh");
  const t = (cn: string, en: string) => (zh ? cn : en);
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [mode, setMode] = useState<JumpMode>(request.mode);
  const assigning = mode === "chat.unassigned";
  const [prompt, draft] = useState(() =>
    host && assigning ? scratchText(host) : "",
  );
  const [saving, save] = useState(false);
  const [warning, warn] = useState("");
  const [text, setText] = useState("");
  const [sensitive, toggle] = useState(false);
  const [composing, compose] = useState(false);
  const [active, highlight] = useState(0);
  const [refresh, retry] = useState(0);
  const [loading, wait] = useState(false);
  const [error, fail] = useState("");
  const [page, show] = useState<Page>(empty);
  const run = useRef(0);
  const tree = trees.find(
    (w) => w.id === request.worktreeId && w.status === "ready",
  );
  const repoId = tree?.repoId;
  const fileMode = mode === "project.search" || mode === "file.open";
  const body = mode === "project.search";
  const branch = mode === "branch";
  const valid =
    !!host &&
    (!assigning || control) &&
    current === request.worktreeId &&
    ((!fileMode && !branch) || !!tree);
  const query = fileMode ? text : "";
  const bytes = body ? new TextEncoder().encode(query).length : 0;
  const problem =
    bytes > 256
      ? t("搜索内容最多 256 字节", "Search text cannot exceed 256 bytes")
      : undefined;
  const emptyText = body && !query.trim();
  const label = (kind: JumpMode) =>
    shortcuts.find((rule) => rule.action === kind)?.[zh ? "zh" : "en"] ?? "";
  const names = new Map(repos.map((r) => [r.id, r.name]));
  const gone = () =>
    store.getState().transport !== transport ||
    store.getState().activeWorktreeId !== request.worktreeId ||
    store.getState().navigatorRequest !== request;

  async function load(previous?: Page) {
    if (!tree || gone()) return;
    const seq = ++run.current;
    wait(true);
    fail("");
    const fresh = () => seq === run.current && !gone();
    try {
      if (branch) {
        const { branches } = await transport.call("git.branches", {
          repoId: tree.repoId,
        });
        if (fresh()) show({ items: [], branches });
      } else if (body) {
        const response = await transport.call("fs.searchText", {
          worktreeId: tree.id,
          query,
          caseSensitive: sensitive,
          cursor: previous?.next,
        });
        if (fresh()) {
          const more = response.matches.map(
            (hit): Entry => ({ kind: "file", path: hit.path, hit }),
          );
          const { items, omitted, firstNew } = appendSearchPage(previous, more);
          show({
            items,
            omitted,
            next: response.nextCursor,
            skipped: (previous?.skipped ?? 0) + response.skipped,
            truncated: response.truncated,
          });
          if (previous && more.length) highlight(firstNew);
        }
      } else {
        const { files } = await transport.call("fs.searchFiles", {
          worktreeId: tree.id,
          query,
          limit: 100,
        });
        if (fresh())
          show({ items: files.map((f) => ({ kind: "file", path: f.path })) });
      }
    } catch {
      if (fresh())
        fail(
          zh
            ? "无法继续搜索，请刷新后重试。"
            : "Search interrupted. Refresh the results to try again.",
        );
    } finally {
      if (fresh()) wait(false);
    }
  }

  useEffect(() => {
    if (!valid) {
      close();
      return;
    }
    run.current++;
    show(empty);
    fail("");
    highlight(0);
    const required =
      (fileMode || branch) && !emptyText && !problem && !composing;
    wait(!!required);
    if (!required) return;
    const handle = setTimeout(() => void load(), query ? 165 : 0);
    return () => {
      run.current++;
      clearTimeout(handle);
    };
  }, [
    transport,
    mode,
    query,
    repoId,
    valid,
    composing,
    problem,
    sensitive,
    refresh,
  ]);

  const choices = fileMode
    ? page.items
    : treeChoices(
        trees,
        names,
        current,
        text,
        branch && repoId
          ? {
              repoId,
              names: page.branches ?? [],
              allowNew: control && features.worktree,
            }
          : undefined,
      );
  const index = Math.max(0, Math.min(active, choices.length - 1));
  const option = id + "-" + index;
  useEffect(() => {
    document.getElementById(option)?.scrollIntoView({ block: "nearest" });
  }, [option, choices.length, page.omitted]);

  async function assign(worktree: string, repo: string) {
    if (!host || !prompt.trim() || saving) return;
    save(true);
    warn("");
    const allowed = () => {
      const state = store.getState();
      return (
        !gone() &&
        state.access === "control" &&
        state.worktrees.some(
          (tree) =>
            tree.id === worktree &&
            tree.repoId === repo &&
            tree.status === "ready",
        )
      );
    };
    const result = await starterDrafts.assign(
      host,
      worktree,
      repo,
      prompt,
      allowed,
    );
    if (gone()) return;
    save(false);
    if (!allowed()) {
      warn(
        t(
          "目标工作区已变更，请重新选择。",
          "Destination changed. Choose a workspace again.",
        ),
      );
      return;
    }
    if (result === "ok") {
      store.setState((s) => ({
        navigatorRequest: undefined,
        starterRevision: (s.starterRevision ?? 0) + 1,
      }));
      openStarter(worktree);
    } else {
      warn(
        result === "occupied"
          ? t(
              "此工作区已有草稿。请选择其他工作区，或先处理原稿。",
              "This workspace already has a draft. Choose another or finish the existing one.",
            )
          : t(
              "无法保存到目标工作区，草稿仍保留在此窗口。",
              "Could not save to that workspace. This draft is still in this window.",
            ),
      );
    }
  }
  function pick(row?: Entry) {
    if (!row || !valid || composing || gone()) return;
    const s = store.getState();
    if (row.kind === "file") {
      close();
      if (s.workspaceView !== "chat") s.setWorkspaceView("chat");
      s.openFileInEditor(row.path, row.hit?.line);
    } else if (row.kind === "existing") {
      if (
        !s.worktrees.some((w) => w.id === row.tree.id && w.status === "ready")
      )
        return;
      if (assigning) {
        void assign(row.tree.id, row.tree.repoId);
        return;
      }
      close();
      if (
        s.activeWorktreeId !== row.tree.id ||
        s.roverOpen ||
        s.workspaceView !== "chat"
      )
        void s.selectWorktree(row.tree.id, true);
    } else if (
      s.access === "control" &&
      features.worktree &&
      repoId === row.repoId &&
      !s.worktrees.some((w) => w.repoId === row.repoId && w.branch === row.name)
    ) {
      store.setState({
        navigatorRequest: undefined,
        newWorktreeOpen: true,
        branchIntent: { repoId: row.repoId, branch: row.name },
      });
    }
  }
  const title = label(mode);
  if (!valid) return null;
  return (
    <Modal
      open
      onClose={close}
      title={title}
      subtitle={
        assigning
          ? t(
              "内容保留在此窗口。选定项目后继续编辑，首次发送才会创建会话。",
              "Kept in this window. Choose a project to continue editing. A chat starts only when you send.",
            )
          : tree && mode !== "workspace"
            ? [names.get(tree.repoId), tree.branch].filter(Boolean).join(" · ")
            : undefined
      }
    >
      <div className="project-jump">
        {assigning && host && (
          <>
            <TextField
              autoFocus
              aria-label={t("未分配草稿", "Unassigned draft")}
              placeholder={t("先写下想做的事…", "Describe the task…")}
              value={prompt}
              rows={4}
              disabled={saving}
              onChange={(e) => {
                draft(e.target.value);
                keepScratch(host, e.target.value);
                warn("");
              }}
            />
            <strong>{t("选择目标工作区", "Choose a destination")}</strong>
            {warning && <p role="alert">{warning}</p>}
          </>
        )}
        <div className="jump-field">
          <Search size={16} aria-hidden />
          <Field
            autoFocus={!assigning}
            ref={input}
            role="combobox"
            aria-controls={id}
            aria-expanded={true}
            aria-label={title}
            aria-autocomplete="list"
            aria-activedescendant={choices.length ? option : undefined}
            value={text}
            maxLength={512}
            placeholder={
              body
                ? t("输入要查找的文字", "Search for text")
                : branch
                  ? t("筛选本地分支", "Filter local branches")
                  : fileMode
                    ? t("输入文件名或路径", "Type a file name or path")
                    : t("输入项目或分支名", "Filter by project or branch")
            }
            onCompositionStart={() => compose(true)}
            onCompositionEnd={() => compose(false)}
            onChange={(e) => {
              setText(e.target.value);
              highlight(0);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229 || composing)
                return;
              if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                e.preventDefault();
                highlight(
                  nextChoice(
                    index,
                    choices.length,
                    e.key === "ArrowDown" ? 1 : -1,
                  ),
                );
              } else if (e.key === "Enter" && !e.repeat) {
                e.preventDefault();
                pick(choices[index]);
              }
            }}
          />
          {body && (
            <Action
              type="button"
              aria-label={t("区分大小写", "Match case")}
              aria-pressed={sensitive}
              onClick={() => {
                toggle(!sensitive);
                input.current?.focus();
              }}
            >
              <CaseSensitive size={17} />
            </Action>
          )}
        </div>
        {fileMode && (
          <div className="jump-modes">
            {(["file.open", "project.search"] as const).map((k) => (
              <Action
                key={k}
                type="button"
                aria-pressed={k === mode}
                onClick={() => {
                  setMode(k);
                  input.current?.focus();
                }}
              >
                {k === "file.open"
                  ? t("文件名", "File names")
                  : t("内容", "Contents")}
              </Action>
            ))}
          </div>
        )}
        <div
          className="jump-options"
          id={id}
          role="listbox"
          aria-label={title}
          aria-busy={loading}
        >
          {choices.map((row, i) => {
            const path = row.kind === "file" ? row.path : "";
            const split = path.lastIndexOf("/");
            const hit = row.kind === "file" ? row.hit : undefined;
            const existing = row.kind === "existing" ? row.tree : undefined;
            const name =
              row.kind === "file"
                ? path.slice(split + 1)
                : branch && existing
                  ? existing.branch
                  : row.name;
            const detail =
              row.kind === "file"
                ? path.slice(0, split < 0 ? 0 : split)
                : row.kind === "new"
                  ? t("在新工作树打开…", "Open in a new worktree…")
                  : branch
                    ? row.name
                    : existing?.branch;
            const Icon = fileMode ? FileText : branch ? GitBranch : Folder;
            return (
              <div
                key={i}
                id={id + "-" + i}
                role="option"
                aria-disabled={assigning && (!prompt.trim() || saving)}
                aria-selected={index === i}
                onPointerMove={(e) => {
                  if (
                    e.pointerType === "mouse" &&
                    active !== i &&
                    (e.movementX || e.movementY)
                  )
                    highlight(i);
                }}
                onClick={() => pick(row)}
                title={path || name}
              >
                <Icon size={16} aria-hidden />
                <div>
                  <div className="jump-label">
                    <strong dir="auto">{name}</strong>
                    {hit && <span>:{hit.line}</span>}
                    {detail && <small dir="auto">{detail}</small>}
                  </div>
                  {hit && (
                    <code>
                      <bdi>{hit.before}</bdi>
                      <mark>{hit.matched}</mark>
                      <bdi>{hit.after}</bdi>
                    </code>
                  )}
                </div>
                {row.kind === "existing" && row.current && (
                  <Check
                    size={15}
                    aria-label={t("当前工作区", "Current workspace")}
                  />
                )}
              </div>
            );
          })}
        </div>
        {!choices.length && !loading && !error && (
          <p role="status">
            {problem ||
              (assigning && !trees.some((w) => w.status === "ready")
                ? t(
                    "请先打开项目，再回到此草稿。",
                    "Open a project, then return to this draft.",
                  )
                : emptyText
                  ? t(
                      "搜索当前工作区内的文本文件",
                      "Search text files in this workspace",
                    )
                  : page.next
                    ? t("本页未找到匹配", "No matches on this page")
                    : t("没有匹配结果", "No results"))}
          </p>
        )}
        {error && (
          <div role="alert">
            {error}{" "}
            <Action onClick={() => retry(refresh + 1)}>
              {t("重试", "Retry")}
            </Action>
          </div>
        )}
        <div className="jump-foot">
          {loading ? (
            <LoaderCircle className="animate-spin" size={14} />
          ) : (
            <span role="status">
              {choices.length > 0 &&
                t("匹配 ", "Matches ") +
                  (page.omitted
                    ? page.omitted + 1 + "–" + (page.omitted + choices.length)
                    : choices.length)}
              {body &&
                !!page.skipped &&
                t(" · 已跳过 ", " · Skipped ") + page.skipped}
            </span>
          )}
          {!!page.omitted && !error && (
            <Action disabled={loading} onClick={() => retry(refresh + 1)}>
              {t("回到首批", "First page")}
            </Action>
          )}
          {page.next && !error && (
            <Action disabled={loading} onClick={() => void load(page)}>
              {t("继续搜索", "Search more")}
            </Action>
          )}
          {!loading && !page.next && !page.omitted && !!choices.length && (
            <span className="jump-hint">
              ↑ ↓ {t("选择", "Select")}　↵ {t("打开", "Open")}
            </span>
          )}
        </div>
        {body && !emptyText && (
          <small>
            {t(
              "按行匹配。跳过敏感路径、链接、二进制和超过 2 MiB 的文件。",
              "One result per line. Skips sensitive paths, links, binary files and files over 2 MiB.",
            )}
            {page.truncated &&
              t(" 已到达文件扫描上限。", " File list was capped.")}
          </small>
        )}
      </div>
    </Modal>
  );
}
