import { describe, expect, it } from "vitest";
import type { Thread, ThreadEvent } from "@prism-rover/protocol";
import {
  computeLocalPromptPrediction,
  predictionAnchor,
  shouldShowGhostPrediction,
} from "./promptPrediction.logic";

const baseThread: Pick<Thread, "title" | "additions" | "deletions" | "status"> =
  {
    title: "Test Thread",
    additions: 0,
    deletions: 0,
    status: "idle",
  };

describe("promptPrediction.logic", () => {
  it("drops old advice on a clear or valid compaction but keeps it for a status-only event", () => {
    const events = [
      {
        id: "a",
        kind: "assistant_message",
        turn: 3,
        payload: { isPlan: true, text: "Proceed?" },
      },
    ] as ThreadEvent[];
    const input = () =>
      computeLocalPromptPrediction({
        thread: baseThread,
        events,
        locale: "en",
      });
    events.push({
      kind: "context_rebuilt",
      turn: 3,
      payload: { reason: "notice" },
    } as ThreadEvent);
    expect(input()).toContain("Plan");
    expect(predictionAnchor(events)).toBe("a");
    for (const payload of [
      { reason: "clear_history" },
      { reason: "restart", summaryMarkdown: "summary" },
    ]) {
      events.push({ kind: "context_rebuilt", turn: 3, payload } as ThreadEvent);
      expect(input()).toBe("");
      expect(predictionAnchor(events)).toBe("");
      events.pop();
    }
    events.push({
      id: "u",
      kind: "user_message",
      turn: 4,
      payload: { text: "A new task" },
    } as ThreadEvent);
    expect(input()).toBe("");
    expect(predictionAnchor(events)).toBe("u");
  });

  it("returns empty string on an empty thread", () => {
    expect(
      computeLocalPromptPrediction({
        thread: baseThread,
        events: [],
        locale: "zh",
      }),
    ).toBe("");
  });

  it("suggests fixing errors after failed verification or tool errors", () => {
    const events: ThreadEvent[] = [
      {
        id: "ev_1",
        eventId: 1,
        threadId: "th_1",
        turn: 1,
        kind: "user_message",
        timestamp: "2026-12-24T00:00:00Z",
        payload: { text: "运行单测" },
      },
      {
        id: "ev_2",
        eventId: 2,
        threadId: "th_1",
        turn: 1,
        kind: "tool_result",
        timestamp: "2026-12-24T00:00:01Z",
        payload: {
          callId: "c1",
          toolName: "exec",
          source: "native",
          ok: false,
          output: "FAIL",
        },
      },
    ];
    expect(
      computeLocalPromptPrediction({
        thread: baseThread,
        events,
        locale: "zh",
      }),
    ).toContain("修复");
  });

  it("suggests approving and executing after a /plan turn", () => {
    const events: ThreadEvent[] = [
      {
        id: "ev_1",
        eventId: 1,
        threadId: "th_1",
        turn: 1,
        kind: "assistant_message",
        timestamp: "2026-12-24T00:00:00Z",
        payload: { text: "# Plan\n1. Build decider", isPlan: true },
      },
    ];
    expect(
      computeLocalPromptPrediction({
        thread: baseThread,
        events,
        locale: "en",
      }),
    ).toContain("Plan");
  });

  it("never suggests approving a checklist or a proposal from a different turn", () => {
    const events = [
      {
        kind: "assistant_message",
        turn: 1,
        payload: { isPlan: true, text: "Prior proposal" },
      },
      { kind: "user_message", turn: 2, payload: { text: "What is this?" } },
      {
        kind: "plan",
        turn: 2,
        payload: { title: "Progress", steps: [{ title: "Inspect" }] },
      },
    ] as ThreadEvent[];
    const predict = () =>
      computeLocalPromptPrediction({
        thread: baseThread,
        events,
        locale: "en",
      });
    expect(predict()).not.toContain("Plan");
    events.push({
      kind: "reasoning",
      turn: 2,
      payload: { phase: "plan", content: "# Proposal" },
    } as ThreadEvent);
    expect(predict()).toContain("Plan");
  });

  it("suggests running verification when worktree has diff changes", () => {
    const events: ThreadEvent[] = [
      {
        id: "ev_1",
        eventId: 1,
        threadId: "th_1",
        turn: 1,
        kind: "assistant_message",
        timestamp: "2026-12-24T00:00:00Z",
        payload: { text: "Updated store queries cleanly." },
      },
    ];
    expect(
      computeLocalPromptPrediction({
        thread: { ...baseThread, additions: 25, deletions: 4 },
        events,
        locale: "en",
      }),
    ).toContain("typecheck");
  });

  it("gates ghost visibility strictly on empty idle composer with enabled pref", () => {
    expect(
      shouldShowGhostPrediction({
        draftText: "",
        hasAttachments: false,
        hasSearchMenu: false,
        isWorking: false,
        enabled: true,
        prediction: "Run full tests",
      }),
    ).toBe(true);

    expect(
      shouldShowGhostPrediction({
        draftText: "typing...",
        hasAttachments: false,
        hasSearchMenu: false,
        isWorking: false,
        enabled: true,
        prediction: "Run full tests",
      }),
    ).toBe(false);

    expect(
      shouldShowGhostPrediction({
        draftText: "",
        hasAttachments: false,
        hasSearchMenu: false,
        isWorking: true,
        enabled: true,
        prediction: "Run full tests",
      }),
    ).toBe(false);
  });
});
