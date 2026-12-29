import { describe, expect, it } from "vitest";
import type { PermissionRequest, QuestionRequest, ThreadEvent } from "@prism-rover/protocol";
import {
  AT_BOTTOM_THRESHOLD,
  computeTurnDurations,
  computeTurnTimings,
  displayReply,
  evaluateTimelineScroll,
  formatClockTime,
  formatFullTimestamp,
  formatWorkedDuration,
  isEmptyTimelineState,
  mergeAuditDecisions,
} from "./eventTimeline.logic";

describe("eventTimeline.logic", () => {
  it("keeps following through mobile IME and decision layout events that beat ResizeObserver", () => {
    const before = {prevScrollHeight:2000, prevClientHeight:600, prevScrollTop:1400,
      clientHeight:320, scrollHeight:2000, scrollTop:1400,
      currentlyFollowing:true, programmaticScroll:false, lastProgrammaticTop:1400};
    expect(evaluateTimelineScroll(before)).toMatchObject({
      nextFollowing:true, showJumpButton:false, atBottom:false,
    });
    expect(evaluateTimelineScroll({...before,clientHeight:600,scrollHeight:2330}).nextFollowing).toBe(true);
    expect(evaluateTimelineScroll({...before,detachGuardActive:true}).nextFollowing).toBe(false);
    expect(evaluateTimelineScroll({...before,currentlyFollowing:false}).nextFollowing).toBe(false);
    expect(evaluateTimelineScroll({...before,clientHeight:600,scrollHeight:2330,scrollTop:1360}).nextFollowing).toBe(false);
  });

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

  it("never snaps back on small upward scroll (e.g. 16px) and only re-arms when scrolling down to <= 4px", () => {
    // Reader scrolls up 16px from exact bottom (previously trapped inside 24px threshold!)
    const smallUp = evaluateTimelineScroll({
      scrollHeight: 2000,
      clientHeight: 600,
      scrollTop: 1384,
      programmaticScroll: false,
      lastProgrammaticTop: 1400,
      prevScrollTop: 1400,
      prevScrollHeight: 2000,
      prevClientHeight: 600,
      currentlyFollowing: true,
    });
    expect(smallUp.ignored).toBe(false);
    expect(smallUp.nextFollowing).toBe(false);
    // Small 16px nudge does not flash jump button (> 48px threshold)
    expect(smallUp.showJumpButton).toBe(false);

    // Reader scrolls up 120px -> Jump button appears
    const farUp = evaluateTimelineScroll({
      scrollHeight: 2000,
      clientHeight: 600,
      scrollTop: 1280,
      programmaticScroll: false,
      lastProgrammaticTop: 1400,
      prevScrollTop: 1384,
      prevScrollHeight: 2000,
      prevClientHeight: 600,
      currentlyFollowing: false,
    });
    expect(farUp.nextFollowing).toBe(false);
    expect(farUp.showJumpButton).toBe(true);

    // Content grows while reader is detached -> must NOT re-arm follow
    const contentGrew = evaluateTimelineScroll({
      scrollHeight: 2400,
      clientHeight: 600,
      scrollTop: 1280,
      programmaticScroll: false,
      lastProgrammaticTop: 1400,
      prevScrollTop: 1280,
      prevScrollHeight: 2000,
      prevClientHeight: 600,
      currentlyFollowing: false,
    });
    expect(contentGrew.nextFollowing).toBe(false);

    // Reader actively scrolls DOWN into <= 4px bottom zone -> re-arms follow cleanly
    const downToBottom = evaluateTimelineScroll({
      scrollHeight: 2400,
      clientHeight: 600,
      scrollTop: 1798,
      programmaticScroll: false,
      lastProgrammaticTop: 1400,
      prevScrollTop: 1720,
      prevScrollHeight: 2400,
      prevClientHeight: 600,
      currentlyFollowing: false,
    });
    expect(downToBottom.nextFollowing).toBe(true);
    expect(downToBottom.showJumpButton).toBe(false);
    expect(downToBottom.clearUnread).toBe(true);
  });

  it("never re-arms on sub-pixel smooth-scroll tick, streaming height growth, resize clamp, or anchor compensation", () => {
    // 1. Sub-pixel first frame right after upward wheel/touch detach at bottom (dist = 0.5px)
    const subPixelAfterDetach = evaluateTimelineScroll({
      scrollHeight: 2000,
      clientHeight: 600,
      scrollTop: 1399.5,
      programmaticScroll: false,
      lastProgrammaticTop: 1400,
      prevScrollTop: 1400,
      prevScrollHeight: 2000,
      prevClientHeight: 600,
      currentlyFollowing: false,
      detachGuardActive: true,
    });
    expect(subPixelAfterDetach.nextFollowing).toBe(false);

    // 2. Zero movement at dist <= 1 while detached MUST NOT re-arm passively
    const zeroMoveDetached = evaluateTimelineScroll({
      scrollHeight: 2000,
      clientHeight: 600,
      scrollTop: 1399.5,
      programmaticScroll: false,
      lastProgrammaticTop: 1400,
      prevScrollTop: 1399.5,
      prevScrollHeight: 2000,
      prevClientHeight: 600,
      currentlyFollowing: false,
    });
    expect(zeroMoveDetached.nextFollowing).toBe(false);

    // 3. Authentic upward scroll while streaming increases scrollHeight on the SAME frame
    //    AND programmatic rAF flag is still open -> must detach immediately!
    const upDuringStreaming = evaluateTimelineScroll({
      scrollHeight: 2048,
      clientHeight: 600,
      scrollTop: 1396,
      programmaticScroll: true,
      programmaticMode: "follow",
      lastProgrammaticTop: 1400,
      prevScrollTop: 1400,
      prevScrollHeight: 2000,
      prevClientHeight: 600,
      currentlyFollowing: true,
    });
    expect(upDuringStreaming.ignored).toBe(false);
    expect(upDuringStreaming.nextFollowing).toBe(false);
    expect(upDuringStreaming.nextProgrammaticScroll).toBe(false);

    // 4. Viewport height grows (e.g., ApprovalSheet closes) clamping dist -> 0 while detached
    //    must NOT hijack reader back into following
    const sheetCloseClamp = evaluateTimelineScroll({
      scrollHeight: 2000,
      clientHeight: 750,
      scrollTop: 1250,
      programmaticScroll: false,
      lastProgrammaticTop: 1400,
      prevScrollTop: 1250,
      prevScrollHeight: 2000,
      prevClientHeight: 600,
      currentlyFollowing: false,
    });
    expect(sheetCloseClamp.nextFollowing).toBe(false);

    // 5. Same sheet-close clamp while ALREADY following MUST keep following intact
    const sheetCloseWhileFollowing = evaluateTimelineScroll({
      scrollHeight: 2000,
      clientHeight: 750,
      scrollTop: 1250,
      programmaticScroll: false,
      lastProgrammaticTop: 1400,
      prevScrollTop: 1400,
      prevScrollHeight: 2000,
      prevClientHeight: 600,
      currentlyFollowing: true,
    });
    expect(sheetCloseWhileFollowing.nextFollowing).toBe(true);

    // 6. Virtualization anchor compensation while detached preserves detached state & clears flag
    const anchorCompensate = evaluateTimelineScroll({
      scrollHeight: 3600,
      clientHeight: 600,
      scrollTop: 1420,
      programmaticScroll: true,
      programmaticMode: "compensate",
      lastProgrammaticTop: 1420,
      prevScrollTop: 1000,
      prevScrollHeight: 3180,
      prevClientHeight: 600,
      currentlyFollowing: false,
    });
    expect(anchorCompensate.ignored).toBe(true);
    expect(anchorCompensate.nextFollowing).toBe(false);
    expect(anchorCompensate.nextProgrammaticScroll).toBe(false);

    // 7. Smooth jumpToBottom gets cancelled immediately when user scrolls upward mid-flight
    const smoothInterrupted = evaluateTimelineScroll({
      scrollHeight: 3600,
      clientHeight: 600,
      scrollTop: 2100,
      programmaticScroll: true,
      programmaticMode: "smooth_bottom",
      lastProgrammaticTop: 3000,
      prevScrollTop: 2300,
      prevScrollHeight: 3600,
      prevClientHeight: 600,
      currentlyFollowing: true,
    });
    expect(smoothInterrupted.ignored).toBe(false);
    expect(smoothInterrupted.nextFollowing).toBe(false);
    expect(smoothInterrupted.nextProgrammaticScroll).toBe(false);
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

  it("extracts per-turn start time, completion time, and timestamp-derived duration", () => {
    const events: ThreadEvent[] = [
      {
        id: "u1",
        threadId: "t",
        turn: 1,
        kind: "user_message",
        timestamp: "2026-12-24T02:10:05.000Z",
        payload: { text: "Check browser" },
      },
      {
        id: "a1",
        threadId: "t",
        turn: 1,
        kind: "assistant_message",
        timestamp: "2026-12-24T02:10:33.000Z",
        payload: { text: "Checked" },
      },
      {
        id: "u2",
        threadId: "t",
        turn: 2,
        kind: "user_message",
        timestamp: "2026-12-24T02:11:00.000Z",
        payload: { text: "Run build" },
      },
      {
        id: "a2",
        threadId: "t",
        turn: 2,
        kind: "assistant_message",
        timestamp: "2026-12-24T02:11:12.000Z",
        payload: {
          text: "Built",
          startedAt: "2026-12-24T02:11:00.500Z",
          completedAt: "2026-12-24T02:11:12.000Z",
          durationMs: 11_500,
        },
      },
    ];
    const timings = computeTurnTimings(events);
    expect(timings.get(1)?.startedAt).toBe("2026-12-24T02:10:05.000Z");
    expect(timings.get(1)?.completedAt).toBe("2026-12-24T02:10:33.000Z");
    expect(timings.get(1)?.durationMs).toBe(28_000);
    expect(timings.get(2)?.durationMs).toBe(11_500);
    expect(formatClockTime("2026-12-24T02:10:05.000Z")).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(formatFullTimestamp("2026-12-24T02:10:05.000Z")).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(formatClockTime("invalid")).toBe("");
    expect(formatFullTimestamp(undefined)).toBe("");
  });

  it("shows empty start state for brand-new threads with lifecycle status_changed/system/handoff events", () => {
    const idleThread = { turnCount: 0, status: "idle" };
    expect(isEmptyTimelineState(idleThread, [])).toBe(true);

    // Exact event emitted by daemon create_thread -> publish_thread_updated
    const createdStatusEvent: ThreadEvent = {
      id: "tev_1",
      threadId: "th_new",
      turn: 0,
      kind: "status_changed",
      timestamp: "2026-12-23T00:00:00Z",
      payload: { previous: "idle", current: "idle" },
    };
    const createdSystemEvent: ThreadEvent = {
      id: "tev_2",
      threadId: "th_new",
      turn: 0,
      kind: "system",
      timestamp: "2026-12-23T00:00:00Z",
      payload: { message: "Thread created (codex)" },
    };
    const emptySystemEvent: ThreadEvent = {
      id: "tev_3",
      threadId: "th_new",
      turn: 0,
      kind: "system",
      timestamp: "2026-12-23T00:00:00Z",
      payload: { message: "   " },
    };
    const preTurnHandoff: ThreadEvent = {
      id: "tev_4",
      threadId: "th_new",
      turn: 0,
      kind: "handoff",
      timestamp: "2026-12-23T00:00:01Z",
      payload: { fromProvider: "codex", toProvider: "claude_code", summary: "" },
    };
    expect(
      isEmptyTimelineState(idleThread, [
        createdStatusEvent,
        createdSystemEvent,
        emptySystemEvent,
        preTurnHandoff,
      ]),
    ).toBe(true);

    // Working thread or non-zero turnCount must render timeline
    expect(isEmptyTimelineState({ turnCount: 0, status: "working" }, [createdStatusEvent])).toBe(
      false,
    );
    expect(isEmptyTimelineState({ turnCount: 1, status: "idle" }, [createdStatusEvent])).toBe(
      false,
    );

    // Visible user message, error, or non-init system event must NOT be hidden by empty state
    const errorEvent: ThreadEvent = {
      id: "tev_err",
      threadId: "th_new",
      turn: 0,
      kind: "error",
      timestamp: "2026-12-23T00:00:02Z",
      payload: { message: "CLI binary not found" },
    };
    expect(isEmptyTimelineState(idleThread, [createdStatusEvent, errorEvent])).toBe(false);

    const visibleSystemEvent: ThreadEvent = {
      id: "tev_sys",
      threadId: "th_new",
      turn: 0,
      kind: "system",
      timestamp: "2026-12-23T00:00:02Z",
      payload: { message: "Imported from peer handoff" },
    };
    expect(isEmptyTimelineState(idleThread, [createdStatusEvent, visibleSystemEvent])).toBe(false);

    const userEvent: ThreadEvent = {
      id: "tev_u",
      threadId: "th_new",
      turn: 1,
      kind: "user_message",
      timestamp: "2026-12-23T00:00:02Z",
      payload: { text: "Hello" },
    };
    expect(isEmptyTimelineState(idleThread, [createdStatusEvent, userEvent])).toBe(false);
  });
});
