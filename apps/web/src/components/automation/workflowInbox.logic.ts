import type {
  DurableWorkflowRunView,
  WorkflowRequest,
  WorkflowReview,
  RpcResult,
} from "@prism-rover/protocol";
export type Inbox = RpcResult<"workflow.pending">;
export const noWorkflows: Inbox = { requests: [], total: 0 };

// Host-supplied summaries are navigation hints. Authorization and an
// affirmative decision always go through the original workflow.signal RPC.
export function workflowInbox(data: Inbox): Inbox {
  if (
    !Array.isArray(data?.requests) ||
    !Number.isSafeInteger(data.total) ||
    data.total < 0 ||
    data.requests.length !== Math.min(data.total, 200)
  )
    throw new Error("invalid workflow inbox");
  const ids = new Set<string>();
  for (const r of data.requests) {
    if (
      !r ||
      ![r.workflowName, r.workflowId, r.runId, r.requestId].every(
        (v) => typeof v === "string" && v.trim(),
      ) ||
      typeof r.repoId !== "string" ||
      !Number.isSafeInteger(r.revision) ||
      r.revision <= 0 ||
      ids.has(r.runId)
    )
      throw new Error("invalid workflow request");
    ids.add(r.runId);
  }
  return data;
}

export function sameRequest(a: WorkflowRequest, b: WorkflowRequest) {
  return (
    a.runId === b.runId &&
    a.workflowId === b.workflowId &&
    a.repoId === b.repoId &&
    a.requestId === b.requestId &&
    a.revision === b.revision
  );
}

export function pendingRun(
  target: WorkflowRequest,
  view?: DurableWorkflowRunView,
) {
  const r = view?.run;
  if (
    !view ||
    !r ||
    r.id !== target.runId ||
    r.workflowId !== target.workflowId ||
    r.repoId !== target.repoId ||
    r.activeRequestId !== target.requestId ||
    r.runRevision !== target.revision ||
    r.status !== "waiting_signal"
  )
    return false;
  const step = view.steps[r.currentStep];
  return (
    step?.stepKind === "human_signal" &&
    step.status === "waiting_signal" &&
    !!step.stepId
  );
}

// The display is derived from the same waiting journal as the decision.
// Old runs carry only signalPrompt. An inconsistent projection cannot be
// replaced with a guess made by splitting model or plugin text.
export function reviewScope(
  view: DurableWorkflowRunView,
): WorkflowReview | "invalid" | undefined {
  const { run, steps } = view;
  if (run.status !== "waiting_signal") return;
  const entry = steps[run.currentStep];
  if (
    !entry ||
    entry.stepKind !== "human_signal" ||
    entry.status !== "waiting_signal" ||
    entry.runId !== run.id
  )
    return "invalid";
  if (!entry.outputJson) return;
  try {
    const pending = JSON.parse(entry.outputJson);
    if (!pending || typeof pending !== "object" || Array.isArray(pending))
      return "invalid";
    if (
      (pending.requestId !== undefined &&
        pending.requestId !== run.activeRequestId) ||
      (pending.attempt !== undefined && pending.attempt !== run.activeAttempt)
    )
      return "invalid";
    if (!Object.hasOwn(pending, "review")) return;
    const review = pending.review as WorkflowReview;
    const next = steps[run.currentStep + 1];
    if (
      !next ||
      next.runId !== run.id ||
      !review ||
      review.stepId !== next.stepId ||
      pending.requestId !== run.activeRequestId ||
      pending.attempt !== run.activeAttempt ||
      typeof review.label !== "string" ||
      !review.label.trim()
    )
      return "invalid";
    const filled = (v: unknown) => typeof v === "string" && !!v.trim();
    if (
      review.kind === "model" &&
      next.stepKind === "agent_prompt" &&
      review.provider === "api" &&
      [
        review.model,
        review.profileId,
        review.prompt,
        review.fields?.channel,
      ].every(filled) &&
      Number.isSafeInteger(review.fields.sales) &&
      Object.keys(review.fields).length === 2
    )
      return review;
    if (
      review.kind === "export" &&
      next.stepKind === "plugin_tool" &&
      [review.path, review.revision, review.filename].every(filled)
    )
      return review;
  } catch {
    /* Unreadable receipt. */
  }
  return "invalid";
}

export function scopeRecipient(
  detail: ReturnType<typeof reviewScope>,
  profiles: readonly { id: string; name: string; updatedAt: string }[],
) {
  if (!detail || detail === "invalid" || detail.kind !== "model") return;
  const target = profiles.find((p) => p.id === detail.profileId);
  if (
    !target ||
    !detail.profileUpdatedAt ||
    target.updatedAt !== detail.profileUpdatedAt
  ) {
    return { name: detail.profileId, blocked: true };
  }
  const name = target.name.trim();
  const duplicate = profiles.some(
    (p) => p.id !== target.id && p.name.trim() === name,
  );
  return {
    name: duplicate ? name + " (" + target.id + ")" : name || target.id,
    blocked: false,
  };
}
