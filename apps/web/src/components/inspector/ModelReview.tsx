import { useRef, useState } from "react";
import { ArrowUpRight, FileSearch } from "lucide-react";
import type { RacingJudgePreview } from "@prism-rover/protocol";
import { Action } from "@/components/ui/Controls";
import { useWorkbenchStore as useStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";

/** Opening this panel only inspects the local worktrees. A specific preview
 * authorizes one request, never a retry, fallback, selection or delivery. */
export function ModelReview({
  sessionId,
  profileId,
  run,
  onSubmit,
  onResult,
}: {
  sessionId: string;
  profileId: string;
  run: (action: () => Promise<void>) => Promise<void>;
  onSubmit: () => void;
  onResult: (applied: boolean) => void;
}) {
  const zh = useStore((s) => s.locale === "zh");
  const transport = useStore((s) => s.transport);
  const host = useStore((s) => s.activeNodeId);
  const [preview, show] = useState<RacingJudgePreview>();
  const pending = useRef(false);
  const live = () => {
    const state = useStore.getState();
    return (
      state.transport === transport &&
      state.activeNodeId === host &&
      state.canManageAgents &&
      state.access === "control" &&
      useV2Store.getState().policyRules?.judgeProfileId === profileId
    );
  };
  const request = async (confirm?: RacingJudgePreview) => {
    if (pending.current || !live()) return;
    pending.current = true;
    try {
      if (!confirm) {
        const data = await transport.call(
          "racing.previewJudge",
          { sessionId },
          { timeoutMs: 90000 },
        );
        if (!live()) return;
        if (data.profileId !== profileId) {
          void useV2Store.getState().refreshPolicyRules();
          throw new Error(
            zh
              ? "配置已变更，请重新预览。"
              : "The review profile changed. Open a fresh preview.",
          );
        }
        if (
          !data.ticket ||
          !data.content ||
          data.content.length > 96 * 1024 ||
          !data.candidates
        ) {
          throw new Error(zh ? "预览不完整。" : "Incomplete preview.");
        }
        // Parse in the guarded handler so incompatible host data cannot break render.
        show({
          ...data,
          content: JSON.stringify(JSON.parse(data.content), null, 2),
        });
        return;
      }
      show(undefined);
      onSubmit();
      let applied = false;
      try {
        const { session } = await transport.call(
          "racing.judge",
          {
            sessionId,
            confirmJudgeProfileId: confirm.profileId,
            ticket: confirm.ticket,
          },
          { timeoutMs: 120000 },
        );
        if (live()) {
          useV2Store.getState().applyRacingSession(session);
          applied = true;
        }
      } finally {
        if (live()) onResult(applied);
      }
    } finally {
      pending.current = false;
    }
  };
  if (!preview)
    return (
      <Action type="button" onClick={() => void run(() => request())}>
        <FileSearch size={14} />
        {zh ? "预览模型评审" : "Preview model review"}
      </Action>
    );
  return (
    <section
      className="race-model-preview"
      aria-label={zh ? "模型评审" : "Model review"}
    >
      <div className="race-line">
        <strong>
          {preview.profile} / {preview.model}
        </strong>
        <span>{preview.origin}</span>
      </div>
      <p>
        {zh
          ? "将发送以下任务和已验证的改动。请先检查敏感信息。仅评分，不写入文件。"
          : "Send the task and verified changes below. Check for sensitive content first. Scoring only, no file writes."}
      </p>
      <p>
        {zh ? "已验证 " : "Verified "} {preview.candidates} ·{" "}
        {zh ? "预计输入 " : "Est. input "}
        {preview.estimatedInputTokens.toLocaleString()} ·{" "}
        {zh ? "输出上限 " : "Max. output "}
        {preview.maxOutputTokens.toLocaleString()} tokens
      </p>
      <div
        className="race-code"
        tabIndex={0}
        role="region"
        aria-label={zh ? "发送内容" : "Review payload"}
      >
        <pre>{preview.content}</pre>
      </div>
      <div className="race-line race-bottom">
        <Action
          type="button"
          className="race-end"
          onClick={() => show(undefined)}
        >
          {zh ? "取消" : "Cancel"}
        </Action>
        <Action
          type="button"
          className="race-apply"
          onClick={() => void run(() => request(preview))}
        >
          <ArrowUpRight size={14} />
          {zh ? "仅发送一次" : "Send once"}
        </Action>
      </div>
    </section>
  );
}
