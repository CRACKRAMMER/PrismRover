import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Plus,
  Search,
  ChevronDown,
  ChevronUp,
  FileCode2,
} from "lucide-react";
import type {
  GitDiffResult,
  GitFileDiff,
  GitFileStatus,
} from "@prism-rover/protocol";
import { Action, Field } from "@/components/ui/Controls";
import { useT, useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import {
  indexPaths,
  type WorkspaceDiff,
  reviewIdentity,
} from "./gitReview.logic";

/** Loading one file must never turn a previous selection into a review of a
 * different checkout. Index identity changes after a filesystem refresh. */
export function useSelectedPatch(
  index: WorkspaceDiff | undefined,
  selected: string | null,
  checkpointId?: string,
) {
  const host = store((s) => s.transport);
  const [attempt, retry] = useState(0);
  const file = index?.files.find((f) => f.path === selected) ?? index?.files[0];
  const [ready, setReady] = useState<{
    index: GitDiffResult;
    file: GitFileDiff;
  }>();
  useEffect(() => {
    if (!index || file?.preview !== "deferred") return;
    let disposed = false;
    const apply = (next?: GitFileDiff) => {
      if (disposed || host !== store.getState().transport) return;
      setReady({ index, file: next ?? { ...file, preview: "unavailable" } });
    };
    // Avoid queuing a request per key when arrowing through the list.
    const delay = setTimeout(() => {
      const request = checkpointId
        ? host.call("checkpoint.diff", { checkpointId, path: file.path })
        : host.call("git.diff", {
            worktreeId: index.worktreeId,
            baseRef: index.baseRef,
            staged: index.staged,
            ignoreWhitespace: index.ignoreWhitespace,
            expected: index.stagedSnapshot
              ? reviewIdentity(index.stagedSnapshot)
              : undefined,
            path: file.path,
          });
      void request.then(
        (result) => apply(result.files.find((f) => f.path === file.path)),
        () => apply(),
      );
    }, 55);
    return () => {
      disposed = true;
      clearTimeout(delay);
    };
  }, [index, file, host, checkpointId, attempt]);
  const active =
    file?.preview === "deferred" &&
    ready &&
    ready.index === index &&
    ready.file.path === file.path
      ? ready.file
      : file;
  const display = useMemo(() => {
    if (!index || !active || file === active) return index;
    return {
      ...index,
      files: index.files.map((f) => (f.path === active.path ? active : f)),
    };
  }, [index, file, active]);
  return {
    active,
    display,
    retry: () => {
      setReady(undefined);
      retry((n) => n + 1);
    },
  };
}

const pageSize = 80;
export function ReviewFileList({
  diff,
  activePath,
  files,
  allowWrites,
  onSelect,
}: {
  diff: GitDiffResult;
  activePath?: string;
  files: Map<string, GitFileStatus>;
  allowWrites: boolean;
  onSelect?: (path: string) => void;
}) {
  const t = useT();
  const zh = store((s) => s.locale === "zh");
  const setSelected = store((s) => s.setSelectedDiffFile);
  const select = onSelect ?? setSelected;
  const stage = store((s) => s.stageFiles);
  const list = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(() =>
    Math.floor(
      Math.max(
        0,
        diff.files.findIndex((f) => f.path === activePath),
      ) / pageSize,
    ),
  );
  const shown = useMemo(() => {
    const term = query.trim().toLowerCase();
    return term
      ? diff.files.filter(
          (f) =>
            f.path.toLowerCase().includes(term) ||
            f.oldPath?.toLowerCase().includes(term),
        )
      : diff.files;
  }, [diff.files, query]);
  const last = Math.max(0, Math.ceil(shown.length / pageSize) - 1);
  const index = Math.min(last, page);
  const group = shown.slice(index * pageSize, (index + 1) * pageSize);
  const open = (next: number) => {
    const file = shown[next];
    if (!file) return;
    setPage(Math.floor(next / pageSize));
    select(file.path);
    requestAnimationFrame(() =>
      list.current
        ?.querySelector<HTMLElement>('.review-file-items [aria-current="true"]')
        ?.focus({ preventScroll: false }),
    );
  };
  return (
    <div ref={list} className="review-files" data-testid="review-files">
      {(diff.files.length > 12 || query) && (
        <div className="review-file-search">
          <Search size={15} />
          <Field
            value={query}
            type="search"
            placeholder={zh ? "筛选文件" : "Filter files"}
            aria-label={zh ? "筛选文件" : "Filter files"}
            onKeyDown={(ev) => {
              if (!ev.nativeEvent.isComposing && ev.key === "Enter") {
                ev.preventDefault();
                open(0);
              }
            }}
            onChange={(ev) => {
              setQuery(ev.target.value);
              setPage(0);
            }}
          />
          <small>{shown.length}</small>
          {last > 0 && (
            <>
              <Action
                type="button"
                disabled={!index}
                aria-label={zh ? "上一页" : "Previous page"}
                onClick={() => setPage(index - 1)}
              >
                <ChevronUp size={14} />
              </Action>
              <small>
                {index + 1}/{last + 1}
              </small>
              <Action
                type="button"
                disabled={index === last}
                aria-label={zh ? "下一页" : "Next page"}
                onClick={() => setPage(index + 1)}
              >
                <ChevronDown size={14} />
              </Action>
            </>
          )}
        </div>
      )}
      <div className="review-file-items" key={index}>
        {group.length === 0 && (
          <p>{zh ? "没有匹配的文件" : "No matching files"}</p>
        )}
        {group.map((f, i) => {
          const entry = files.get(f.path);
          const staged =
            diff.staged || (diff.baseRef === "HEAD" && !!entry?.staged);
          const selected = f.path === activePath;
          const from =
            f.oldPath && f.oldPath !== f.path ? f.oldPath + " → " : "";
          return (
            <div
              className="review-file-row"
              data-active={selected}
              key={f.path}
            >
              <Action
                type="button"
                title={from + f.path}
                aria-current={selected ? "true" : undefined}
                className="review-select-file"
                onClick={() => select(f.path)}
                onKeyDown={(ev) => {
                  if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
                    ev.preventDefault();
                    open(
                      index * pageSize + i + (ev.key === "ArrowDown" ? 1 : -1),
                    );
                  }
                }}
              >
                <b data-kind={f.status}>
                  {entry?.conflict ? "U" : f.status[0].toUpperCase()}
                </b>
                <span dir="auto" className="truncate">
                  {from && (
                    <span className="text-[var(--text-muted)]">{from}</span>
                  )}
                  <span>{f.path}</span>
                </span>
              </Action>
              {f.countsUnknown ? (
                <span title={zh ? "打开文件后统计" : "Counted on open"}>
                  ···
                </span>
              ) : (
                <small>
                  <span>+{f.additions}</span> <span>-{f.deletions}</span>
                </small>
              )}
              {allowWrites && !entry?.conflict && (
                <Action
                  type="button"
                  className="review-index-action"
                  title={
                    (staged ? t("inspector.unstage") : t("inspector.stage")) +
                    " · " +
                    f.path
                  }
                  onClick={() =>
                    void stage(diff.worktreeId, {
                      paths: indexPaths(f.path, entry, staged),
                      unstage: staged,
                    })
                  }
                >
                  {staged ? <Check size={12} /> : <Plus size={12} />}
                  <span>
                    {staged ? t("inspector.unstage") : t("inspector.stage")}
                  </span>
                </Action>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function PatchNotice({
  file,
  retry,
  historical,
  folderId,
}: {
  file: GitFileDiff;
  retry: () => void;
  historical: boolean;
  folderId?: string;
}) {
  const zh = store((s) => s.locale === "zh");
  const open = store((s) => s.openFileInEditor);
  if (!file.preview) {
    if (file.status === "binary" || file.hunks.length) return null;
    return (
      <p className="review-file-notice">
        {file.oldPath
          ? file.oldPath + " → " + file.path
          : zh
            ? "此文件没有文本差异。"
            : "No textual changes in this file."}
      </p>
    );
  }
  if (file.preview === "deferred")
    return (
      <p className="review-file-notice" role="status">
        {zh ? "正在读取差异…" : "Loading changes…"}
      </p>
    );
  if (file.preview === "unavailable")
    return (
      <div className="review-file-notice" role="status">
        {zh ? "无法读取文件，或文件已变化。" : "File changed or unavailable."}
        <Action type="button" onClick={retry}>
          {zh ? "刷新" : "Refresh"}
        </Action>
      </div>
    );
  return (
    <div className="review-file-notice" role="status">
      {zh
        ? "此文件超出行内审查限制。"
        : "This patch exceeds the inline review limit."}
      {!historical && file.status !== "deleted" && (
        <Action
          type="button"
          onClick={() => open(file.path, undefined, folderId)}
        >
          <FileCode2 size={14} />
          {zh ? "查看工作区文件" : "Open working file"}
        </Action>
      )}
    </div>
  );
}
