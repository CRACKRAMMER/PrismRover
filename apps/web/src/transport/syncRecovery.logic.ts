import {
  PROTOCOL_VERSION,
  type NodeInfo,
  type RpcResult,
  type StoredEvent,
} from "@prism-rover/protocol";

const MAX_REPLAY_EVENTS = 5_000;
const MAX_REPLAY_PAGES = 10;
const REPLAY_PAGE_LIMIT = 500;

// Messages are intentionally fixed. Do not echo an unverified host response.
const syncIssues = {
  identity: [
    "主机身份不一致，请核对配对信息。",
    "Unexpected host identity. Check pairing details.",
  ],
  fingerprint: [
    "主机证书与连接不一致，请在主机核实指纹。",
    "Host fingerprint mismatch. Check the certificate on the host.",
  ],
  protocol: [
    "协议不兼容，请更新主机或客户端后重试。",
    "Incompatible protocol version. Update the host or client and reconnect.",
  ],
  cursor: [
    "主机同步游标无效，请检查主机后重试。",
    "Invalid synchronization cursor. Check the host before reconnecting.",
  ],
};
export class SyncRejected extends Error {
  constructor(issue: keyof typeof syncIssues) {
    super(syncIssues[issue].join(" / "));
  }
}
export function syncNotice(message: string | undefined, zh: boolean) {
  return Object.values(syncIssues).find(
    (pair) => pair.join(" / ") === message,
  )?.[zh ? 0 : 1];
}

export function verifyIdentity(info: NodeInfo, expected?: string) {
  if (
    typeof info?.id !== "string" ||
    !/^[a-z0-9_.-]{1,160}$/i.test(info.id) ||
    (expected !== undefined && info.id !== expected)
  )
    throw new SyncRejected("identity");
  if (info.protocolVersion !== PROTOCOL_VERSION)
    throw new SyncRejected("protocol");
}

const position = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
export function validPush(method: unknown, id: unknown) {
  return (
    typeof method === "string" &&
    method.length > 0 &&
    !method.startsWith("__") &&
    (id === undefined || id === null || position(id))
  );
}
export function accessEpoch(params: unknown): number | undefined {
  const value = (params as { authEpoch?: unknown } | null)?.authEpoch;
  return position(value) ? value : undefined;
}

export type Recovery = {
  latest: number;
  through: number;
  authEpoch?: number;
  snapshot: boolean;
  events: StoredEvent[];
};

// Transport-independent validation. No events or cursor are published while
// paging. Interior holes are legitimate when private records are filtered.
// A bad ordering, interrupted epoch or unfinished tail needs an authorized
// snapshot, never a partially applied replay or an unbounded reconnect loop.
export async function prepareReplay(
  hello: RpcResult<"sync.hello">,
  previous: number,
  previousEpoch: number | undefined,
  read: (cursor: number, limit: number) => Promise<RpcResult<"sync.replay">>,
): Promise<Recovery> {
  const result: Recovery = {
    latest: hello.latestEventId,
    through: previous,
    authEpoch: hello.authEpoch,
    snapshot: false,
    events: [],
  };
  const snapshot = () => {
    result.events.length = 0;
    result.through = result.latest;
    result.snapshot = true;
    return result;
  };
  let page: RpcResult<"sync.hello"> | RpcResult<"sync.replay"> = hello;
  for (let n = 0; ; n++) {
    if (
      !position(page?.latestEventId) ||
      (page.authEpoch !== undefined && !position(page.authEpoch)) ||
      (page.oldestEventId !== undefined && !position(page.oldestEventId))
    )
      throw new SyncRejected("cursor");
    const cursor = result.through;
    const reset =
      page.latestEventId < result.latest || page.latestEventId < cursor;
    const changed =
      n === 0
        ? previousEpoch !== undefined && previousEpoch !== page.authEpoch
        : result.authEpoch !== page.authEpoch;
    result.authEpoch = page.authEpoch;
    result.latest = page.latestEventId;
    if (
      changed ||
      reset ||
      page.snapshotRequired ||
      (cursor > 0 &&
        page.oldestEventId !== undefined &&
        cursor + 1 < page.oldestEventId)
    )
      return snapshot();
    if ((n === 0) !== "missedEvents" in page) return snapshot();
    const events = "missedEvents" in page ? page.missedEvents : page.events;
    const more = "missedEvents" in page ? page.truncated : page.hasMore;
    if (
      !Array.isArray(events) ||
      events.length > REPLAY_PAGE_LIMIT ||
      result.events.length + events.length > MAX_REPLAY_EVENTS ||
      typeof more !== "boolean"
    )
      return snapshot();
    let last = cursor;
    for (const event of events) {
      if (
        !position(event?.eventId) ||
        event.eventId <= last ||
        !validPush(event.method, event.eventId)
      )
        return snapshot();
      last = event.eventId;
    }
    const through =
      page.scannedThrough ??
      (cursor === 0 && events.length === 0 && !more ? result.latest : last);
    if (
      !position(through) ||
      through < last ||
      through > result.latest ||
      (more && through === cursor) ||
      (!more && through !== result.latest)
    )
      return snapshot();
    result.events.push(...events);
    result.through = through;
    if (!more) return result;
    if (n >= MAX_REPLAY_PAGES || result.events.length >= MAX_REPLAY_EVENTS)
      return snapshot();
    page = await read(through, REPLAY_PAGE_LIMIT);
  }
}

type Queued = { method: string; params?: unknown };
// The old handle can remain in use until a replacement is verified and its
// pin persisted. Access changes in this window invalidate the old projection,
// including any queued ephemeral output from before the last access change.
export function finishRecovery<T extends Queued>(
  recovery: Recovery,
  queued: readonly T[],
  previousEpoch: number | undefined,
  liveEpoch: number | undefined,
) {
  const changedWhileDialing =
    liveEpoch !== previousEpoch && liveEpoch !== recovery.authEpoch;
  const boundary = queued.findLastIndex(
    (event) => event.method === "device.accessChanged",
  );
  if (boundary < 0 && !changedWhileDialing) return { ...recovery, queued };
  // The hello may already include a later permission revision than a push
  // delivered immediately after the socket opened. Epochs are comparable
  // within this handshake, never across a prior host restart.
  let epoch = recovery.authEpoch;
  if (
    changedWhileDialing &&
    liveEpoch !== undefined &&
    (epoch === undefined || liveEpoch > epoch)
  )
    epoch = liveEpoch;
  for (const message of queued) {
    if (message.method !== "device.accessChanged") continue;
    const next = accessEpoch(message.params);
    if (next !== undefined && (epoch === undefined || next > epoch))
      epoch = next;
  }
  const hasCurrentGrant =
    boundary >= 0 && accessEpoch(queued[boundary].params) === epoch;
  return {
    ...recovery,
    events: [] as StoredEvent[],
    snapshot: true,
    through: recovery.latest,
    authEpoch: epoch,
    queued: hasCurrentGrant ? queued.slice(boundary) : [],
  };
}
