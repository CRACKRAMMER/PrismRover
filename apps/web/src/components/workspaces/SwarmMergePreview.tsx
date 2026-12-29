import { useState } from "react";
import type { SwarmMergeMemberResult } from "@prism-rover/protocol";
import { CheckCircle2 } from "lucide-react";
import { canConfirmMerge } from "./swarmView.logic";

function statusText(preview: SwarmMergeMemberResult, zh: boolean) {
  switch (preview.preflight) {
    case "dirtyTarget":
      return zh
        ? "目标工作区有未提交的修改，请先处理并重新预览。"
        : "Target has local changes. Resolve them and preview again.";
    case "dirtySource":
      return zh
        ? "来源工作区有未提交的修改，请先处理并重新预览。"
        : "Source has local changes. Resolve them and preview again.";
    case "conflicts":
      return zh
        ? "请先处理冲突并重新预览。"
        : "Resolve conflicts and preview again.";
    case "integrated":
      return zh ? "目标已包含此提交。" : "Already in the target branch.";
    case "manualReview":
      return zh
        ? "变更涉及受保护路径或无法完整预览，请在本机用 Git 审查。"
        : "Protected paths or incomplete preview. Review locally with Git.";
  }
  if (canConfirmMerge(preview)) {
    return zh
      ? "未发现合并冲突 · 未运行测试"
      : "No merge conflicts · Tests not run";
  }
  return zh
    ? "请更新主机以验证合并预览。"
    : "Update the host to verify this preview.";
}

function Changes({ patch, zh }: { patch: string; zh: boolean }) {
  const [open, setOpen] = useState(false);
  // Avoid rendering thousands of nodes when this queue contains large reviews.
  const lines = open ? patch.split("\n", 1201) : [];
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="prism-focus cursor-pointer py-1 font-medium text-[var(--accent-sky)]">
        {zh ? "查看逐行变更" : "Review changes"}
      </summary>
      {open && (
        <pre
          tabIndex={0}
          dir="ltr"
          className="max-h-72 overflow-auto rounded-md bg-[var(--bg-code)] p-2 font-mono-num text-[11px] leading-relaxed whitespace-pre-wrap break-all"
        >
          {lines.length > 1200
            ? patch
            : lines.map((line, i) => {
                if (/^index [\da-f]{40,64}\.\.[\da-f]{40,64}( \d+)?$/.test(line)) {
                  return null;
                }
                const tone = line.startsWith("+")
                  ? "text-[var(--accent-emerald)]"
                  : line.startsWith("-")
                    ? "text-[var(--accent-rose)]"
                    : line.startsWith("@@") || line.startsWith("diff --git")
                      ? "font-semibold text-[var(--text-primary)]"
                      : "";
                return (
                  <span key={i} className={tone}>
                    {line}
                    {"\n"}
                  </span>
                );
              })}
        </pre>
      )}
    </details>
  );
}

export default function SwarmMergePreview({
  preview,
  zh,
}: {
  preview: SwarmMergeMemberResult;
  zh: boolean;
}) {
  return (
    <div className="min-w-0 space-y-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2 text-xs break-words text-[var(--text-secondary)]">
      <div className="font-mono-num text-[11px] break-all text-[var(--text-primary)]">
        <bdi>{preview.sourceBranch}</bdi> {preview.sourceHead?.slice(0, 8)} →{" "}
        <bdi>{preview.targetBranch}</bdi> {preview.targetHead?.slice(0, 8)}
      </div>
      {preview.dryRun && <p role="status">{statusText(preview, zh)}</p>}
      {preview.commitSha && (
        <div className="flex items-center gap-1.5 font-mono-num text-[var(--accent-emerald)]">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>
            {zh ? "合并提交" : "Merge commit"} {preview.commitSha.slice(0, 10)}
          </span>
        </div>
      )}
      {!!preview.conflictFiles?.length && (
        <ul className="space-y-0.5 font-mono-num text-[11px] break-all text-[var(--accent-rose)]">
          {preview.conflictFiles.map((file) => (
            <li key={file}>
              <bdi>{file}</bdi>
            </li>
          ))}
        </ul>
      )}
      {preview.diffSummary && (
        <pre
          dir="ltr"
          className="max-h-36 overflow-auto font-mono-num text-[11px] leading-relaxed whitespace-pre-wrap break-all"
        >
          {preview.diffSummary}
        </pre>
      )}
      {preview.diffPatch && (
        <Changes
          key={preview.previewRevision}
          patch={preview.diffPatch}
          zh={zh}
        />
      )}
      {canConfirmMerge(preview) && (
        <p className="text-[var(--text-muted)]">
          {zh
            ? "确认后会在目标分支创建合并提交，不会推送。"
            : "Creates a merge commit on the target branch. No push."}
        </p>
      )}
    </div>
  );
}
