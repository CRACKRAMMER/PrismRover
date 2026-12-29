import { expect, it } from "vitest";
import {
  alertTargets,
  summarizeInbox,
  lookupNotice,
  rememberReceipt,
  receiptMessage,
  reconcile,
  shouldNotify,
  target,
  targetKey,
} from "./attention.logic";
it("keeps hosts isolated and strips all sensitive fields before indexing a notification", () => {
  const permission = {
    id: "p",
    threadId: "t",
    status: "pending",
    title: "private",
    filePath: "private",
    command: "private",
    createdAt: "yesterday",
  };
  const a = target("a", "permission", permission)!;
  const b = target("b", "permission", permission)!;
  expect(JSON.stringify(a)).not.toContain("private");
  expect(targetKey(a)).not.toEqual(targetKey(b));
  const rows = reconcile([], a.nodeId, [a, a], () => "a".repeat(32), 1);
  rows[0].seen = true;
  const both = reconcile(rows, b.nodeId, [b], () => "b".repeat(32), 2);
  expect(both).toHaveLength(2);
  expect(lookupNotice(both, "a".repeat(32), 3)).toMatchObject({
    nodeId: "a",
    seen: true,
  });
  expect(lookupNotice(both, "b".repeat(32), 4)).toMatchObject({
    nodeId: "b",
    seen: false,
  });
  const rest = reconcile(both, "b", [], () => "c".repeat(32), 5);
  expect(lookupNotice(rest, "b".repeat(32), 6)).toBeUndefined();
  expect(lookupNotice(rest, "a".repeat(32), 86400010)).toBeUndefined();
  expect(rest[0].seen).toBe(true);
});
it("mute, duplicate replay and role downgrade do not affect the underlying request", () => {
  expect(shouldNotify("background", true, true, false)).toBe(false);
  expect(shouldNotify("always", true, true, false)).toBe(true);
  expect(shouldNotify("off", false, true, false)).toBe(false);
  expect(shouldNotify("always", false, false, false)).toBe(false);
  expect(shouldNotify("always", false, true, true)).toBe(false);
  expect(target("host", "question", undefined)).toBeUndefined();
  expect(
    target("host", "question", { status: "done", threadId: "t", id: "p" }),
  ).toBeUndefined();
});

it("uses one deduplicated total for local cards and remote routes, independent of read and mute state", () => {
  const question = target("a", "question", {
    id: "1",
    status: "pending",
    threadId: "t",
    createdAt: "today",
  })!;
  const other = { ...question, nodeId: "b" };
  const alert = {
    kind: "verification_failed",
    id: "report",
    threadId: "another",
    createdAt: "today",
    title: "private",
  };
  const alerts = alertTargets("a", [alert, { ...alert, kind: "question" }]);
  expect(alerts).toHaveLength(1);
  expect(JSON.stringify(alerts)).not.toContain("private");
  const local = [{ key: targetKey(question) }, { key: targetKey(alerts[0]) }];
  const rows = reconcile([], "a", [question, ...alerts], () => "abc", 1);
  const all = reconcile(rows, "b", [other], () => "bcd", 1);
  const before = summarizeInbox("a", local, [...all, ...all]);
  expect(before.count).toBe(3);
  expect(before.unseen.size).toBe(3);
  expect(before.remote).toHaveLength(1);
  expect(shouldNotify("off", false, true, false)).toBe(false);
  const read = all.map((e) => ({ ...e, seen: e.nodeId === "b" }));
  expect(summarizeInbox("a", local, read).unseen.size).toBe(2);
  expect(summarizeInbox("a", local, read).count).toBe(3);
  expect(summarizeInbox("a", local.slice(1), read).count).toBe(2);
});

it("a delayed receipt needs the exact host, request, generation and terminal status", () => {
  const row = target("a", "question", {
    status: "pending",
    threadId: "one",
    id: "id",
    createdAt: "now",
  })!;
  const handle = "a".repeat(32);
  const entries = reconcile([], "a", [row], () => handle, 20);
  const sensitive = {
    ...row,
    prompt: "sensitive prompt",
    answers: ["private"],
  };
  const receipts = rememberReceipt([], entries, sensitive, "answered", 25);
  expect(receipts).toEqual([
    { nodeId: "a", handle, since: 20, status: "answered" },
  ]);
  expect(receiptMessage(receipts[0], false)).toBe("Question already answered.");
  expect(lookupNotice(receipts, handle, 21 + 24 * 3600_000)).toBeUndefined();
  for (const changes of [
    { nodeId: "b" },
    { threadId: "one2" },
    { id: "other" },
    { createdAt: "later" },
  ]) {
    expect(
      rememberReceipt(
        [],
        entries,
        { ...sensitive, ...changes },
        "answered",
        25,
      ),
    ).toEqual([]);
  }
  expect(rememberReceipt([], entries, row, "approved", 25)).toEqual([]);
  expect(rememberReceipt([], entries, row, "pending", 25)).toEqual([]);
  expect(rememberReceipt([], entries, row, "answered", 19)).toEqual([]);
});
