import { expect, it, vi } from "vitest";
import type { NodeInfo, RpcResult, StoredEvent } from "@prism-rover/protocol";
import {
  finishRecovery,
  prepareReplay,
  SyncRejected,
  syncNotice,
  verifyIdentity,
} from "./syncRecovery.logic";

const hello: RpcResult<"sync.hello"> = {
  node: { id: "private", protocolVersion: "1.0.0" } as NodeInfo,
  latestEventId: 20,
  missedEvents: [],
  truncated: false,
  scannedThrough: 20,
  authEpoch: 2,
};
const event = (eventId: number): StoredEvent => ({
  eventId,
  stream: "thread",
  method: "thread.event",
  payload: {},
  createdAt: "",
});
const access = (authEpoch: number) => ({
  method: "device.accessChanged",
  params: { authEpoch },
});

it("does not reflect remote fields and localizes only known diagnostics", () => {
  const untrusted = "do-not-echo";
  try {
    verifyIdentity({ ...hello.node, protocolVersion: untrusted });
    throw Error("accepted");
  } catch (e) {
    expect(e).toBeInstanceOf(SyncRejected);
    const message = (e as Error).message;
    expect(message).not.toContain(untrusted);
    expect(syncNotice(message, true)).toContain("协议不兼容");
    expect(syncNotice(message, false)).toContain("Incompatible protocol");
    expect(syncNotice(untrusted, false)).toBeUndefined();
  }
});

it("leaves the accepted cursor untouched if the new clock is invalid", async () => {
  for (const latestEventId of [-1, NaN, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    await expect(
      prepareReplay({ ...hello, latestEventId }, 10, 2, vi.fn()),
    ).rejects.toThrow(SyncRejected);
  }
});

it("does not apply a partial page at a reset, hidden tail or epoch boundary", async () => {
  const first = {
    ...hello,
    truncated: true,
    scannedThrough: 12,
    missedEvents: [event(12)],
  };
  const rest = {
    events: [event(14)],
    latestEventId: 20,
    scannedThrough: 20,
    authEpoch: 2,
    hasMore: false,
  };
  for (const page of [
    { ...rest, authEpoch: undefined },
    { ...rest, authEpoch: 4 },
    { ...rest, latestEventId: 7 },
    { ...rest, scannedThrough: 19 },
    { ...rest, scannedThrough: 21 },
    { ...rest, events: [event(12)] },
    { ...rest, events: [event(21)] },
    {
      ...rest,
      events: [{ ...event(14), method: "__state" as StoredEvent["method"] }],
    },
    { ...rest, events: [], hasMore: true, scannedThrough: 12 },
  ]) {
    const read = vi.fn(async () => page);
    expect(await prepareReplay(first, 10, 2, read)).toMatchObject({
      events: [],
      snapshot: true,
      through: page.latestEventId,
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(12, 500);
  }
  const result = await prepareReplay(first, 10, 2, async () => rest);
  expect(result.events.map((e) => e.eventId)).toEqual([12, 14]);
  expect(result.through).toBe(20);
  expect(result.snapshot).toBe(false);
});

it("bounds catchup across all-private pages and a final page over budget", async () => {
  const first = {
    ...hello,
    latestEventId: 5011,
    truncated: true,
    scannedThrough: 11,
  };
  const hidden = vi.fn(async (cursor: number) => ({
    latestEventId: 5011,
    authEpoch: 2,
    scannedThrough: cursor + 1,
    events: [],
    hasMore: true,
  }));
  expect(await prepareReplay(first, 10, 2, hidden)).toMatchObject({
    snapshot: true,
    events: [],
    through: 5011,
  });
  expect(hidden).toHaveBeenCalledTimes(10);
  const end = vi.fn(async (cursor: number) => ({
    latestEventId: 5011,
    authEpoch: 2,
    scannedThrough: cursor + 500,
    events: Array.from({ length: 500 }, (_, i) => event(cursor + 1 + i)),
    hasMore: cursor + 500 < 5011,
  }));
  const result = await prepareReplay(
    { ...first, missedEvents: [event(11)] },
    10,
    2,
    end,
  );
  expect(result).toMatchObject({ snapshot: true, events: [], through: 5011 });
  expect(end).toHaveBeenCalledTimes(10);
});

it("never replays the old role or restores an earlier grant queued before hello", async () => {
  const recovery = await prepareReplay(hello, 10, 2, vi.fn());
  const pending = { method: "permission.requested", params: {} };
  expect(finishRecovery(recovery, [access(1), pending], 2, 2)).toMatchObject({
    snapshot: true,
    authEpoch: 2,
    queued: [],
  });
  expect(finishRecovery(recovery, [access(2), pending], 2, 3)).toMatchObject({
    snapshot: true,
    authEpoch: 3,
    queued: [],
  });
  expect(
    finishRecovery(recovery, [pending, access(3), pending, access(4)], 2, 2),
  ).toMatchObject({ snapshot: true, authEpoch: 4, queued: [access(4)] });
  expect(
    finishRecovery(recovery, [access(4), pending, access(3)], 2, 2),
  ).toMatchObject({ snapshot: true, authEpoch: 4, queued: [] });
  expect(finishRecovery(recovery, [pending], 2, 3)).toMatchObject({
    snapshot: true,
    authEpoch: 3,
    queued: [],
  });
});
