import type {
  DecisionSubmission,
  PermissionRequest,
  QuestionRequest,
  RpcResult,
  ThreadEvent,
} from "@prism-rover/protocol";

type Kind = "question" | "permission";
type KeyedDecision = Extract<DecisionSubmission, { decisionId: string }>;

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// A lookup confirms only this exact choice in the original host/turn. The
// committed cursor comes from the same DB transaction as the pending row.
// Never copy answer text, approval arguments or error details into history.
export function decisionEventFromLookup(
  lookup: RpcResult<"command.lookup">,
  submission: KeyedDecision,
  kind: Kind,
  original: QuestionRequest | PermissionRequest,
): ThreadEvent<"question_resolved" | "permission_resolved"> | undefined {
  const r = lookup.receipt;
  const { expected: e } = submission;
  if (
    !lookup.found ||
    !r ||
    r.commandId !== submission.decisionId ||
    r.operation !==
      (kind === "question" ? "question.answer" : "permission.resolve") ||
    r.status !== "completed" ||
    r.effectId !== original.id ||
    r.turn !== e.turn ||
    original.threadId !== e.threadId ||
    original.worktreeId !== e.worktreeId ||
    original.createdAt !== e.createdAt ||
    r.target?.threadId !== e.threadId ||
    r.target.worktreeId !== e.worktreeId ||
    r.target.createdAt !== e.createdAt ||
    !object(r.result)
  )
    return;
  const { committedEvent: ev, handledBy } = r.result;
  const row = r.result[kind];
  if (
    !object(ev) ||
    ev.id !== "decision_" + kind + "_resolved_" + original.id ||
    typeof ev.eventId !== "number" ||
    !Number.isSafeInteger(ev.eventId) ||
    ev.eventId <= 0 ||
    typeof ev.timestamp !== "string" ||
    !Number.isFinite(Date.parse(ev.timestamp)) ||
    (handledBy !== "host" && handledBy !== "device") ||
    !object(row) ||
    row.id !== original.id ||
    row.createdAt !== e.createdAt ||
    row.threadId !== e.threadId ||
    row.worktreeId !== e.worktreeId
  )
    return;
  const meta = {
    id: ev.id,
    eventId: ev.eventId,
    threadId: e.threadId,
    turn: e.turn,
    timestamp: ev.timestamp,
  };
  const common = {
    id: original.id,
    threadId: e.threadId,
    worktreeId: e.worktreeId,
    createdAt: e.createdAt,
    nodeId: original.nodeId,
  };
  const { status, decision } = row;
  if (kind === "question" && "questions" in original) {
    if (
      (status !== "answered" && status !== "cancelled") ||
      (status === "cancelled") !== r.result.skipped
    )
      return;
    const question: QuestionRequest = {
      ...common,
      source: original.source,
      stepIndex: original.stepIndex,
      totalSteps: original.totalSteps,
      questions: [],
      status,
      answeredAt:
        typeof row.answeredAt === "string" ? row.answeredAt : undefined,
    };
    return {
      ...meta,
      kind: "question_resolved",
      payload: { handledBy, question, skipped: status === "cancelled" },
    };
  }
  if (kind === "permission" && "actionKind" in original) {
    if (
      (status !== "denied" && status !== "approved") ||
      (decision !== "allow_once" &&
        decision !== "allow_always" &&
        decision !== "deny") ||
      (decision === "deny") !== (status === "denied") ||
      (handledBy === "device" && decision === "allow_always")
    )
      return;
    const permission: PermissionRequest = {
      ...common,
      actionKind: original.actionKind,
      source: original.source,
      status,
      decision,
      title: "",
      redacted: true,
      single: true,
      resolvedAt:
        typeof row.resolvedAt === "string" ? row.resolvedAt : undefined,
    };
    return {
      ...meta,
      kind: "permission_resolved",
      payload: { handledBy, permission },
    };
  }
}
