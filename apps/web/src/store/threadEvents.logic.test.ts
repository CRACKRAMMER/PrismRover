import { describe, expect, it, vi } from "vitest";
import type { Checkpoint, Desk, Thread, ThreadEvent } from "@prism-rover/protocol";
import {
  applyAssistantDelta,
  applyThreadEvent,
  normalizeSearchFiles,
  partitionSessions,
  afterDeskRefresh,
  sessionVersion,
  resolveThreadTitle,
  type ThreadEventSlice,
} from "./threadEvents.logic";
import { useStreamingStore } from "./useStreamingStore";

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

it("does not select the adjacent session on archive, remove or a refresh in a new workspace",()=>{
  const visible=[mkThread({id:"neighbour",stateVersion:30})];
  expect(afterDeskRefresh("removed",visible)).toBeNull();
  expect(afterDeskRefresh(null,visible)).toBeNull();
  expect(afterDeskRefresh("neighbour",visible)).toBe("neighbour");
  expect(sessionVersion(visible[0],{sessions:{neighbour:{version:8,paused:false,queue:[]}},version:1,power:"system",awake:false,powerFailed:false,retention:0,jobs:[]})).toBe(30);
});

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

  it("accumulates cachedInputTokens and estimatedCostUsd (plus legacy estimatedCostUSD) on assistant_message", () => {
    const base = mkSlice({
      threads: [
        mkThread({
          cachedInputTokens: 40,
          estimatedCostUsd: 0.0125,
        }),
      ],
    });
    const ev1: ThreadEvent = {
      id: "ev_cost_1",
      threadId: "th_1",
      turn: 1,
      kind: "assistant_message",
      timestamp: "2026-12-23T00:03:00Z",
      payload: {
        text: "first",
        inputTokens: 100,
        cachedInputTokens: 60,
        outputTokens: 30,
        estimatedCostUsd: 0.0075,
      },
    };
    const next1 = applyThreadEvent(base, ev1)!;
    expect(next1.threads[0].cachedInputTokens).toBe(100);
    expect(next1.threads[0].estimatedCostUsd).toBeCloseTo(0.02, 6);

    const ev2: ThreadEvent = {
      id: "ev_cost_2",
      threadId: "th_1",
      turn: 2,
      kind: "assistant_message",
      timestamp: "2026-12-23T00:04:00Z",
      payload: {
        text: "second",
        inputTokens: 50,
        cachedInputTokens: 25,
        outputTokens: 10,
        estimatedCostUSD: 0.005,
      },
    };
    const next2 = applyThreadEvent({ ...base, ...next1 }, ev2)!;
    expect(next2.threads[0].cachedInputTokens).toBe(125);
    expect(next2.threads[0].estimatedCostUsd).toBeCloseTo(0.025, 6);
  });

  it("respects locked and ES-versioned thread titles over stale desk session titles", () => {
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
    expect(
      resolveThreadTitle(
        mkThread({ id: "th_1", title: "Summarized Title", stateVersion: 2 }),
        desk,
      ),
    ).toBe("Summarized Title");
    expect(
      resolveThreadTitle(
        mkThread({ id: "th_1", title: "Manual Title", titleLocked: true }),
        desk,
      ),
    ).toBe("Manual Title");
    expect(
      resolveThreadTitle(mkThread({ id: "th_1", title: "Legacy" }), desk),
    ).toBe("Stale Desk Title");
  });

  it("coalesces streaming deltas per animation frame and clears synchronously on clearDelta", () => {
    const callbacks: Array<FrameRequestCallback> = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCancel = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      callbacks.push(cb);
      return callbacks.length;
    });
    globalThis.cancelAnimationFrame = vi.fn();

    try {
      const st = useStreamingStore.getState();
      st.clearAll();
      let notifications = 0;
      const unsub = useStreamingStore.subscribe(() => {
        notifications += 1;
      });

      // Three rapid WS tokens coalesce into a single rAF commit.
      st.appendDelta("th_stream", "m1", "Hello ");
      st.appendDelta("th_stream", "m1", "world");
      st.appendDelta("th_stream", "m1", "!");
      expect(notifications).toBe(0);
      expect(callbacks).toHaveLength(1);

      callbacks[0](16);
      expect(notifications).toBe(1);
      expect(useStreamingStore.getState().deltas.th_stream?.m1).toBe("Hello world!");

      // Subsequent buffered delta + immediate flushDelta(threadId) applies synchronously.
      st.appendDelta("th_stream", "m1", " More.");
      st.flushDelta("th_stream");
      expect(useStreamingStore.getState().deltas.th_stream?.m1).toBe(
        "Hello world! More.",
      );

      // Buffered delta discarded & committed delta cleared immediately on clearDelta.
      st.appendDelta("th_stream", "m1", " trailing");
      st.clearDelta("th_stream");
      expect(useStreamingStore.getState().deltas.th_stream).toBeUndefined();

      // Done flag deletes only the finished message id.
      st.appendDelta("th_stream", "m2", "part");
      st.flushDelta("th_stream");
      st.appendDelta("th_stream", "m2", "", true);
      st.flushDelta("th_stream");
      expect(useStreamingStore.getState().deltas.th_stream).toBeUndefined();

      unsub();
    } finally {
      useStreamingStore.getState().clearAll();
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancel;
    }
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

    // Zone 1 ES authoritative threads (stateVersion > 0 or titleLocked) must never be overwritten by stale desk titles.
    const esRes = partitionSessions(
      [
        mkThread({
          id: "th_1",
          title: "Locked ES Title",
          titleLocked: true,
          stateVersion: 3,
          lifecycle: "active",
        }),
        mkThread({
          id: "th_4",
          title: "Trashed ES",
          stateVersion: 2,
          lifecycle: "trashed",
        }),
      ],
      desk,
    );
    expect(esRes.threads.map((t) => [t.id, t.title])).toEqual([
      ["th_1", "Locked ES Title"],
    ]);
    expect(esRes.hiddenThreads.map((t) => t.id)).toEqual(["th_4"]);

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

  it("keeps threads ordered by most recent updatedAt without requiring thread.list refetches", () => {
    const thNewer = mkThread({
      id: "th_2",
      title: "Secondary",
      updatedAt: "2026-12-23T00:01:00Z",
    });
    const thOlder = mkThread({
      id: "th_1",
      title: "Primary",
      updatedAt: "2026-12-23T00:00:00Z",
    });
    const base = mkSlice({ threads: [thNewer, thOlder] });

    // Older or equal timestamp keeps relative order stable
    const eqEv: ThreadEvent = {
      id: "ev_old",
      threadId: "th_1",
      turn: 1,
      kind: "user_message",
      timestamp: "2026-12-23T00:00:30Z",
      payload: { text: "older event", mode: "execute" },
    };
    const afterEq = applyThreadEvent(base, eqEv)!;
    expect(afterEq.threads.map((t) => t.id)).toEqual(["th_2", "th_1"]);

    // Strictly newer timestamp bubbles th_1 ahead of th_2 (matching SQLite ORDER BY updated_at DESC)
    const newerEv: ThreadEvent = {
      id: "ev_new",
      threadId: "th_1",
      turn: 2,
      kind: "assistant_message",
      timestamp: "2026-12-23T00:05:00Z",
      payload: { text: "fresh reply", inputTokens: 10, outputTokens: 5 },
    };
    const afterNew = applyThreadEvent({ ...base, ...afterEq }, newerEv)!;
    expect(afterNew.threads.map((t) => t.id)).toEqual(["th_1", "th_2"]);
  });
});

it("replaces optional fields on a full runtime snapshot and preserves them on a status-only event",()=>{
  const prior=mkThread({roleId:"bi.analyst",profileId:"old",instanceId:"old",reasoningEffort:"high",titleLocked:true});
  const state=mkSlice({threads:[prior]});
  const pushed=mkThread({status:"idle"});
  const event:ThreadEvent<"status_changed">={
    id:"returned",threadId:prior.id,turn:prior.turnCount,kind:"status_changed",
    timestamp:"2026-12-23T00:02:00Z",payload:{current:"idle",previous:"working",thread:pushed},
  };
  expect(applyThreadEvent(state,event)?.threads[0]).toEqual({...pushed,updatedAt:event.timestamp});
  const legacy={...event,payload:{previous:"working",current:"idle"}} as ThreadEvent;
  expect(applyThreadEvent(state,legacy)?.threads[0]).toMatchObject({roleId:"bi.analyst",profileId:"old",status:"idle"});
});

it("an old status cannot revive a stale role or interrupt a newer stream",()=>{
  const live=mkThread({turnCount:4,stateVersion:6});
  const state=mkSlice({threads:[live],streamingDeltas:{th_1:{latest:"partial"}}});
  for (const snapshot of [
    mkThread({roleId:"bi.analyst",turnCount:3,stateVersion:6}),
    mkThread({roleId:"bi.analyst",turnCount:4,stateVersion:5}),
    mkThread({id:"other",turnCount:4,stateVersion:8}),
  ]){
    const next=applyThreadEvent(state,{
      id:"late",threadId:live.id,turn:snapshot.turnCount,kind:"status_changed",
      timestamp:"2026-12-23T00:02:00Z",payload:{current:"idle",previous:"working",thread:snapshot},
    });
    expect(next?.threads??state.threads).toEqual(state.threads);
    expect(next?.streamingDeltas??state.streamingDeltas).toEqual(state.streamingDeltas);
  }
});

it("a finished process cannot undo a more recent sidebar mark",()=>{
  const snapshot=mkThread({markedDone:false,doneRevision:4,status:"idle"});
  const prior=mkThread({markedDone:true,doneRevision:5});
  const patch=applyThreadEvent(mkSlice({threads:[prior]}),{
      id:"idle-after-mark",threadId:prior.id,turn:snapshot.turnCount,kind:"status_changed",
      timestamp:"2026-12-23T00:02:00Z",payload:{current:"idle",previous:"working",thread:snapshot},
  });
  expect(patch?.threads?.[0]).toMatchObject({status:"idle",markedDone:true,doneRevision:5});
});
