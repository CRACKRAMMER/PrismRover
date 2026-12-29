import { create } from "zustand";

export const EMPTY_THREAD_DELTAS: Record<string, string> = Object.freeze({});

interface PendingMessageOp {
  append: string;
  replace: boolean;
  deleted: boolean;
}

export interface StreamingState {
  /** Keyed by `threadId` -> `{ [messageId]: accumulatedText }`. */
  deltas: Record<string, Record<string, string>>;
  appendDelta: (
    threadId: string,
    messageId: string,
    delta: string,
    done?: boolean,
  ) => void;
  flushDelta: (threadId?: string) => void;
  clearDelta: (threadId: string) => void;
  clearAll: () => void;
}

const pendingOps = new Map<string, Map<string, PendingMessageOp>>();
let rafId: number | null = null;
let fallbackTimerId: ReturnType<typeof setTimeout> | null = null;

function cancelScheduledFlush() {
  if (rafId !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(rafId);
  }
  rafId = null;
  if (fallbackTimerId !== null) {
    clearTimeout(fallbackTimerId);
    fallbackTimerId = null;
  }
}

function applyThreadPending(
  existing: Record<string, string> | undefined,
  ops: Map<string, PendingMessageOp>,
): Record<string, string> | undefined {
  let next: Record<string, string> | undefined;
  for (const [messageId, op] of ops.entries()) {
    if (op.deleted) {
      if (next ? messageId in next : existing && messageId in existing) {
        if (!next) next = { ...(existing ?? {}) };
        delete next[messageId];
      }
      continue;
    }
    if (!op.append && !op.replace) continue;
    const prevVal = next ? next[messageId] : existing?.[messageId];
    const nextVal = op.replace ? op.append : (prevVal ?? "") + op.append;
    if (nextVal !== prevVal) {
      if (!next) next = { ...(existing ?? {}) };
      next[messageId] = nextVal;
    }
  }
  if (!next) return existing;
  return Object.keys(next).length > 0 ? next : undefined;
}

export const useStreamingStore = create<StreamingState>((set, get) => {
  const flushNow = (targetThreadId?: string) => {
    if (targetThreadId !== undefined) {
      const ops = pendingOps.get(targetThreadId);
      if (!ops || ops.size === 0) return;
      pendingOps.delete(targetThreadId);
      if (pendingOps.size === 0) cancelScheduledFlush();
      set((s) => {
        const cur = s.deltas[targetThreadId];
        const nextThread = applyThreadPending(cur, ops);
        if (nextThread === cur) return s;
        const nextDeltas = { ...s.deltas };
        if (nextThread) nextDeltas[targetThreadId] = nextThread;
        else delete nextDeltas[targetThreadId];
        return { deltas: nextDeltas };
      });
      return;
    }

    cancelScheduledFlush();
    if (pendingOps.size === 0) return;
    const batch = Array.from(pendingOps.entries());
    pendingOps.clear();
    set((s) => {
      let changed = false;
      const nextDeltas = { ...s.deltas };
      for (const [threadId, ops] of batch) {
        const cur = s.deltas[threadId];
        const nextThread = applyThreadPending(cur, ops);
        if (nextThread === cur) continue;
        changed = true;
        if (nextThread) nextDeltas[threadId] = nextThread;
        else delete nextDeltas[threadId];
      }
      return changed ? { deltas: nextDeltas } : s;
    });
  };

  const scheduleFlush = () => {
    if (rafId !== null || fallbackTimerId !== null) return;
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(() => {
        rafId = null;
        flushNow();
      });
    } else {
      fallbackTimerId = setTimeout(() => {
        fallbackTimerId = null;
        flushNow();
      }, 16);
    }
  };

  return {
    deltas: {},

    appendDelta: (threadId, messageId, delta, done) => {
      if (!threadId || !messageId) return;
      let threadMap = pendingOps.get(threadId);
      if (!threadMap) {
        threadMap = new Map<string, PendingMessageOp>();
        pendingOps.set(threadId, threadMap);
      }
      const prev = threadMap.get(messageId);
      if (done) {
        threadMap.set(messageId, { append: "", replace: false, deleted: true });
      } else if (!prev) {
        threadMap.set(messageId, { append: delta, replace: false, deleted: false });
      } else if (prev.deleted) {
        threadMap.set(messageId, { append: delta, replace: true, deleted: false });
      } else {
        prev.append += delta;
      }
      scheduleFlush();
    },

    flushDelta: (threadId) => {
      flushNow(threadId);
    },

    clearDelta: (threadId) => {
      if (!threadId) return;
      pendingOps.delete(threadId);
      if (pendingOps.size === 0) cancelScheduledFlush();
      if (!(threadId in get().deltas)) return;
      set((s) => {
        if (!(threadId in s.deltas)) return s;
        const nextDeltas = { ...s.deltas };
        delete nextDeltas[threadId];
        return { deltas: nextDeltas };
      });
    },

    clearAll: () => {
      pendingOps.clear();
      cancelScheduledFlush();
      if (Object.keys(get().deltas).length === 0) return;
      set({ deltas: {} });
    },
  };
});
