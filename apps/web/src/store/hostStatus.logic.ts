import type { TargetNode } from "@/transport/types";
import type { RateLimitGuardStatus } from "@prism-rover/protocol";

type Node = Pick<
  TargetNode,
  "id" | "status" | "url" | "dtlsFingerprint" | "viaNodeId" | "kind"
>;
type Selection = {
  activeNodeId: string | null;
  nodes: readonly Node[];
  connectionState: { phase: string };
};

// A missing preference means this is a first launch. Once the user has
// interacted, startup is undefined and no delayed handshake can steal focus.
export function startupSelection(
  nodes: readonly Pick<
    TargetNode,
    "id" | "kind" | "status" | "preferredOnStartup"
  >[],
  startup?: { saved?: string },
) {
  if (!startup) return undefined;
  return nodes.find(
    (n) =>
      n.status === "online" &&
      n.kind !== "ssh" &&
      (startup.saved ? n.id === startup.saved : n.preferredOnStartup),
  )?.id;
}

// The transport pool stays open while *any* of its hosts is online.
export function connectedHost(state: Selection): string | null {
  const id = state.activeNodeId;
  return id &&
    state.connectionState.phase === "open" &&
    state.nodes.some((n) => n.id === id && n.status === "online")
    ? id
    : null;
}

export function quotaScope(node: Node | undefined) {
  if (!node || node.status === "error" || node.kind === "ssh") return null;
  return JSON.stringify([
    node.id,
    node.viaNodeId,
    node.url,
    node.dtlsFingerprint,
  ]);
}

export function selectedQuotaScope(s: Selection) {
  return s.connectionState.phase === "unauthorized"
    ? null
    : quotaScope(s.nodes.find((n) => n.id === s.activeNodeId));
}

export type QuotaReport = Pick<
  RateLimitGuardStatus,
  "quotas" | "cooldowns" | "cooldownsAvailable"
>;
export type QuotaHistory = ReadonlyMap<
  string,
  { report: QuotaReport; received: string }
>;

// Offline display never restores settings, account credentials or write access.
// Keep only successful reports for the current in-memory roster.
export function rememberQuota(
  history: QuotaHistory,
  key: string,
  status: RateLimitGuardStatus,
  received: string,
): QuotaHistory {
  const next = new Map(history);
  if (status.cooldownsAvailable === false) next.delete(key);
  else
    next.set(key, {
      report: { quotas: status.quotas, cooldowns: status.cooldowns },
      received,
    });
  return next;
}

export function pruneQuotas(
  history: QuotaHistory,
  state: Selection,
): QuotaHistory {
  if (!history.size) return history;
  if (state.connectionState.phase === "unauthorized") return new Map();
  const allowed = new Set(state.nodes.map(quotaScope));
  const valid = [...history].filter(([key]) => allowed.has(key));
  return valid.length === history.size ? history : new Map(valid);
}
