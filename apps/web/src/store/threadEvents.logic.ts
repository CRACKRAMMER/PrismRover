import { mergeThreadMark } from "./threadSnapshot.logic";
import type { Checkpoint, Desk, Thread, ThreadEvent } from "@prism-rover/protocol";

export interface ThreadEventSlice {
  threadEvents: Record<string, ThreadEvent[]>;
  threads: Thread[];
  checkpoints: Record<string, Checkpoint[]>;
  stalledThreads: Record<string, { turn: number; silentSec: number }>;
  streamingDeltas: Record<string, Record<string, string>>;
  desk?: Desk;
}

export function applyAssistantDelta(
  streamingDeltas: Record<string, Record<string, string>>,
  stalledThreads: Record<string, { turn: number; silentSec: number }>,
  threadId: string,
  payload: { messageId: string; delta: string; done?: boolean },
): Pick<ThreadEventSlice, "streamingDeltas" | "stalledThreads"> {
  const curThread = { ...(streamingDeltas[threadId] ?? {}) };
  if (payload.done) {
    delete curThread[payload.messageId];
  } else {
    curThread[payload.messageId] = (curThread[payload.messageId] ?? "") + payload.delta;
  }
  const nextStalled = stalledThreads[threadId]
    ? Object.fromEntries(Object.entries(stalledThreads).filter(([k]) => k !== threadId))
    : stalledThreads;
  return {
    streamingDeltas: { ...streamingDeltas, [threadId]: curThread },
    stalledThreads: nextStalled,
  };
}

function bubbleThreadByUpdatedAt(threads: Thread[], tid: string): Thread[] {
  const idx = threads.findIndex((t) => t.id === tid);
  if (idx <= 0) return threads;
  const target = threads[idx];
  const ts = target.updatedAt ?? "";
  if (!ts) return threads;
  let dest = idx;
  while (dest > 0 && (threads[dest - 1].updatedAt ?? "") < ts) {
    dest -= 1;
  }
  if (dest === idx) return threads;
  const next = [...threads];
  next.splice(idx, 1);
  next.splice(dest, 0, target);
  return next;
}

export function supersededStatus(event: ThreadEvent, threads: Thread[]) {
  if (event.kind !== "status_changed") return false;
  const pushed = event.payload.thread;
  if (pushed && pushed.id !== event.threadId) return true;
  const current = threads.find(t => t.id === event.threadId);
  if (!current) return false;
  return (pushed?.turnCount ?? event.turn) < current.turnCount ||
    !!pushed && (pushed.stateVersion ?? 0) < (current.stateVersion ?? 0);
}

export function applyThreadEvent(
  s: ThreadEventSlice,
  event: ThreadEvent,
): Pick<
  ThreadEventSlice,
  "threadEvents" | "threads" | "checkpoints" | "stalledThreads" | "streamingDeltas"
> | null {
  const tid = event.threadId;
  if (supersededStatus(event, s.threads)) return null;
  const prev = s.threadEvents[tid] ?? [];
  if (prev.some((e) => e.id === event.id)) {
    return null;
  }

  const nextEvents = [...prev, event];
  let nextThreads = s.threads;
  let nextCheckpoints = s.checkpoints;

  if (event.kind === "user_message") {
    nextThreads = bubbleThreadByUpdatedAt(
      s.threads.map((t) =>
        t.id === tid
          ? {
              ...t,
              turnCount: Math.max(t.turnCount, event.turn),
              updatedAt: event.timestamp || t.updatedAt,
            }
          : t,
      ),
      tid,
    );
  } else if (event.kind === "status_changed") {
    const pushed = event.payload.thread;
    nextThreads = bubbleThreadByUpdatedAt(
      s.threads.map((t) =>
        t.id === tid
          ? {
              // Serde omits cleared role, profile, instance and effort fields.
              // Only legacy status-only notices carry the previous metadata.
              ...mergeThreadMark(pushed ?? t, t),
              title: pushed?.title || t.title,
              status: event.payload.current,
              updatedAt: event.timestamp || t.updatedAt,
            }
          : t,
      ),
      tid,
    );
  } else if (event.kind === "assistant_message") {
    const turnCached = event.payload.cachedInputTokens;
    const turnCost =
      event.payload.estimatedCostUsd ?? event.payload.estimatedCostUSD;
    nextThreads = bubbleThreadByUpdatedAt(
      s.threads.map((t) =>
        t.id === tid
          ? {
              ...t,
              inputTokens: t.inputTokens + (event.payload.inputTokens ?? 0),
              outputTokens: t.outputTokens + (event.payload.outputTokens ?? 0),
              ...(turnCached != null || t.cachedInputTokens != null
                ? {
                    cachedInputTokens:
                      (t.cachedInputTokens ?? 0) + (turnCached ?? 0),
                  }
                : {}),
              ...(turnCost != null || t.estimatedCostUsd != null
                ? {
                    estimatedCostUsd:
                      (t.estimatedCostUsd ?? 0) + (turnCost ?? 0),
                  }
                : {}),
              updatedAt: event.timestamp || t.updatedAt,
            }
          : t,
      ),
      tid,
    );
  } else if (event.kind === "handoff") {
    nextThreads = bubbleThreadByUpdatedAt(
      s.threads.map((t) =>
        t.id === tid
          ? {
              ...t,
              provider: event.payload.toProvider,
              model: event.payload.toModel ?? "",
              profileId: event.payload.toProfileId,
              reasoningEffort: event.payload.toReasoningEffort,
              status: "idle",
              updatedAt: event.timestamp || t.updatedAt,
            }
          : t,
      ),
      tid,
    );
  } else if (event.kind === "checkpoint") {
    const prevCps = s.checkpoints[tid] ?? [];
    if (!prevCps.some((c) => c.id === event.payload.checkpoint.id)) {
      nextCheckpoints = {
        ...s.checkpoints,
        [tid]: [...prevCps, event.payload.checkpoint],
      };
    }
  }

  const clearStall =
    Boolean(s.stalledThreads[tid]) &&
    (event.kind !== "status_changed" || event.payload.current !== "working");
  const nextStalled = clearStall
    ? Object.fromEntries(Object.entries(s.stalledThreads).filter(([k]) => k !== tid))
    : s.stalledThreads;

  const clearDeltas =
    Boolean(s.streamingDeltas[tid]) &&
    Object.keys(s.streamingDeltas[tid]).length > 0 &&
    (event.kind === "assistant_message" ||
      event.kind === "error" ||
      (event.kind === "status_changed" && event.payload.current !== "working"));
  const nextDeltas = clearDeltas
    ? { ...s.streamingDeltas, [tid]: {} }
    : s.streamingDeltas;

  return {
    threadEvents: { ...s.threadEvents, [tid]: nextEvents },
    threads: nextThreads,
    checkpoints: nextCheckpoints,
    stalledThreads: nextStalled,
    streamingDeltas: nextDeltas,
  };
}

export function resolveThreadTitle(thread: Thread, desk?: Desk): string {
  const deskTitle = desk?.sessions[thread.id]?.title;
  // Authoritative Zone 1 ES threads (stateVersion > 0 or titleLocked) own their title;
  // legacy pre-v14 threads fall back to desk session title when present.
  const useDeskTitle =
    Boolean(deskTitle) &&
    !thread.titleLocked &&
    !(thread.stateVersion && thread.stateVersion > 0);
  return useDeskTitle && deskTitle ? deskTitle : thread.title;
}

// A session disappearing during a refresh must never re-target the composer
// to its neighbour, including when the current selection is a workspace draft.
export function afterDeskRefresh(active:string|null, visible:readonly Thread[]):string|null {
  return active && visible.some(t=>t.id===active) ? active : null;
}

export function sessionVersion(thread: Thread, desk?: Desk) {
  const revision=desk?.sessions[thread.id]?.version;
  return revision===undefined ? undefined : Math.max(revision,thread.stateVersion??0);
}

export function partitionSessions(all: Thread[], desk?: Desk): {
  threads: Thread[];
  hiddenThreads: Thread[];
} {
  const threads: Thread[] = [];
  const hiddenThreads: Thread[] = [];
  for (const th of all) {
    const info = desk?.sessions[th.id];
    const isHidden =
      th.lifecycle === "archived" ||
      th.lifecycle === "trashed" ||
      info?.state === "archived" ||
      info?.state === "trash";
    const target = isHidden ? hiddenThreads : threads;
    const title = resolveThreadTitle(th, desk);
    target.push(title !== th.title ? { ...th, title } : th);
  }
  return { threads, hiddenThreads };
}

export function normalizeSearchFiles(
  raw: unknown,
): Array<{ path: string; size?: number }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ path: string; size?: number }> = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed) out.push({ path: trimmed });
    } else if (
      item &&
      typeof item === "object" &&
      typeof (item as { path?: unknown }).path === "string"
    ) {
      const path = (item as { path: string }).path.trim();
      const size = (item as { size?: unknown }).size;
      if (path) {
        out.push({
          path,
          size: typeof size === "number" ? size : undefined,
        });
      }
    }
  }
  return out;
}
