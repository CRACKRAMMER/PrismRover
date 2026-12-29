import type { ContextAttachment, RpcParams } from "@prism-rover/protocol";
import type { LiveRoverTransport } from "@/transport/live";
import {
  bindHost,
  type RoverTransport,
  type TargetNode,
} from "@/transport/types";
import { isLoopbackUrl, isTauriRuntime } from "@/transport/ws";

// Retain only opaque host/session coordinates locally, never an excerpt or a
// transport secret. Closing the app requires a fresh review. The source and
// destination have no network path to one another through these operations.
type Selection = {
  source: string;
  target: string;
  params: Required<
    Pick<
      RpcParams<"reference.preview">,
      "threadId" | "worktreeId" | "sourceEvents" | "scope"
    >
  >;
  digest: string;
  expires: number;
};
const pending = new Map<string, Selection>();
const unavailable = () =>
  new Error(
    "跨主机引用已失效或主机离线，请重新选择。 / Reconnect both hosts and reselect the excerpt.",
  );

export function trustedSource(pool: LiveRoverTransport, node?: TargetNode) {
  if (!node || node.status !== "online" || !node.id) return false;
  // Native connections are verified by the pinned transport. Browser-based
  // development journeys can only use two dedicated loopback hosts.
  return isTauriRuntime()
    ? pool.canSync(node.id)
    : !!node.url && isLoopbackUrl(node.url);
}

export function sourceConnection(
  pool: LiveRoverTransport,
  source: string,
  target: string,
) {
  const valid = () => {
    const nodes = pool.listNodes();
    const matches = (id: string) => nodes.filter((n) => n.id === id);
    const src = matches(source),
      dest = matches(target);
    return (
      source !== target &&
      src.length === 1 &&
      dest.length === 1 &&
      trustedSource(pool, src[0]) &&
      trustedSource(pool, dest[0])
    );
  };
  if (!valid()) throw unavailable();
  return bindHost(pool, source, valid);
}

function expire() {
  const now = Date.now();
  for (const [id, item] of pending) if (item.expires <= now) pending.delete(id);
}

export async function confirmDeviceExcerpt(
  pool: LiveRoverTransport,
  destination: RoverTransport,
  source: string,
  target: string,
  params: Selection["params"],
  preview: string,
  recipient: Pick<RpcParams<"reference.authorize">, "threadId" | "draft">,
) {
  expire();
  if (!params.scope || pending.size >= 128) throw unavailable();
  const remote = sourceConnection(pool, source, target);
  const check = await remote.call("reference.preview", params);
  if (
    check.scope !== params.scope ||
    check.content !== preview ||
    !check.revision
  )
    throw unavailable();
  // Only the digest is bound to the recipient at confirmation. No text is
  // sent to the target, synced drafts or disk before the actual user send.
  const result = await destination.call("reference.authorize", {
    ...recipient,
    deviceExcerpt: check.revision,
    confirmed: true,
  });
  if (!result.revision || pending.has(result.revision)) throw unavailable();
  pending.set(result.revision, {
    source,
    target,
    params,
    digest: check.revision,
    expires: Date.now() + 1_800_000,
  });
  return result.revision;
}

export function hasDeviceExcerpt(attachments?: ContextAttachment[]) {
  return attachments?.some((a) => a.type === "device_excerpt") ?? false;
}

export async function loadDeviceExcerpts(
  pool: LiveRoverTransport,
  target: string | null,
  attachments: ContextAttachment[],
) {
  expire();
  const resolved: ContextAttachment[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const att of attachments) {
    if (att.type !== "device_excerpt") {
      resolved.push(att);
      continue;
    }
    const revision = att.sourceRevision;
    const selection = revision && pending.get(revision);
    if (
      !revision ||
      !selection ||
      !target ||
      selection.target !== target ||
      att.snippet ||
      att.content ||
      seen.has(revision) ||
      seen.size >= 8
    )
      throw unavailable();
    seen.add(revision);
    const result = await sourceConnection(pool, selection.source, target).call(
      "reference.preview",
      selection.params,
    );
    if (
      !result.content ||
      result.scope !== selection.params.scope ||
      result.revision !== selection.digest ||
      selection.expires <= Date.now()
    )
      throw unavailable();
    total += new TextEncoder().encode(result.content).length;
    if (total > 192_000) throw unavailable();
    resolved.push({ ...att, snippet: result.content });
  }
  for (const revision of seen) {
    const item = pending.get(revision);
    if (!item || !target) throw unavailable();
    sourceConnection(pool, item.source, target);
  }
  return resolved;
}

export function sentExcerpts(attachments?: ContextAttachment[]) {
  for (const att of attachments ?? []) {
    if (att.type === "device_excerpt" && att.sourceRevision)
      pending.delete(att.sourceRevision);
  }
}
