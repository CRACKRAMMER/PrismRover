// Routing metadata only. The notification service must never see paths, titles,
// commands, device names or question bodies.
export type RequestKind = "permission" | "question" | "alert";
export type NoticeTarget = {
  nodeId: string;
  kind: RequestKind;
  threadId: string;
  id: string;
  createdAt: string;
};
export type Awaiting = NoticeTarget & {
  key: string;
  seen: boolean;
  handle: string;
  since: number;
};
export type NoticeMode = "background" | "always" | "off";
export function targetKey(t: NoticeTarget) {
  return JSON.stringify([t.nodeId, t.kind, t.threadId, t.id, t.createdAt]);
}
export function target(
  nodeId: string,
  kind: RequestKind,
  value?: {
    threadId?: string;
    status?: string;
    id?: string;
    createdAt?: string;
  },
): NoticeTarget | undefined {
  if (
    value?.status !== "pending" ||
    !nodeId ||
    !value.threadId ||
    !value.id ||
    typeof value.id !== "string" ||
    typeof value.threadId !== "string" ||
    typeof value.createdAt !== "string"
  )
    return;
  return {
    nodeId,
    kind,
    threadId: value.threadId,
    id: value.id,
    createdAt: value.createdAt,
  };
}

export function reconcile(
  old: Awaiting[],
  nodeId: string,
  pending: NoticeTarget[],
  create: () => string,
  now: number,
) {
  const out = old.filter((x) => x.nodeId !== nodeId);
  const prev = new Map(old.map((x) => [x.key, x]));
  const seen = new Set<string>();
  for (const row of pending) {
    if (row.nodeId !== nodeId) continue;
    const key = targetKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(
      prev.get(key) ?? {
        ...row,
        key,
        seen: false,
        handle: create(),
        since: now,
      },
    );
  }
  return out;
}
export function modeFor(value: unknown): NoticeMode {
  return value === "off" || value === "always" ? value : "background";
}
export function shouldNotify(
  mode: NoticeMode,
  visible: boolean,
  canControl: boolean,
  seen: boolean,
) {
  return (
    canControl && !seen && mode !== "off" && (!visible || mode === "always")
  );
}
const NOTICE_LIFETIME = 24 * 3600_000;
export function lookupNotice<T extends Pick<Awaiting, "handle" | "since">>(
  rows: readonly T[],
  handle: string,
  now: number,
) {
  if (!/^[a-f0-9]{32}$/.test(handle)) return;
  return rows.find(
    (e) =>
      e.handle === handle && now >= e.since && now - e.since <= NOTICE_LIFETIME,
  );
}

export function alertTargets(
  nodeId: string,
  rows: readonly {
    kind: string;
    id: string;
    threadId: string;
    createdAt: string;
  }[],
): NoticeTarget[] {
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row) => {
    if (
      !row ||
      (row.kind !== "verification_failed" && row.kind !== "quota_429")
    )
      return [];
    const route = target(nodeId, "alert", { ...row, status: "pending" });
    return route ? [route] : [];
  });
}

// One pending total. Reading a card only clears its unread marker. Muting
// system notifications must not edit or hide pending work. The active host
// owns the full cards; only other hosts contribute opaque routing metadata.
export function summarizeInbox(
  activeNodeId: string | null,
  local: readonly { key: string }[],
  routes: readonly Awaiting[],
) {
  const localKeys = new Set(local.map((e) => e.key));
  const remote: Awaiting[] = [];
  const unseen = new Set<string>();
  const known = new Set<string>();
  for (const row of routes) {
    if (known.has(row.key)) continue;
    known.add(row.key);
    if (row.nodeId !== activeNodeId) remote.push(row);
    else if (!localKeys.has(row.key)) continue;
    if (!row.seen) unseen.add(row.key);
  }
  return { count: localKeys.size + remote.length, remote, unseen };
}

// A terminal push can only close the exact incarnation which produced the
// notice. Keep just the opaque handle and a display outcome in memory.
export type ReceiptStatus =
  | "answered"
  | "cancelled"
  | "timed_out"
  | "approved"
  | "denied"
  | "resolved";
export type NoticeReceipt = Pick<Awaiting, "nodeId" | "handle" | "since"> & {
  status: ReceiptStatus;
};

export function rememberReceipt(
  previous: NoticeReceipt[],
  pending: Awaiting[],
  closed: NoticeTarget,
  status: string,
  now: number,
): NoticeReceipt[] {
  const key = targetKey(closed);
  const match = pending.find((item) => item.key === key);
  if (!match || !lookupNotice([match], match.handle, now)) return previous;
  const outcome = status === "allowed" ? "approved" : status;
  if (closed.kind === "question") {
    if (
      outcome !== "answered" &&
      outcome !== "cancelled" &&
      outcome !== "timed_out"
    )
      return previous;
  } else if (
    closed.kind !== "permission" ||
    (outcome !== "approved" && outcome !== "denied" && outcome !== "resolved")
  ) {
    return previous;
  }
  const retained = previous.filter(
    (item) =>
      item.handle !== match.handle &&
      now >= item.since &&
      now - item.since <= NOTICE_LIFETIME,
  );
  return [
    ...retained.slice(-255),
    {
      nodeId: match.nodeId,
      handle: match.handle,
      since: match.since,
      status: outcome,
    },
  ];
}

const labels: Record<ReceiptStatus, [string, string]> = {
  answered: ["Question already answered.", "问题已回答。"],
  cancelled: ["Question already closed.", "问题已结束。"],
  timed_out: ["Question timed out.", "问题已超时。"],
  approved: ["Request already approved.", "请求已批准。"],
  denied: ["Request already denied.", "请求已拒绝。"],
  resolved: ["Request already handled.", "请求已处理。"],
};
export function receiptMessage(receipt: NoticeReceipt, zh: boolean) {
  return labels[receipt.status][zh ? 1 : 0];
}
