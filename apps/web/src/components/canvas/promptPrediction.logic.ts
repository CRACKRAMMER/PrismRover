import type { Thread, ThreadEvent } from "@prism-rover/protocol";

export interface LocalPredictionInput {
  thread: Pick<Thread, "title" | "additions" | "deletions" | "status">;
  events: ThreadEvent[];
  locale: "zh" | "en";
}

export interface GhostVisibilityInput {
  draftText: string;
  hasAttachments: boolean;
  hasSearchMenu: boolean;
  isWorking: boolean;
  enabled: boolean;
  prediction: string;
}

function isBoundary(event: ThreadEvent): boolean {
  if (event.kind !== "context_rebuilt" && event.kind !== "context_compacted")
    return false;
  return (
    (event.kind === "context_rebuilt" &&
      event.payload.reason === "clear_history") ||
    ("summaryMarkdown" in event.payload &&
      !!event.payload.summaryMarkdown?.trim())
  );
}

/** The visual transcript can include old turns after a reset. Suggestions
 * belong to the most recent visible dialogue in the current context. */
export function predictionAnchor(events: ThreadEvent[]): string {
  for (let n = events.length - 1; n >= 0; n--) {
    const e = events[n];
    if (isBoundary(e)) break;
    if (e.kind === "user_message" || e.kind === "assistant_message")
      return e.id;
  }
  return "";
}

const CJK_RE = /[\u4e00-\u9fff]/;

/**
 * Zero-token, zero-DOM local contextual prompt predictor.
 * Derives a concise, context-aware next prompt suggestion from the active thread's
 * latest reply, plan, verification failures, or working-tree diff.
 */
export function computeLocalPromptPrediction(
  input: LocalPredictionInput,
): string {
  const { thread, events, locale } = input;
  const index = events.findLastIndex(
    (e) =>
      isBoundary(e) ||
      e.kind === "user_message" ||
      e.kind === "assistant_message",
  );
  if (index < 0 || isBoundary(events[index])) return "";
  const turn = events[index].turn;
  const current: ThreadEvent[] = [];
  for (let i = index; i >= 0 && current.length < 8; i--) {
    const e = events[i];
    if (e.turn !== turn || isBoundary(e)) break;
    if (e.kind === "user_message" || e.kind === "assistant_message")
      current.push(e);
  }
  const lastUser = current.find((e) => e.kind === "user_message");
  const lastAssistant = current.find((e) => e.kind === "assistant_message");
  const userText =
    lastUser?.kind === "user_message" ? (lastUser.payload.text ?? "") : "";
  const assistantText =
    lastAssistant?.kind === "assistant_message"
      ? (lastAssistant.payload.text ?? "")
      : "";
  const isZh =
    CJK_RE.test(userText) || CJK_RE.test(assistantText) || locale === "zh";

  const recentTail = events.slice(-6).filter((e) => e.turn === turn);
  const hasFailure = recentTail.some(
    (e) =>
      e.kind === "verification_failed" ||
      e.kind === "error" ||
      (e.kind === "tool_result" && e.payload.ok === false),
  );
  if (hasFailure) {
    return isZh
      ? "根据上面的报错直接修复并重新运行测试验证"
      : "Fix the error above and re-run the verification tests";
  }

  const isPlanReply =
    (lastAssistant?.turn === turn && Boolean(lastAssistant.payload.isPlan)) ||
    recentTail.some(
      (e) =>
        e.kind === "reasoning" &&
        e.payload.phase === "plan" &&
        Boolean(e.payload.content?.trim()),
    );
  if (isPlanReply) {
    return isZh
      ? "确认计划，按步骤开始实施并补充回归测试"
      : "Plan looks good — start implementing step by step with tests";
  }

  // Extract a concrete suggested next step when the assistant ends with a question or option.
  if (lastAssistant?.turn === turn && /\?|？/.test(assistantText.slice(-180))) {
    return isZh
      ? "按推荐方案直接继续执行，完成后跑一遍校验"
      : "Go ahead with the recommended approach and verify when done";
  }

  if (thread.additions > 0 || thread.deletions > 0) {
    return isZh
      ? "跑一遍完整单测与类型检查，确认没有回归问题"
      : "Run full unit tests and typecheck to verify no regressions";
  }

  if (lastAssistant) {
    return isZh
      ? "补充边缘条件检查和对应回归测试"
      : "Check edge cases and add regression tests";
  }

  return "";
}

/**
 * Determines whether the composer should display gray ghost-text prediction.
 */
export function shouldShowGhostPrediction(
  input: GhostVisibilityInput,
): boolean {
  return (
    input.enabled &&
    !input.isWorking &&
    !input.hasSearchMenu &&
    !input.hasAttachments &&
    input.draftText.trim().length === 0 &&
    input.prediction.trim().length > 0
  );
}
