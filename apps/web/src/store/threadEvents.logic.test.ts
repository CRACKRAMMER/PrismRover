import { describe, expect, it } from "vitest";
import type { Checkpoint, Desk, Thread, ThreadEvent } from "@prism-rover/protocol";
import {
  applyAssistantDelta,
  applyThreadEvent,
  normalizeSearchFiles,
  partitionSessions,
  type ThreadEventSlice,
} from "./threadEvents.logic";

function mkThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "th_1",
    worktreeId: "wt_1",
    repoId: "repo_1",
    targetId: "local",
    title: "Old Title",
    provider: "codex",
    model: "gpt-6-luna",
    status: "working",
    policy: "auto",
    turnCount: 1,
    additions: 0,
    deletions: 0,
    inputTokens: 100,
    outputTokens: 50,
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T00:00:00Z",
    ...overrides,
  };
}

function mkSlice(overrides: Partial<ThreadEventSlice> = {}): ThreadEventSlice {
  return {
    threadEvents: {},
    threads: [mkThread()],
    checkpoints: {},
    stalledThreads: {},
    streamingDeltas: {},
    ...overrides,
  };
}

describe("threadEvents.logic", () => {
  it("accumulates streaming deltas, clears stall indicator, and deletes message on done", () => {
    const s1 = applyAssistantDelta(
      {},
      { th_1: { turn: 1, silentSec: 25 } },
      "th_1",
      { messageId: "m1", delta: "Hello " },
    );
    expect(s1.streamingDeltas.th_1?.m1).toBe("Hello ");
    expect(s1.stalledThreads.th_1).toBeUndefined();

    const s2 = applyAssistantDelta(s1.streamingDeltas, s1.stalledThreads, "th_1", {
      messageId: "m1",
      delta: "world",
    });
    expect(s2.streamingDeltas.th_1?.m1).toBe("Hello world");

    const s3 = applyAssistantDelta(s2.streamingDeltas, s2.stalledThreads, "th_1", {
      messageId: "m1",
      delta: "",
      done: true,
    });
    expect(s3.streamingDeltas.th_1?.m1).toBeUndefined();
  });

  it("deduplicates replayed events by event id idempotently", () => {
    const ev: ThreadEvent = {
      id: "ev_dup",
      threadId: "th_1",
      turn: 2,
      kind: "user_message",
      timestamp: "2026-12-23T00:01:00Z",
      payload: { text: "hi", mode: "execute" },
    };
    const base = mkSlice();
    const first = applyThreadEvent(base, ev);
    expect(first).not.toBeNull();
    expect(first!.threads[0].turnCount).toBe(2);

    const second = applyThreadEvent({ ...base, ...first! }, ev);
    expect(second).toBeNull();
  });

  it("prefers fresh renamed thread title over stale desk session title on status_changed", () => {
    const desk: Desk = {
      version: 2,
      retention: 30,
      power: "",
      awake: false,
      powerFailed: false,
      jobs: [],
      sessions: {
        th_1: { title: "Stale Desk Title", queue: [], paused: false },
      },
    };
    const base = mkSlice({ desk, streamingDeltas: { th_1: { m1: "partial" } } });
    const ev: ThreadEvent = {
      id: "ev_rename",
      threadId: "th_1",
      turn: 1,
      kind: "status_changed",
      timestamp: "2026-12-23T00:02:00Z",
      payload: {
        previous: "working",
        current: "idle",
        thread: mkThread({ title: "Fresh Renamed Title", status: "idle" }),
      } as ThreadEvent<"status_changed">["payload"],
    };
    const next = applyThreadEvent(base, ev)!;
    expect(next.threads[0].title).toBe("Fresh Renamed Title");
    expect(next.threads[0].status).toBe("idle");
    // Leaving `working` also clears stale streaming deltas!
    expect(next.streamingDeltas.th_1).toEqual({});
  });

  it("accumulates tokens and clears streaming deltas + stall on assistant_message and error", () => {
    const base = mkSlice({
      streamingDeltas: { th_1: { m1: "in-flight" } },
      stalledThreads: { th_1: { turn: 1, silentSec: 40 } },
    });
    const ev: ThreadEvent = {
      id: "ev_msg",
      threadId: "th_1",
      turn: 1,
      kind: "assistant_message",
      timestamp: "2026-12-23T00:03:00Z",
      payload: { text: "final reply", inputTokens: 20, outputTokens: 15 },
    };
    const next = applyThreadEvent(base, ev)!;
    expect(next.threads[0].inputTokens).toBe(120);
    expect(next.threads[0].outputTokens).toBe(65);
    expect(next.streamingDeltas.th_1).toEqual({});
    expect(next.stalledThreads.th_1).toBeUndefined();

    const errBase = mkSlice({ streamingDeltas: { th_1: { m2: "half" } } });
    const errEv: ThreadEvent = {
      id: "ev_err",
      threadId: "th_1",
      turn: 2,
      kind: "error",
      timestamp: "2026-12-23T00:04:00Z",
      payload: { message: "boom" },
    };
    expect(applyThreadEvent(errBase, errEv)!.streamingDeltas.th_1).toEqual({});
  });

  it("appends checkpoints without duplicating existing ids and resets provider on handoff", () => {
    const cp: Checkpoint = {
      id: "cp_1",
      threadId: "th_1",
      worktreeId: "wt_1",
      turn: 1,
      ref: "refs/prover/checkpoints/th_1/1",
      commitSha: "abc123",
      summary: "snap",
      filesChanged: 1,
      additions: 2,
      deletions: 1,
      createdAt: "2026-12-23T00:00:00Z",
    };
    const base = mkSlice({ checkpoints: { th_1: [cp] } });
    const cpEv: ThreadEvent = {
      id: "ev_cp",
      threadId: "th_1",
      turn: 1,
      kind: "checkpoint",
      timestamp: "2026-12-23T00:05:00Z",
      payload: { checkpoint: cp },
    };
    expect(applyThreadEvent(base, cpEv)!.checkpoints.th_1).toHaveLength(1);

    const handoffEv: ThreadEvent = {
      id: "ev_ho",
      threadId: "th_1",
      turn: 1,
      kind: "handoff",
      timestamp: "2026-12-23T00:06:00Z",
      payload: {
        fromProvider: "codex",
        toProvider: "claude_code",
        toModel: "claude-sonnet-4",
        summary: "continue",
      },
    };
    const afterHandoff = applyThreadEvent(base, handoffEv)!;
    expect(afterHandoff.threads[0].provider).toBe("claude_code");
    expect(afterHandoff.threads[0].model).toBe("claude-sonnet-4");
    expect(afterHandoff.threads[0].status).toBe("idle");
  });

  it("partitions active vs archived/trash sessions and normalizes heterogeneous file search entries", () => {
    const desk: Desk = {
      version: 1,
      retention: 30,
      power: "",
      awake: false,
      powerFailed: false,
      jobs: [],
      sessions: {
        th_1: { title: "Renamed Active", queue: [], paused: false },
        th_2: { state: "archived", queue: [], paused: false },
        th_3: { state: "trash", queue: [], paused: false },
      },
    };
    const { threads, hiddenThreads } = partitionSessions(
      [mkThread({ id: "th_1" }), mkThread({ id: "th_2" }), mkThread({ id: "th_3" })],
      desk,
    );
    expect(threads.map((t) => [t.id, t.title])).toEqual([["th_1", "Renamed Active"]]);
    expect(hiddenThreads.map((t) => t.id)).toEqual(["th_2", "th_3"]);

    expect(
      normalizeSearchFiles([
        " src/main.ts ",
        "",
        { path: "README.md", size: 42 },
        { path: "   " },
        { path: "docs/a.md", size: "bad" },
        null,
      ]),
    ).toEqual([
      { path: "src/main.ts" },
      { path: "README.md", size: 42 },
      { path: "docs/a.md", size: undefined },
    ]);
    expect(normalizeSearchFiles("not-array")).toEqual([]);
  });
});
