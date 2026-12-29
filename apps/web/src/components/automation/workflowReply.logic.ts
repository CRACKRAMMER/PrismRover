import type {
  DurableWorkflowStepRecord,
  ThreadEvent,
} from "@prism-rover/protocol";

type Step = Pick<
  DurableWorkflowStepRecord,
  "stepKind" | "status" | "outputJson"
>;
type Anchor = { threadId: string; turn: number; eventId: number };
function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

// Old journals do not identify the answer. Never substitute the latest turn.
export function replyAnchor(step: Step): Anchor | undefined {
  if (step.stepKind !== "agent_prompt" || step.status !== "completed") return;
  try {
    const { completed, threadId, turn, outputTurn, outputEventId } = JSON.parse(
      step.outputJson,
    );
    if (
      completed === true &&
      typeof threadId === "string" &&
      threadId.trim() &&
      positive(turn) &&
      positive(outputTurn) &&
      outputTurn >= turn &&
      positive(outputEventId)
    ) {
      return { threadId, turn: outputTurn, eventId: outputEventId };
    }
  } catch {
    /* Old or incomplete journal. */
  }
}

export function exactReply(
  anchor: Anchor,
  event: ThreadEvent | undefined,
): string | undefined {
  if (
    event?.threadId === anchor.threadId &&
    event.turn === anchor.turn &&
    event.eventId === anchor.eventId &&
    event.kind === "assistant_message" &&
    typeof event.payload?.text === "string" &&
    event.payload.text.trim()
  )
    return event.payload.text;
}

export function workflowError(error: string, zh: boolean) {
  if (zh) {
    if (
      error ===
      "Agent output or checkout changed. Review the artifact and restart this workflow."
    )
      return "Agent 答复或工作区已变更。请核对结果后重新运行工作流。";
    if (
      error ===
      "Cannot confirm the workflow artifact. Review the output before restarting."
    )
      return "无法核实工作流产物。请先检查答复和工作区，再重新运行。";
  }
  return error;
}
