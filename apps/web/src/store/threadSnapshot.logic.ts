import type {
  DecisionCommit,
  PermissionRequest,
  Thread,
  ThreadEvent,
  ThreadMark,
} from "@prism-rover/protocol";

type Decision = { id: string; threadId: string; status: string };

// Drop arguments on downgrade or disconnect even while a refresh is in
// flight. A new grant must obtain a fresh copy from the host.
export function approvalMetadata(p: PermissionRequest): PermissionRequest {
  const {
    id,
    nodeId,
    threadId,
    worktreeId,
    actionKind,
    source,
    status,
    createdAt,
    resolvedAt,
    decision,
    hostOnly,
  } = p;
  return {
    id,
    nodeId,
    threadId,
    worktreeId,
    actionKind,
    source,
    status,
    createdAt,
    resolvedAt,
    decision,
    hostOnly,
    redacted: true,
    single: true,
    title: "",
  };
}

// A terminal history event is also a receipt. Accept it only for its own
// session, including on older clients that missed the separate resolved push.
export function decisionReceipt(event: ThreadEvent) {
  if (!event.threadId) return;
  if (event.kind === "permission_resolved") {
    const row = event.payload?.permission;
    if (
      row?.id &&
      row.threadId === event.threadId &&
      ["approved", "denied", "allowed", "resolved"].includes(row.status)
    ) {
      return { kind: "permission" as const, row };
    }
  } else if (event.kind === "question_resolved") {
    const row = event.payload?.question;
    if (
      row?.id &&
      row.threadId === event.threadId &&
      ["answered", "timed_out", "cancelled"].includes(row.status)
    ) {
      return { kind: "question" as const, row };
    }
  }
}

export function pendingChanged(
  threadId: string,
  before: readonly Decision[],
  after: readonly Decision[],
) {
  const pending = (row: Decision) =>
    row.threadId === threadId && row.status === "pending";
  const ids = new Set(before.filter(pending).map((row) => row.id));
  for (const row of after) if (pending(row) && !ids.delete(row.id)) return true;
  return ids.size > 0;
}

// Reconcile per id. Events for an unrelated session must not make us skip an
// entire snapshot. A resolution that overtook the request is final, even if
// this client never received the original prompt.
export function reconcileDecisions<T extends Decision>(
  before: readonly T[],
  current: readonly T[],
  received: readonly T[],
  threadId?: string,
): T[] {
  const start = new Map(before.map((d) => [d.id, d]));
  const now = new Map(current.map((d) => [d.id, d]));
  const scoped = (d: T) => threadId === undefined || d.threadId === threadId;
  const incoming = new Map(received.filter(scoped).map((d) => [d.id, d]));
  const next: T[] = [];
  for (const d of current) {
    const candidate = incoming.get(d.id);
    incoming.delete(d.id);
    if (
      !scoped(d) ||
      start.get(d.id) !== d ||
      (d.status !== "pending" && candidate?.status === "pending")
    ) {
      next.push(d);
    } else if (candidate) next.push(candidate);
    else if (threadId !== undefined && d.status !== "pending") next.push(d);
  }
  for (const d of incoming.values()) {
    if (!now.has(d.id) && !start.has(d.id)) next.push(d);
  }
  return next;
}

export function applyDecision<T extends Decision>(
  current: T[],
  decision: T,
): T[] {
  const idx = current.findIndex((d) => d.id === decision.id);
  if (idx < 0) return [...current, decision];
  if (
    current[idx].threadId !== decision.threadId ||
    (current[idx].status !== "pending" && decision.status === "pending")
  )
    return current;
  const copy = current.slice();
  copy[idx] = decision;
  return copy;
}

// A mark never participates in metadata or live turn ordering. Runtime
// events from an already running agent can legitimately carry an old mark.
export function mergeThreadMark(
  thread: Thread,
  change: Thread | ThreadMark,
): Thread {
  const id = "threadId" in change ? change.threadId : change.id;
  const revision = change.doneRevision ?? 0;
  if (
    id !== thread.id ||
    !Number.isSafeInteger(revision) ||
    revision <= (thread.doneRevision ?? 0) ||
    typeof change.markedDone !== "boolean"
  )
    return thread;
  return { ...thread, markedDone: change.markedDone, doneRevision: revision };
}

export function applyThreadMark(threads: Thread[], mark: ThreadMark) {
  const index = threads.findIndex((t) => t.id === mark.threadId);
  if (index === -1) return threads;
  const entry = mergeThreadMark(threads[index], mark);
  if (entry === threads[index]) return threads;
  const next = threads.slice();
  next[index] = entry;
  return next;
}

export function reconcileThread(
  incoming: Thread,
  live: Thread | undefined,
  changedDuringRequest: boolean,
): Thread {
  const chosen = reconcileRuntime(incoming, live, changedDuringRequest);
  if (!live || live.id !== incoming.id) return chosen;
  return mergeThreadMark(mergeThreadMark(chosen, incoming), live);
}

// Desk edits and live token/status updates use different clocks. Preserve
// versioned metadata independently from the newer runtime.
function reconcileRuntime(
  incoming: Thread,
  live: Thread | undefined,
  changedDuringRequest: boolean,
): Thread {
  if (!live || live.id !== incoming.id) return incoming;
  const newerMetadata = (live.stateVersion ?? 0) > (incoming.stateVersion ?? 0);
  const newerRuntime =
    live.turnCount > incoming.turnCount ||
    (live.turnCount === incoming.turnCount &&
      (live.updatedAt > incoming.updatedAt ||
        (changedDuringRequest && live.updatedAt === incoming.updatedAt)));
  if (newerMetadata && newerRuntime) return live;
  if (newerMetadata)
    return {
      ...incoming,
      title: live.title,
      titleLocked: live.titleLocked,
      stateVersion: live.stateVersion,
      lifecycle: live.lifecycle,
    };
  if (newerRuntime) {
    if ((live.stateVersion ?? 0) === (incoming.stateVersion ?? 0)) return live;
    return {
      ...live,
      title: incoming.title,
      titleLocked: incoming.titleLocked,
      stateVersion: incoming.stateVersion,
      lifecycle: incoming.lifecycle,
    };
  }
  return incoming;
}

export function reconcileThreads(
  incoming: Thread[],
  before: Thread[],
  current: Thread[],
): Thread[] {
  const prior = new Map(before.map((t) => [t.id, t]));
  const latest = new Map(current.map((t) => [t.id, t]));
  const merged = incoming.map((t) =>
    reconcileThread(t, latest.get(t.id), prior.get(t.id) !== latest.get(t.id)),
  );
  // Only an entry already present when the request started can be
  // confirmed as deleted by its response. A push may have added a chat
  // while the old snapshot was in flight, even at the same desk version.
  const received = new Set(incoming.map((t) => t.id));
  const created = current.filter(
    (t) => !prior.has(t.id) && !received.has(t.id),
  );
  return created.length ? created.concat(merged) : merged;
}

export function mergeHistory(
  events: ThreadEvent[],
  live: ThreadEvent[] | undefined,
): ThreadEvent[] {
  if (!live?.length) return events;
  const ids = new Set(events.map((e) => e.id));
  const extra = live.filter((e) => !ids.has(e.id));
  if (!extra.length) return events;
  const combined = events.concat(extra);
  if (
    extra.some((e) => e.eventId && e.eventId < (events.at(-1)?.eventId ?? 0))
  ) {
    combined.sort(
      (a, b) =>
        (a.eventId || Number.MAX_SAFE_INTEGER) -
        (b.eventId || Number.MAX_SAFE_INTEGER),
    );
  }
  return combined;
}

// A page can be short because of its encoded size. Older hosts expose
// only the row count. Do not accept a partial transcript as complete.
export function historyCursor(
  page: { events: ThreadEvent[]; hasMore?: boolean },
  after: number,
  limit: number,
): number | undefined {
  if (!(page.hasMore ?? page.events.length === limit)) return;
  const cursor = page.events.at(-1)?.eventId;
  if (!cursor || !Number.isSafeInteger(cursor) || cursor <= after)
    throw new Error(
      "会话记录不完整，请重试 / Incomplete conversation history. Please retry.",
    );
  return cursor;
}

// The reply can overtake status_changed. Advance a blocked session by only
// its own completed decision. A gap could hide a concurrent edit and cannot
// become a usable precondition for a batch archive or delete.
export function applyDecisionCommit(
  threads: Thread[],
  threadId: string,
  commit?: DecisionCommit | null,
) {
  if (
    !commit ||
    commit.threadId !== threadId ||
    commit.status !== "idle" ||
    !Number.isSafeInteger(commit.stateVersion) ||
    commit.stateVersion <= 0
  )
    return threads;
  const index = threads.findIndex((t) => t.id === threadId);
  const current = threads[index];
  if (
    !current ||
    current.status !== "blocked" ||
    current.worktreeId !== commit.worktreeId ||
    current.turnCount !== commit.turn ||
    (current.stateVersion ?? 0) + 1 !== commit.stateVersion ||
    (current.lifecycle && current.lifecycle !== "active")
  )
    return threads;
  const next = threads.slice();
  next[index] = {
    ...current,
    stateVersion: commit.stateVersion,
    status: commit.status,
  };
  return next;
}
