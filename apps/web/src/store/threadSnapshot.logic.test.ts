import { describe, it, expect } from "vitest";
import type { Thread, ThreadEvent } from "@prism-rover/protocol";
import {
  applyThreadMark,
  applyDecision,
  approvalMetadata,
  applyDecisionCommit,
  decisionReceipt,
  pendingChanged,
  historyCursor,
  mergeHistory,
  reconcileDecisions,
  reconcileThread,
  reconcileThreads,
} from "./threadSnapshot.logic";

describe("snapshot races", () => {
  const a = { id: "a", threadId: "one", status: "pending" };
  const b = { ...a, id: "b", threadId: "two" };
  const c = { ...a, id: "c" };
  const done = { ...a, status: "resolved" };
  it("reconstructs missed approvals without discarding a concurrent unrelated question", () => {
    expect(reconcileDecisions([], [b], [a], "one")).toEqual([b, a]);
    expect(reconcileDecisions([a], [a, b], [c], "one")).toEqual([b, c]);
  });
  it("never reopens a decision that was answered while fetching, or answered before the matching request arrived", () => {
    expect(reconcileDecisions([a], [done], [a, c], "one")).toEqual([done, c]);
    expect(reconcileDecisions([done], [done], [a])).toEqual([done]);
    expect(reconcileDecisions([a], [], [a])).toEqual([]);
    const now = applyDecision([], done);
    expect(applyDecision(now, a)).toBe(now);
    expect(
      applyDecision(now, {
        ...c,
        id: a.id,
        threadId: b.threadId,
        status: "resolved",
      }),
    ).toBe(now);
  });
  it("reopens only conversations with changed pending requests after a foreground sync", () => {
    expect(pendingChanged("one", [a, b], [{ ...a }])).toBe(false);
    expect(pendingChanged("one", [a, b], [done, b])).toBe(true);
    expect(pendingChanged("one", [a], [{ ...a, id: "another" }])).toBe(true);
    expect(pendingChanged("one", [done], [])).toBe(false);
  });
  it("accepts only terminal receipts for the same session", () => {
    const row = { id: "request", threadId: "one", status: "answered" };
    function receipt(threadId: string, question: object) {
      return decisionReceipt({
        threadId,
        kind: "question_resolved",
        payload: { question },
      } as ThreadEvent);
    }
    expect(receipt("one", row)).toEqual({ kind: "question", row });
    expect(receipt("two", row)).toBeUndefined();
    expect(receipt("one", { ...row, status: "pending" })).toBeUndefined();
    expect(receipt("one", { ...row, status: "approved" })).toBeUndefined();
  });
  it("does not merge other sessions through a thread-scoped answer", () => {
    expect(
      reconcileDecisions([b], [b], [c, { ...b, status: "resolved" }], "one"),
    ).toEqual([b, c]);
  });
  const idle = {
    id: "t",
    stateVersion: 2,
    title: "edited",
    turnCount: 1,
    inputTokens: 40,
    status: "idle",
    updatedAt: "10:00:00",
  } as Thread;
  const live = {
    ...idle,
    status: "working",
    turnCount: 2,
    inputTokens: 44,
    updatedAt: "10:00:01",
  } as Thread;
  it("applies metadata and status independently", () => {
    expect(
      reconcileThread({ ...idle, stateVersion: 3, title: "new" }, live, true),
    ).toMatchObject({ ...live, title: "new", stateVersion: 3 });
    const older = { ...live, stateVersion: 1, title: "stale" };
    expect(reconcileThread(older, idle, false)).toMatchObject(live);
    expect(reconcileThreads([idle], [idle], [live])).toEqual([live]);
    expect(reconcileThread({ ...live, status: "error" }, live, true)).toBe(
      live,
    );
  });
  it("keeps new threads but allows confirmed removals from a complete snapshot", () => {
    const added = { ...idle, id: "added" };
    const removed = { ...idle, id: "removed" };
    expect(
      reconcileThreads([idle], [idle, removed], [live, added, removed]),
    ).toEqual(expect.arrayContaining([live, added]));
    expect(
      reconcileThreads([idle], [idle, removed], [live, added, removed]),
    ).not.toContain(removed);
    expect(reconcileThreads([idle, added], [idle], [live, added])).toEqual([
      live,
      added,
    ]);
  });
  it("merges sparse deltas once, by monotonic event id instead of wall time", () => {
    const ev = (n: number) => ({ id: String(n), eventId: n }) as ThreadEvent;
    expect(mergeHistory([ev(1), ev(3)], [ev(2), ev(3), ev(4)])).toEqual(
      [1, 2, 3, 4].map(ev),
    );
  });
});

it("follows short byte-limited pages, stops on explicit end, guards repeated cursors", () => {
  const events = [{ eventId: 100 }] as ThreadEvent[];
  expect(historyCursor({ events, hasMore: true }, 75, 1000)).toBe(100);
  expect(historyCursor({ events, hasMore: false }, 75, 1)).toBeUndefined();
  expect(historyCursor({ events }, 75, 1)).toBe(100);
  expect(historyCursor({ events }, 75, 50)).toBeUndefined();
  expect(() => historyCursor({ events, hasMore: true }, 100, 1000)).toThrow();
  expect(() => historyCursor({ events: [], hasMore: true }, 0, 1000)).toThrow();
});

it("a decision response may advance only its own blocked turn by one committed version", () => {
  const threads = [
    {
      id: "a",
      worktreeId: "w",
      status: "blocked",
      turnCount: 4,
      stateVersion: 2,
    } as Thread,
  ];
  const commit = {
    threadId: "a",
    worktreeId: "w",
    turn: 4,
    stateVersion: 3,
    status: "idle",
  } as const;
  const changed = applyDecisionCommit(threads, "a", commit);
  expect(changed[0]).toMatchObject({ status: "idle", stateVersion: 3 });
  expect(applyDecisionCommit(changed, "a", commit)).toBe(changed);
  for (const patch of [
    { threadId: "b" },
    { worktreeId: "w2" },
    { turn: 5 },
    { stateVersion: 2 },
    { stateVersion: 4 },
    { status: "working" as const },
  ]) {
    expect(applyDecisionCommit(threads, "a", { ...commit, ...patch })).toBe(
      threads,
    );
  }
});

it("clears raw approval fields on downgrade without changing the request identity", () => {
  const p = approvalMetadata({
    id: "p",
    threadId: "t",
    nodeId: "n",
    worktreeId: "wt",
    createdAt: "time",
    actionKind: "file_write",
    status: "pending",
    source: "native",
    title: "raw",
    reason: "raw",
    filePath: "raw",
    description: "raw",
    command: "raw",
    diffPreview: "raw",
  });
  expect(p).toMatchObject({
    id: "p",
    threadId: "t",
    redacted: true,
    single: true,
  });
  expect(JSON.stringify(p)).not.toContain("raw");
});

it("merges the highest mark independently from metadata, live events and older hosts", () => {
  const before = {
    id: "t",
    stateVersion: 1,
    turnCount: 1,
    updatedAt: "1",
    markedDone: true,
    doneRevision: 2,
  } as Thread;
  const live = { ...before, markedDone: false, doneRevision: 3 };
  const incoming = { ...before, turnCount: 2, updatedAt: "2", stateVersion: 4 };
  for (const [one, two] of [
    [incoming, live],
    [live, incoming],
  ]) {
    expect(reconcileThread(one, two, true)).toMatchObject({
      turnCount: 2,
      stateVersion: 4,
      markedDone: false,
      doneRevision: 3,
    });
  }
  const all = [live];
  for (const mark of [
    { threadId: "t", doneRevision: 2 },
    { threadId: "t", doneRevision: 3 },
    { threadId: "other", doneRevision: 100 },
  ]) {
    expect(applyThreadMark(all, { ...mark, markedDone: true })).toBe(all);
  }
  expect(
    applyThreadMark(all, {
      threadId: "t",
      markedDone: true,
      doneRevision: 4,
    })[0],
  ).toEqual({ ...live, markedDone: true, doneRevision: 4 });
  expect(live.markedDone).toBe(false);
});
