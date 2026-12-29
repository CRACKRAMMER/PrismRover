import { create } from "zustand";
import type { RoverTransport, TargetNode } from "@/transport/types";
import type {
  NeedsYouItem,
  PermissionRequest,
  QuestionRequest,
} from "@prism-rover/protocol";
import { platform } from "@/platform";
import { decisionReceipt } from "./threadSnapshot.logic";
import {
  alertTargets,
  modeFor,
  target,
  reconcile,
  shouldNotify,
  targetKey,
  type NoticeMode,
  type NoticeReceipt,
  rememberReceipt,
  type Awaiting,
  type NoticeTarget,
} from "./attention.logic";

const pref = "prismrover.system-notices";
function load() {
  try {
    return modeFor(localStorage.getItem(pref));
  } catch {
    return "background" as const;
  }
}
export const useAttention = create<{
  items: Awaiting[];
  receipts: NoticeReceipt[];
  mode: NoticeMode;
  configure: (mode: NoticeMode) => void;
  seen: (key: string) => void;
  settled?: (
    nodeId: string,
    kind: "permission" | "question",
    row: PermissionRequest | QuestionRequest,
  ) => void;
  resync?: (nodeId: string) => void;
}>((set) => ({
  items: [],
  receipts: [],
  mode: load(),
  configure(mode) {
    try {
      localStorage.setItem(pref, mode);
    } catch {
      /* memory only */
    }
    set({ mode });
  },
  seen(key) {
    set((s) =>
      s.items.some((x) => x.key === key && !x.seen)
        ? {
            items: s.items.map((x) =>
              x.key === key ? { ...x, seen: true } : x,
            ),
          }
        : s,
    );
  },
}));

function handle() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) =>
    x.toString(16).padStart(2, "0"),
  ).join("");
}

async function readPending(
  pool: RoverTransport,
  nodeId: string,
  includeAlerts = false,
) {
  const [permissions, questions, alerts] = await Promise.all([
    pool.call("permission.list", { status: "pending" }, { nodeId }),
    pool.call("question.list", undefined, { nodeId }),
    includeAlerts
      ? pool.call("needsYou.list", undefined, { nodeId }).catch(() => null)
      : null,
  ]);
  if (
    !Array.isArray(permissions?.permissions) ||
    !Array.isArray(questions?.questions)
  )
    throw new Error("Incomplete request list");
  return {
    permissions: permissions.permissions,
    questions: questions.questions,
    alerts:
      alerts && !alerts.stale && Array.isArray(alerts.items)
        ? alerts.items
        : undefined,
  };
}

export async function readTargets(
  pool: RoverTransport,
  nodeId: string,
  includeAlerts = false,
) {
  const page = await readPending(pool, nodeId, includeAlerts);
  return targetsFor(nodeId, page.permissions, page.questions, page.alerts);
}

export function targetsFor(
  nodeId: string,
  permissions: PermissionRequest[],
  questions: QuestionRequest[],
  alerts: NeedsYouItem[] = [],
) {
  return [
    ...alertTargets(nodeId, alerts),
    ...permissions.map((p) => target(nodeId, "permission", p)),
    ...questions.map((q) => target(nodeId, "question", q)),
  ].filter((v): v is NoticeTarget => !!v);
}

function clearHost(nodeId: string) {
  useAttention.setState((s) => ({
    items: s.items.filter((i) => i.nodeId !== nodeId),
    receipts: s.receipts.filter((i) => i.nodeId !== nodeId),
  }));
}

function replace(nodeId: string, current: NoticeTarget[]) {
  useAttention.setState((s) => ({
    items: reconcile(s.items, nodeId, current, handle, Date.now()),
  }));
}

export type PendingSnapshot = Awaited<ReturnType<typeof readPending>>;
export function installAttention(
  pool: RoverTransport,
  locale: () => string,
  prepareWake: (
    nodeId: string,
  ) => ((result?: PendingSnapshot) => void) | undefined,
) {
  let epoch = 0;
  const live = new Map<string, number>();
  const fetching = new Map<string, number>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const notified = new Set<string>();
  function bump(nodeId: string) {
    if (!live.has(nodeId)) return;
    const value = ++epoch;
    live.set(nodeId, value);
    return value;
  }
  async function sync(nodeId: string, wake = false) {
    const version = bump(nodeId);
    if (!version) return;
    fetching.set(nodeId, version);
    const receive = wake ? prepareWake(nodeId) : undefined;
    try {
      const page = await readPending(pool, nodeId, true);
      if (live.get(nodeId) !== version) return;
      const targets = targetsFor(
        nodeId,
        page.permissions,
        page.questions,
        page.alerts,
      );
      if (!page.alerts)
        targets.push(
          ...useAttention
            .getState()
            .items.filter((i) => i.nodeId === nodeId && i.kind === "alert"),
        );
      replace(nodeId, targets);
      receive?.(page);
    } catch {
      if (live.get(nodeId) === version) receive?.();
      /* an offline snapshot never dismisses a request */
    } finally {
      // A push during an initial read changes one row. Re-read once quiet
      // to recover the other pending requests without losing the push.
      if (fetching.get(nodeId) === version) {
        fetching.delete(nodeId);
        if (live.has(nodeId) && live.get(nodeId) !== version)
          void sync(nodeId, wake);
      }
    }
  }
  function refresh(nodes: TargetNode[]) {
    const ids = new Set(
      nodes
        .filter((n) => n.status === "online" && n.kind !== "ssh")
        .map((n) => n.id),
    );
    for (const id of live.keys())
      if (!ids.has(id)) {
        live.delete(id);
        fetching.delete(id);
        clearHost(id);
      }
    for (const id of ids)
      if (!live.has(id)) {
        live.set(id, 0);
        void sync(id);
      }
  }
  function changed(
    nodeId: string,
    kind: "permission" | "question",
    request?: PermissionRequest | QuestionRequest,
  ) {
    if (!request?.id || !request.threadId || !bump(nodeId)) return;
    const pending = target(nodeId, kind, request);
    const row =
      pending ?? target(nodeId, kind, { ...request, status: "pending" });
    if (!row) return;
    const now = Date.now();
    const identity = targetKey(row);
    useAttention.setState((s) => {
      const entries: NoticeTarget[] = s.items.filter(
        (item) => item.nodeId === nodeId && item.key !== identity,
      );
      if (pending) entries.push(pending);
      return {
        items: reconcile(s.items, nodeId, entries, handle, now),
        receipts: pending
          ? s.receipts
          : rememberReceipt(s.receipts, s.items, row, request.status, now),
      };
    });
    if (!pending) return;
    const key = targetKey(pending);
    if (notified.has(key) || timers.has(key)) return;
    const timer = setTimeout(async () => {
      timers.delete(key);
      if (!live.has(nodeId)) return;
      try {
        const { access } = await pool.call("device.access", undefined, {
          nodeId,
        });
        if (!live.has(nodeId)) return;
        const { items, mode } = useAttention.getState();
        const item = items.find((i) => i.key === key);
        if (
          !item ||
          !shouldNotify(
            mode,
            document.visibilityState === "visible",
            access === "control",
            item.seen,
          )
        )
          return;
        if (notified.size > 1024)
          notified.delete(notified.keys().next().value!);
        notified.add(key);
        await platform.notify(
          item.kind === "question",
          locale() === "zh",
          item.handle,
        );
      } catch {
        /* system prompt unavailable; the in-app request remains */
      }
    }, 320);
    timers.set(key, timer);
  }
  const wake = () => {
    if (document.visibilityState === "visible")
      for (const id of live.keys()) void sync(id, true);
  };
  document.addEventListener("visibilitychange", wake);
  useAttention.setState({ settled: changed, resync: (id) => void sync(id) });
  const off = [
    pool.onNodes(refresh),
    pool.on("thread.event", (v, m) => {
      const receipt = v?.event && decisionReceipt(v.event);
      if (receipt) changed(m.nodeId, receipt.kind, receipt.row);
    }),
    pool.on("permission.requested", (v, m) =>
      changed(m.nodeId, "permission", v?.permission),
    ),
    pool.on("permission.resolved", (v, m) =>
      changed(m.nodeId, "permission", v?.permission),
    ),
    pool.on("question.requested", (v, m) =>
      changed(m.nodeId, "question", v?.question),
    ),
    pool.on("question.resolved", (v, m) =>
      changed(m.nodeId, "question", v?.question),
    ),
    // Other hosts contribute opaque alert routes only. Do not retain
    // verification output, titles or model details in the notification store.
    pool.on("needsYou.updated", (payload, { nodeId }) => {
      if (payload?.stale || !Array.isArray(payload?.items) || !bump(nodeId))
        return;
      const actions = useAttention
        .getState()
        .items.filter((row) => row.nodeId === nodeId && row.kind !== "alert");
      replace(nodeId, [...actions, ...alertTargets(nodeId, payload.items)]);
    }),
    pool.on("device.accessChanged", (_, m) => {
      clearHost(m.nodeId);
      void sync(m.nodeId);
    }),
  ];
  refresh(pool.listNodes());
  return () => {
    document.removeEventListener("visibilitychange", wake);
    live.clear();
    fetching.clear();
    for (const offOne of off) offOne();
    for (const timer of timers.values()) clearTimeout(timer);
    useAttention.setState({
      items: [],
      receipts: [],
      settled: undefined,
      resync: undefined,
    });
  };
}
