import type {
  PermissionRequest,
  QuestionRequest,
  ThreadEvent,
} from "@prism-rover/protocol";

const PROVER_QUESTION_FENCE = /```prover-question[\s\S]*?```/g;

export function stripQuestionBlock(text: string): string {
  return text
    .replace(PROVER_QUESTION_FENCE, (block) => {
      try {
        const value = JSON.parse(
          block.slice(block.indexOf("\n") + 1, -3).trim(),
        );
        return value.prompt || value.questions?.length ? "" : block;
      } catch {
        return block;
      }
    })
    .trim();
}

export const AT_BOTTOM_THRESHOLD = 24;

export interface TimelineScrollMetrics {
  scrollHeight: number;
  clientHeight: number;
  scrollTop: number;
  programmaticScroll: boolean;
  lastProgrammaticTop: number;
}

export interface TimelineScrollOutcome {
  ignored: boolean;
  atBottom: boolean;
  nextProgrammaticScroll: boolean;
  nextFollowing: boolean;
  clearUnread: boolean;
}

/**
 * Evaluates a timeline scroll event.
 * Never ignores an authentic upward user scroll even if it arrives during the
 * same rAF frame as a programmatic `follow()` jump.
 */
export function evaluateTimelineScroll(
  m: TimelineScrollMetrics,
): TimelineScrollOutcome {
  const dist = m.scrollHeight - m.clientHeight - m.scrollTop;
  const atBottom = dist <= AT_BOTTOM_THRESHOLD;
  if (
    m.programmaticScroll &&
    (atBottom || m.scrollTop >= m.lastProgrammaticTop - 2)
  ) {
    return {
      ignored: true,
      atBottom,
      nextProgrammaticScroll: true,
      nextFollowing: true,
      clearUnread: false,
    };
  }
  return {
    ignored: false,
    atBottom,
    nextProgrammaticScroll: false,
    nextFollowing: atBottom,
    clearUnread: atBottom,
  };
}

/**
 * Cleans legacy assistant replies without mutating the database.
 * A cooked PTY can echo bracketed-paste delimiters literally, including
 * injected handoff / grill-me preambles.
 */
export function displayReply(raw: string): string | null {
  let text = raw.trim();
  if (/^(?:\^\[|\x1b)\[200~/.test(text)) {
    const end = /(?:\^\[|\x1b)\[201~/.exec(text);
    if (!end) return "";
    text = text.slice(end.index + end[0].length).trim();
  }
  if (
    /^\[Handoff Context\]\s*Handoff from /.test(text) ||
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
  return stripQuestionBlock(text);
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

export function computeTurnDurations(events: ThreadEvent[]): Map<number, number> {
  const map = new Map<number, number>();
  for (const e of events) {
    if (e.kind === "assistant_message" && e.payload.durationMs) {
      map.set(e.turn, e.payload.durationMs);
    } else if (e.kind === "tool_result" && e.payload.durationMs) {
      map.set(e.turn, (map.get(e.turn) ?? 0) + e.payload.durationMs);
    } else if (e.kind === "reasoning" && e.payload.durationMs) {
      map.set(e.turn, (map.get(e.turn) ?? 0) + e.payload.durationMs);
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
