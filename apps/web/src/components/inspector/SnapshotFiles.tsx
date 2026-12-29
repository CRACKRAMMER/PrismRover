import { useEffect, useState } from "react";
import { GitBranch, RefreshCw } from "lucide-react";
import { Checkbox } from "@crackrammer/prism-design-react";
import { Action } from "@/components/ui/Controls";
import { useWorkbenchStore as useStore } from "@/store/useWorkbenchStore";
import type { RacingSnapshot, Worktree } from "@prism-rover/protocol";
import { recommendedFiles, toggleIds } from "./delivery.logic";
import "./delivery.css";

export function useSnapshot(worktree?: Worktree) {
  const transport = useStore((s) => s.transport);
  const [refresh, reset] = useState(0);
  const [snapshot, set] = useState<RacingSnapshot>();
  const [paths, include] = useState<string[]>([]);
  const [error, fail] = useState("");
  const wt = worktree?.id,
    repo = worktree?.repoId;
  useEffect(() => {
    set(undefined);
    fail("");
    include([]);
    if (!wt || !repo) return;
    let current = true;
    void transport
      .call("racing.snapshot", { repoId: repo, worktreeId: wt })
      .then((result) => {
        if (current) {
          set(result);
          include(recommendedFiles(result));
        }
      })
      .catch((e) => {
        if (current) fail(String(e.message ?? e));
      });
    return () => {
      current = false;
    };
  }, [transport, wt, repo, refresh]);
  return {
    snapshot,
    paths,
    error,
    include,
    reload: () => reset((r) => r + 1),
    ready: !!snapshot && snapshot.sourceId === wt && (!!snapshot.head || paths.length > 0),
  };
}

export function SnapshotFiles({
  draft,
  zh,
}: {
  draft: ReturnType<typeof useSnapshot>;
  zh: boolean;
}) {
  const { snapshot, paths, include, error, reload } = draft;
  const title = zh ? "更新起点" : "Refresh starting point";
  return (
    <div className="race-origin">
      <div className="race-line">
        <GitBranch size={15} />
        <b>
          {snapshot
            ? snapshot.branch || (zh ? "文件夹" : "Folder")
            : zh
              ? "起点"
              : "Starting point"}
        </b>
        <span>{snapshot?.head.slice(0, 8)}</span>
        <Action type="button" aria-label={title} title={title} onClick={reload}>
          <RefreshCw size={14} />
        </Action>
      </div>
      {error && <p role="alert">{error}</p>}
      {snapshot && (
        <>
          {snapshot.paths.length > 0 ? (
            <details>
              <summary>
                {zh ? "包含本地修改" : "Include local changes"} · {paths.length}/
                {snapshot.paths.length}
              </summary>
              <p>
                {zh
                  ? "默认带入已跟踪文件的当前内容。请核对新增文件，避免包含隐私。"
                  : "Tracked files use the current contents. Check new files for sensitive data."}
              </p>
              <div className="race-files">
                {snapshot.paths.map((p) => (
                  <label key={p.path}>
                    <Checkbox
                      wrapLabel={false}
                      checked={paths.includes(p.path)}
                      onChange={() => include((x) => toggleIds(x, [p.path]))}
                    />
                    <span>{p.path}</span>
                    <small>
                      {p.deleted
                        ? zh
                          ? "删除"
                          : "deleted"
                        : p.tracked
                          ? zh
                            ? "修改"
                            : "edited"
                          : zh
                            ? "新增"
                            : "new"}
                    </small>
                  </label>
                ))}
              </div>
            </details>
          ) : (
            <span>{zh ? "当前提交，无额外文件" : "Current commit only"}</span>
          )}
          {snapshot.skipped > 0 && (
            <p>
              {zh
                ? "已排除共享、受保护或不支持的文件"
                : "Shared, protected or unsupported files excluded"}{" "}
              · {snapshot.skipped}
            </p>
          )}
          {!snapshot.head && !paths.length && (
            <p>{zh ? "选择要复制的文件" : "Select files for the isolated copies"}</p>
          )}
        </>
      )}
    </div>
  );
}
