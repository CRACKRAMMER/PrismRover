import type {
  PermissionRequest,
  QuestionRequest,
  ThreadEvent,
} from "@prism-rover/protocol";

import {beforeQuestionBlock} from "./questionBlocks.logic";

export function stripQuestionBlock(text: string): string {
  return beforeQuestionBlock(text, false).trim();
}

export const FOLLOW_REARM_THRESHOLD = 4;
export const JUMP_BUTTON_THRESHOLD = 48;
export const AT_BOTTOM_THRESHOLD = FOLLOW_REARM_THRESHOLD;
export const PROGRAMMATIC_MATCH_TOLERANCE = 2;

export type ProgrammaticScrollMode = "follow" | "smooth_bottom" | "compensate";

export interface TimelineScrollMetrics {
  scrollHeight: number;
  clientHeight: number;
  scrollTop: number;
  programmaticScroll: boolean;
  lastProgrammaticTop: number;
  programmaticMode?: ProgrammaticScrollMode;
  prevScrollTop?: number;
  prevScrollHeight?: number;
  prevClientHeight?: number;
  currentlyFollowing?: boolean;
  /**
   * True when the user initiated an upward/detach gesture while still near the
   * bottom (wheel up, touch drag up, scrollbar hold, PageUp/ArrowUp) and has
   * neither left the bottom band nor performed a downward gesture yet.
   */
  detachGuardActive?: boolean;
}

export interface TimelineScrollOutcome {
  ignored: boolean;
  atBottom: boolean;
  showJumpButton: boolean;
  nextProgrammaticScroll: boolean;
  nextFollowing: boolean;
  clearUnread: boolean;
}

/**
 * Evaluates a timeline scroll event using a strict sticky-follow state machine
 * combining Orca's native-chat-autoscroll and T3Code's released-at-end guard:
 * - Any authentic upward scroll (`scrollTop` decreasing while content did not
 *   shrink and viewport height did not change) immediately detaches auto-follow,
 *   even if `scrollHeight` grew on the exact same frame during live streaming
 *   or a programmatic rAF window is still open.
 * - While detached, auto-follow NEVER re-arms on zero/sub-pixel movement,
 *   content shrink, viewport resize clamps, or while `detachGuardActive` holds;
 *   it ONLY re-arms when the reader actively scrolls DOWN into `<= 4px` of the
 *   bottom.
 * - The "Jump to bottom" affordance uses a calmer `JUMP_BUTTON_THRESHOLD` (48px).
 */
export function evaluateTimelineScroll(
  m: TimelineScrollMetrics,
): TimelineScrollOutcome {
  const maxScrollTop = Math.max(0, m.scrollHeight - m.clientHeight);
  const dist = Math.max(0, maxScrollTop - m.scrollTop);
  const withinRearm = dist <= FOLLOW_REARM_THRESHOLD;
  const showJumpButton = dist > JUMP_BUTTON_THRESHOLD;
  const wasFollowing = m.currentlyFollowing ?? true;

  const hasPrev = m.prevScrollTop !== undefined;
  const clientHeightChanged =
    m.prevClientHeight !== undefined &&
    Math.abs(m.clientHeight - m.prevClientHeight) > 1;
  const contentShrank =
    m.prevScrollHeight !== undefined &&
    m.scrollHeight < m.prevScrollHeight - 1;
  const scrollDelta = hasPrev ? m.scrollTop - m.prevScrollTop! : 0;
  const movedUp = hasPrev && scrollDelta < -0.5;
  const movedDown = hasPrev && scrollDelta > 0.5;
  const prevDist =
    hasPrev &&
    m.prevScrollHeight !== undefined &&
    m.prevClientHeight !== undefined
      ? Math.max(0, m.prevScrollHeight - m.prevClientHeight - m.prevScrollTop!)
      : undefined;
  const closerToBottom = prevDist !== undefined && dist < prevDist - 0.5;

  const mode = m.programmaticMode ?? "follow";

  // 1. Exact programmatic scroll matching (never swallows authentic user upward scroll).
  if (m.programmaticScroll) {
    if (mode === "compensate") {
      const matchesTarget =
        Math.abs(m.scrollTop - m.lastProgrammaticTop) <=
        PROGRAMMATIC_MATCH_TOLERANCE;
      if (matchesTarget) {
        return {
          ignored: true,
          atBottom: false,
          showJumpButton,
          nextProgrammaticScroll: false,
          nextFollowing: false,
          clearUnread: false,
        };
      }
    } else if (mode === "smooth_bottom") {
      if (!movedUp && !m.detachGuardActive) {
        return {
          ignored: true,
          atBottom: withinRearm,
          showJumpButton: false,
          nextProgrammaticScroll: !withinRearm,
          nextFollowing: true,
          clearUnread: withinRearm,
        };
      }
    } else {
      const authenticUpward = movedUp && !contentShrank && !clientHeightChanged;
      const matchesTarget =
        Math.abs(m.scrollTop - m.lastProgrammaticTop) <=
          PROGRAMMATIC_MATCH_TOLERANCE || withinRearm;
      if (!authenticUpward && !m.detachGuardActive && matchesTarget) {
        return {
          ignored: true,
          atBottom: withinRearm,
          showJumpButton: false,
          nextProgrammaticScroll: false,
          nextFollowing: true,
          clearUnread: withinRearm,
        };
      }
    }
  }

  // 2. Authentic upward scroll ALWAYS wins immediately — even while streaming
  //    increases `scrollHeight` on the exact same frame.
  if (movedUp && !contentShrank && !clientHeightChanged) {
    return {
      ignored: false,
      atBottom: false,
      showJumpButton,
      nextProgrammaticScroll: false,
      nextFollowing: false,
      clearUnread: false,
    };
  }

  // 3. Follow vs. Detached re-arm rules.
  let nextFollowing: boolean;
  if (wasFollowing) {
    // WebView can queue scroll events for an old bottom, then resize the
    // composer/approval dock or append a streamed result before delivering
    // the event. Let ResizeObserver catch up unless the reader detached.
    const resizedWhilePinned = prevDist !== undefined && prevDist <= FOLLOW_REARM_THRESHOLD &&
      (clientHeightChanged || contentShrank || (m.prevScrollHeight !== undefined &&
        m.scrollHeight > m.prevScrollHeight && !movedUp));
    nextFollowing = !m.detachGuardActive && (withinRearm || resizedWhilePinned);
  } else {
    nextFollowing =
      withinRearm &&
      !m.detachGuardActive &&
      !clientHeightChanged &&
      !contentShrank &&
      (!hasPrev || (movedDown && (prevDist === undefined || closerToBottom)));
  }

  return {
    ignored: false,
    atBottom: nextFollowing && withinRearm,
    showJumpButton: !nextFollowing && showJumpButton,
    nextProgrammaticScroll: false,
    nextFollowing,
    clearUnread: nextFollowing,
  };
}

/**
 * Cleans legacy assistant replies without mutating the database.
 * A cooked PTY can echo bracketed-paste delimiters literally, including
 * injected handoff / grill-me preambles.
 */
function withoutTransportEcho(raw: string, streaming: boolean): string | null {
  let text = streaming ? raw : raw.trim();
  if (/^\s*(?:\^\[|\x1b)\[200~/.test(text)) {
    const end = /(?:\^\[|\x1b)\[201~/.exec(text);
    if (!end) return "";
    text = text.slice(end.index + end[0].length).trimStart();
  }
  if (
    /^\s*\[Handoff Context\]\s*Handoff from /.test(text) ||
    /^\[Mode: Plan only [^\n]+\]\s*Enter interactive Grill-Me/.test(text)
  ) {
    return "";
  }
  if (
    /(?:\^\[|\x1b)\[200~/.test(text) &&
    /Handoff instructions:|\[Turn \d+ · Assistant\]|Interview me about this topic/.test(text)
  ) {
    return null;
  }
  return text;
}

export function displayReply(raw: string): string | null {
  const text = withoutTransportEcho(raw, false);
  return text === null ? null : stripQuestionBlock(text);
}

export function streamingReplyText(raw: string): string {
  return beforeQuestionBlock(withoutTransportEcho(raw,true) ?? "",true);
}

export function mergeAuditDecisions(
  events: ThreadEvent[],
  permissions: PermissionRequest[],
  questions: QuestionRequest[],
) {
  const approvals = new Map(permissions.map((p) => [p.id, p]));
  const answers = new Map(questions.map((q) => [q.id, q]));
  const requested = new Set<string>();
  for (const e of events) {
    if (e.kind === "permission_requested") requested.add("p:" + e.payload.permission.id);
    if (e.kind === "question_requested") requested.add("q:" + e.payload.question.id);
    if (e.kind === "permission_resolved") approvals.set(e.payload.permission.id, e.payload.permission);
    if (e.kind === "question_resolved") answers.set(e.payload.question.id, e.payload.question);
  }
  return { approvals, answers, requested };
}

export interface TurnTiming {
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

export function formatClockTime(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function formatFullTimestamp(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function computeTurnTimings(events: ThreadEvent[]): Map<number, TurnTiming> {
  const map = new Map<number, TurnTiming>();
  const subDurations = new Map<number, number>();
  for (const e of events) {
    const cur = map.get(e.turn) ?? {};
    if (e.kind === "user_message" && e.timestamp) {
      if (!cur.startedAt) cur.startedAt = e.timestamp;
    } else if (e.kind === "assistant_message") {
      if (!cur.startedAt && e.payload.startedAt) {
        cur.startedAt = e.payload.startedAt;
      }
      const doneAt = e.payload.completedAt || e.timestamp;
      if (doneAt) cur.completedAt = doneAt;
      if (typeof e.payload.durationMs === "number" && e.payload.durationMs > 0) {
        cur.durationMs = e.payload.durationMs;
      }
    } else if (e.kind === "error" && e.timestamp) {
      if (!cur.completedAt) cur.completedAt = e.timestamp;
    } else if (
      (e.kind === "tool_result" || e.kind === "reasoning") &&
      e.payload.durationMs
    ) {
      subDurations.set(e.turn, (subDurations.get(e.turn) ?? 0) + e.payload.durationMs);
    }
    map.set(e.turn, cur);
  }
  for (const [turn, timing] of map.entries()) {
    if (!timing.durationMs || timing.durationMs <= 0) {
      const startMs = timing.startedAt ? Date.parse(timing.startedAt) : NaN;
      const endMs = timing.completedAt ? Date.parse(timing.completedAt) : NaN;
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
        timing.durationMs = endMs - startMs;
      } else {
        const sub = subDurations.get(turn);
        if (sub && sub > 0) timing.durationMs = sub;
      }
    }
  }
  return map;
}

export function computeTurnDurations(events: ThreadEvent[]): Map<number, number> {
  const timings = computeTurnTimings(events);
  const map = new Map<number, number>();
  for (const [turn, t] of timings.entries()) {
    if (t.durationMs && t.durationMs > 0) {
      map.set(turn, t.durationMs);
    }
  }
  return map;
}

export function formatWorkedDuration(ms: number): string {
  if (!ms || ms < 1000) return ms > 0 ? `${ms}ms` : "";
  const secs = Math.round(ms / 1000);
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

/**
 * Returns true when a thread has no visible conversation history yet and should
 * display the empty-thread start screen instead of a blank timeline canvas.
 *
 * Newly created threads emit a lifecycle `status_changed` event (`idle`) and
 * may also carry `"Thread created ..."` system notes or pre-turn `handoff`
 * events; none of those should suppress the empty start state.
 */
export function isEmptyTimelineState(
  thread: { turnCount: number; status: string },
  events: readonly ThreadEvent[],
): boolean {
  if (thread.turnCount > 0 || thread.status !== "idle") {
    return false;
  }
  return events.every((ev) => {
    if (
      ev.kind === "status_changed" ||
      ev.kind === "assistant_delta" ||
      ev.kind === "handoff"
    ) {
      return true;
    }
    if (ev.kind === "system") {
      const msg =
        typeof ev.payload?.message === "string" ? ev.payload.message.trim() : "";
      return !msg || msg.startsWith("Thread created");
    }
    return false;
  });
}
