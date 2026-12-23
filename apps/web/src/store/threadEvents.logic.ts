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

export function applyThreadEvent(
  s: ThreadEventSlice,
  event: ThreadEvent,
): Pick<
  ThreadEventSlice,
  "threadEvents" | "threads" | "checkpoints" | "stalledThreads" | "streamingDeltas"
> | null {
  const tid = event.threadId;
  const prev = s.threadEvents[tid] ?? [];
  if (prev.some((e) => e.id === event.id)) {
    return null;
  }

  const nextEvents = [...prev, event];
  let nextThreads = s.threads;
  let nextCheckpoints = s.checkpoints;

  if (event.kind === "user_message") {
    nextThreads = s.threads.map((t) =>
      t.id === tid ? { ...t, turnCount: Math.max(t.turnCount, event.turn) } : t,
    );
  } else if (event.kind === "status_changed") {
    const pushed = (event.payload as { thread?: Thread }).thread;
    nextThreads = s.threads.map((t) =>
      t.id === tid
        ? {
            ...t,
            ...(pushed
              ? {
                  ...pushed,
                  title:
                    pushed.title && pushed.title !== t.title
                      ? pushed.title
                      : s.desk?.sessions[t.id]?.title || pushed.title || t.title,
                }
              : {}),
            status: event.payload.current,
            updatedAt: event.timestamp,
          }
        : t,
    );
  } else if (event.kind === "assistant_message") {
    nextThreads = s.threads.map((t) =>
      t.id === tid
        ? {
            ...t,
            inputTokens: t.inputTokens + (event.payload.inputTokens ?? 0),
            outputTokens: t.outputTokens + (event.payload.outputTokens ?? 0),
            updatedAt: event.timestamp,
          }
        : t,
    );
  } else if (event.kind === "handoff") {
    nextThreads = s.threads.map((t) =>
      t.id === tid
        ? {
            ...t,
            provider: event.payload.toProvider,
            model: event.payload.toModel ?? "",
            profileId: event.payload.toProfileId,
            reasoningEffort: event.payload.toReasoningEffort,
            status: "idle",
            updatedAt: event.timestamp,
          }
        : t,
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

export function partitionSessions(all: Thread[], desk?: Desk): {
  threads: Thread[];
  hiddenThreads: Thread[];
} {
  const threads: Thread[] = [];
  const hiddenThreads: Thread[] = [];
  for (const th of all) {
    const info = desk?.sessions[th.id];
    const target =
      info?.state === "archived" || info?.state === "trash" ? hiddenThreads : threads;
    target.push(info?.title ? { ...th, title: info.title } : th);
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
