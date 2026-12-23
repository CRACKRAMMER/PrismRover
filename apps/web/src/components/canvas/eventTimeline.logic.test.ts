import { describe, expect, it } from "vitest";
import type { PermissionRequest, QuestionRequest, ThreadEvent } from "@prism-rover/protocol";
import {
  AT_BOTTOM_THRESHOLD,
  computeTurnDurations,
  displayReply,
  evaluateTimelineScroll,
  formatWorkedDuration,
  mergeAuditDecisions,
} from "./eventTimeline.logic";

describe("eventTimeline.logic", () => {
  it("immediately unlocks auto-follow on upward user scroll even during programmatic rAF window", () => {
    // Regression lock for Spec 08 bug: user scrolls up while programmaticScrollRef is still true
    const upward = evaluateTimelineScroll({
      scrollHeight: 2000,
      clientHeight: 600,
      scrollTop: 900,
      programmaticScroll: true,
      lastProgrammaticTop: 1400,
    });
    expect(upward.ignored).toBe(false);
    expect(upward.atBottom).toBe(false);
    expect(upward.nextProgrammaticScroll).toBe(false);
    expect(upward.nextFollowing).toBe(false);
    expect(upward.clearUnread).toBe(false);

    // Programmatic scroll landing at bottom IS ignored without disturbing follow state
    const progAtBottom = evaluateTimelineScroll({
      scrollHeight: 2000,
      clientHeight: 600,
      scrollTop: 1400,
      programmaticScroll: true,
      lastProgrammaticTop: 1400,
    });
    expect(progAtBottom.ignored).toBe(true);
    expect(progAtBottom.atBottom).toBe(true);

    // User scrolls back within AT_BOTTOM_THRESHOLD -> re-enables follow & clears unread badge
    const backBottom = evaluateTimelineScroll({
      scrollHeight: 2000,
      clientHeight: 600,
      scrollTop: 1400 - AT_BOTTOM_THRESHOLD,
      programmaticScroll: false,
      lastProgrammaticTop: 1400,
    });
    expect(backBottom.ignored).toBe(false);
    expect(backBottom.atBottom).toBe(true);
    expect(backBottom.nextFollowing).toBe(true);
    expect(backBottom.clearUnread).toBe(true);
  });

  it("strips cooked PTY bracketed paste & hides echoed handoff/grill-me preambles", () => {
    expect(displayReply("\x1b[200~pasted prompt\x1b[201~Actual answer")).toBe("Actual answer");
    expect(displayReply("^[ [200~unclosed")).toBe("^[ [200~unclosed");
    expect(displayReply("\x1b[200~unclosed")).toBe("");
    expect(displayReply("[Handoff Context] Handoff from codex")).toBe("");
    expect(displayReply("prefix \x1b[200~Handoff instructions: keep going")).toBeNull();
    expect(displayReply("  Normal reply  ")).toBe("Normal reply");
  });

  it("merges audit decisions across live permissions/questions and historical resolved events", () => {
    const pendingPerm = {
      id: "perm_1",
      status: "pending",
    } as PermissionRequest;
    const resolvedPerm = {
      id: "perm_1",
      status: "approved",
      decision: "allow_once",
    } as unknown as PermissionRequest;
    const pendingQ = {
      id: "q_1",
      status: "pending",
    } as QuestionRequest;
    const events: ThreadEvent[] = [
      {
        id: "e1",
        threadId: "th_1",
        turn: 1,
        kind: "permission_requested",
        timestamp: "t1",
        payload: { permission: pendingPerm },
      },
      {
        id: "e2",
        threadId: "th_1",
        turn: 1,
        kind: "permission_resolved",
        timestamp: "t2",
        payload: { permission: resolvedPerm },
      },
      {
        id: "e3",
        threadId: "th_1",
        turn: 1,
        kind: "question_requested",
        timestamp: "t3",
        payload: { question: pendingQ },
      },
    ];
    const merged = mergeAuditDecisions(events, [pendingPerm], [pendingQ]);
    expect(merged.requested.has("p:perm_1")).toBe(true);
    expect(merged.requested.has("q:q_1")).toBe(true);
    expect(merged.approvals.get("perm_1")?.status).toBe("approved");
  });

  it("computes per-turn durations and formats worked duration labels", () => {
    const events: ThreadEvent[] = [
      {
        id: "e1",
        threadId: "t",
        turn: 1,
        kind: "reasoning",
        timestamp: "t",
        payload: { summary: "think", content: "thinking...", durationMs: 400 },
      },
      {
        id: "e2",
        threadId: "t",
        turn: 1,
        kind: "tool_result",
        timestamp: "t",
        payload: { callId: "c1", toolName: "run_shell", source: "native", ok: true, output: "ok", durationMs: 850 },
      },
      {
        id: "e3",
        threadId: "t",
        turn: 2,
        kind: "assistant_message",
        timestamp: "t",
        payload: { text: "done", durationMs: 65_000 },
      },
    ];
    const durs = computeTurnDurations(events);
    expect(durs.get(1)).toBe(1250);
    expect(durs.get(2)).toBe(65_000);
    expect(formatWorkedDuration(0)).toBe("");
    expect(formatWorkedDuration(350)).toBe("350ms");
    expect(formatWorkedDuration(12_400)).toBe("12s");
    expect(formatWorkedDuration(65_000)).toBe("1m 5s");
  });
});
