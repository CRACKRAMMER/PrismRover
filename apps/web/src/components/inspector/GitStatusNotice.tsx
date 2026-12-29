import type { GitFileStatus, GitStatusResult } from "@prism-rover/protocol";
import { AlertTriangle, FileCode2, RefreshCw } from "lucide-react";
import { useState } from "react";
import { Action } from "@/components/ui/Controls";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

export function GitStatusNotice({
  status,
  conflicts,
  id,
  folderId,
  zh,
  readOnly,
}: {
  status?: GitStatusResult;
  conflicts: GitFileStatus[];
  id: string;
  folderId?: string;
  zh: boolean;
  readOnly: boolean;
}) {
  const [resolving, setResolving] = useState<string>();
  const failure = useWorkbenchStore((s) => s.gitFailures[id]);
  const open = useWorkbenchStore((s) => s.openFileInEditor);
  const refresh = useWorkbenchStore((s) => s.refreshWorktreeGit);
  const stage = useWorkbenchStore((s) => s.stageFiles);
  if (!conflicts.length && !status?.detached && !failure) return null;
  return (
    <div className="git-alerts">
      {failure && (
        <div role="alert" className="git-alert-row">
          <AlertTriangle size={15} />
          <span>
            {failure === "drift"
              ? zh
                ? "审查时暂存内容发生变化。"
                : "Staged changes moved during review."
              : failure === "status"
                ? zh
                  ? "无法读取 Git 状态。"
                  : "Git status is unavailable."
                : zh
                  ? "无法读取差异。"
                  : "Could not load the diff."}
          </span>
          <Action
            type="button"
            onClick={() => void refresh(id, { forceDiff: true })}
          >
            <RefreshCw size={14} />
            {zh ? "重试" : "Retry"}
          </Action>
        </div>
      )}
      {status?.detached && (
        <div role="status" className="git-alert-row">
          <AlertTriangle size={15} />
          <span>
            {zh
              ? "当前未检出分支。提交前请先切换分支。"
              : "Detached HEAD. Switch to a branch to commit."}{" "}
            <code>{status.headSha.slice(0, 8)}</code>
          </span>
        </div>
      )}
      {conflicts.length > 0 && (
        <section data-testid="git-conflicts">
          <div className="git-alert-row">
            <AlertTriangle size={15} />
            <strong>
              {zh ? "合并冲突" : "Merge conflicts"} · {conflicts.length}
            </strong>
          </div>
          <p>
            {zh
              ? "先解决并保存各文件，再逐个暂存。"
              : "Resolve and save each file before staging it."}
          </p>
          {conflicts.map(({ path }) => (
            <div key={path} className="git-alert-row">
              <Action
                type="button"
                aria-label={(zh ? "打开 " : "Open ") + path}
                title={path}
                onClick={() => open(path, undefined, folderId)}
              >
                <FileCode2 size={14} />
                <span className="truncate">{path}</span>
              </Action>
              {!readOnly &&
                (resolving === path ? (
                  <div className="flex gap-2">
                    <Action
                      type="button"
                      onClick={() => {
                        setResolving(undefined);
                        void stage(id, { paths: [path] });
                      }}
                    >
                      {zh ? "确认暂存" : "Confirm stage"}
                    </Action>
                    <Action
                      type="button"
                      onClick={() => setResolving(undefined)}
                    >
                      {zh ? "取消" : "Cancel"}
                    </Action>
                  </div>
                ) : (
                  <Action type="button" onClick={() => setResolving(path)}>
                    {zh ? "已解决" : "Mark resolved"}
                  </Action>
                ))}
            </div>
          ))}
        </section>
      )}
    </div>
  );
}
