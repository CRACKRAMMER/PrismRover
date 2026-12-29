import { useFolders } from "../modals/Folders";
import { folderName } from "@/store/folders";
import type { Worktree } from "@prism-rover/protocol";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  RefreshCw,
  Search,
} from "lucide-react";
import { useWorkbenchStore as useStore } from "@/store/useWorkbenchStore";
import { scopeOf, useDocuments } from "@/store/documents";
import { Action, Field } from "../ui/Controls";
import { FileIcon } from "../documents/DocumentStage";
import { bytesLabel, fileLimit } from "../documents/formats";
import type { FileEntry } from "@prism-rover/protocol";

// The explorer and documents share a tab rail. Keep the folder path on return.
const expandedFolders = new Map<string, Set<string>>();
export function FileBrowserEditor() {
  const zh = useStore((s) => s.locale === "zh");
  const t = (a: string, b: string) => (zh ? a : b);
  const [query, type] = useState(""),
    [epoch, retry] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const main = useStore((s) =>
    s.worktrees.find((w) => w.id === s.activeWorktreeId),
  );
  const extra = useFolders();
  const roots = main ? [main, ...extra] : [];
  return (
    <section className="file-explorer">
      <div className="doc-bar">
        <label>
          <Search size={14} />
          <Field
            placeholder={t("搜索工作树文件", "Find a file")}
            value={query}
            onChange={(e) => type(e.target.value)}
          />
        </label>
        <Action
          title={t("刷新", "Refresh")}
          onClick={() => retry((n) => n + 1)}
        >
          <RefreshCw size={15} />
        </Action>
      </div>
      <div className="file-list">
        {roots.map((root) => (
          <FolderTree
            key={root.id}
            root={root}
            grouped={roots.length > 1}
            query={query}
            epoch={epoch}
          />
        ))}
        {!roots.length && (
          <p className="doc-note">{t("请先选择工作树", "Choose a worktree")}</p>
        )}
      </div>
      <div className="doc-bar">
        <input
          type="file"
          hidden
          ref={input}
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (!f) return;
            if (f.size > fileLimit)
              useStore
                .getState()
                .showToast(
                  t("文件超过 10 MiB 限制", "File exceeds 10 MiB"),
                  "error",
                );
            else useStore.getState().openLocalFile(f);
          }}
        />
        <Action onClick={() => input.current?.click()}>
          <FolderOpen size={16} />
          {t("从设备打开", "Open from device")}
        </Action>
      </div>
    </section>
  );
}

function FolderTree({
  root,
  grouped,
  query,
  epoch,
}: {
  root: Worktree;
  grouped: boolean;
  query: string;
  epoch: number;
}) {
  const linked = useStore((s) => s.activeWorktreeId !== root.id);
  const [opened, expand] = useState(!linked);
  const expandedRoot = opened || !grouped;
  const scope = useStore(scopeOf) + ":" + root.id;
  const t = (a: string, b: string) => (zh ? a : b);
  const zh = useStore((s) => s.locale === "zh"),
    transport = useStore((s) => s.transport);
  const tree = root.id,
    active = useDocuments((s) => s.active);
  const open = (path: string) =>
    useStore
      .getState()
      .openFileInEditor(path, undefined, linked ? tree : undefined);
  const [dirs, setDirs] = useState<Record<string, FileEntry[]>>({}),
    [expanded, toggle] = useState<Set<string>>(
      () => expandedFolders.get(scope) ?? new Set(),
    );
  const [hits, setHits] = useState<{ path: string; size?: number }[]>([]);
  const [error, fail] = useState(""),
    [version, retry] = useState(0);
  useEffect(() => {
    if (!tree || (!expandedRoot && !query.trim())) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const off = transport.on("fs.changed", (ev) => {
      if (ev.worktreeId !== tree) return;
      clearTimeout(timer);
      timer = setTimeout(() => retry((n) => n + 1), 300);
    });
    fail("");
    const q = query.trim();
    const request = setTimeout(
      async () => {
        try {
          if (q) {
            const res = await transport.call("fs.searchFiles", {
              worktreeId: tree,
              query: q,
              limit: 100,
            });
            if (alive) setHits(res.files);
          } else {
            for (const dir of ["", ...expanded]) {
              if (!alive) return;
              const { entries } = await transport.call("fs.listTree", {
                worktreeId: tree,
                path: dir || undefined,
              });
              if (alive) setDirs((prev) => ({ ...prev, [dir]: entries }));
            }
          }
        } catch (e) {
          if (alive) fail(String(e));
        }
      },
      q ? 180 : 0,
    );
    return () => {
      alive = false;
      off();
      clearTimeout(timer);
      clearTimeout(request);
    };
  }, [tree, transport, query, epoch, expanded, expandedRoot, version]);
  function entries(dir: string, depth = 0): ReactNode {
    return dirs[dir]?.map((e) => {
      const isOpen = expanded.has(e.path),
        Icon = isOpen ? ChevronDown : ChevronRight;
      return (
        <div key={e.path}>
          <Action
            style={{ paddingInlineStart: 10 + depth * 14 }}
            data-file-entry={!e.isDir?"true":undefined}
            aria-expanded={e.isDir ? isOpen : undefined}
            aria-current={
              active ===
              JSON.stringify([
                useStore.getState().activeNodeId,
                useStore.getState().activeWorktreeId,
                e.path,
                ...(linked ? [tree] : []),
              ])
            }
            onClick={() => {
              if (!e.isDir) return open(e.path);
              const next = new Set(expanded);
              if (isOpen) next.delete(e.path);
              else next.add(e.path);
              expandedFolders.set(scope, next);
              toggle(next);
            }}
          >
            {e.isDir ? (
              <>
                <Icon size={13} />
                <Folder size={15} className="text-[var(--accent-sky)]" />
              </>
            ) : (
              <>
                <i />
                <FileIcon path={e.path} />
              </>
            )}
            <span title={e.path}>{e.name}</span>
            {!e.isDir && e.size != null && <small>{bytesLabel(e.size)}</small>}
          </Action>
          {isOpen && entries(e.path, depth + 1)}
        </div>
      );
    });
  }
  return (
    <>
      {grouped && (
        <Action
          className="folder-heading"
          aria-expanded={expandedRoot}
          onClick={() => expand(!expandedRoot)}
          title={root.path}
        >
          {expandedRoot ? (
            <ChevronDown size={14} />
          ) : (
            <ChevronRight size={14} />
          )}
          <FolderOpen size={15} />
          <b>{folderName(root)}</b>
          {!linked && <small>{t("主目录", "Main")}</small>}
        </Action>
      )}
      {(expandedRoot || query.trim()) && (
        <>
          {error && <p className="doc-warning">{error}</p>}
          {query.trim() ? (
            hits.length ? (
              hits.map((f) => (
                <Action
                  key={f.path}
                  title={f.path}
                  onClick={() => open(f.path)}
                >
                  <FileIcon path={f.path} />
                  <span>{f.path}</span>
                </Action>
              ))
            ) : (
              <p className="doc-note">{t("无匹配文件", "No matches")}</p>
            )
          ) : tree ? (
            entries("")
          ) : (
            <p className="doc-note">
              {t("请先选择工作树", "Choose a worktree")}
            </p>
          )}
        </>
      )}
    </>
  );
}
