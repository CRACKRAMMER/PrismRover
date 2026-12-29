import type {
  ContextAttachment,
  DelegationRoute,
  Thread,
} from "@prism-rover/protocol";
import type { JSONContent } from "@tiptap/core";
import { isDelegatedThread, ownerLookup } from "./needsYou.logic";

export function relayRoute(origin: string, th: Thread): DelegationRoute {
  return {
    origin,
    child: th.id,
    turn: th.turnCount,
    worktreeId: th.worktreeId,
    roleId: th.roleId ?? "",
    provider: th.provider,
    model: th.model,
    profileId: th.profileId ?? "",
    instanceId: th.instanceId ?? "",
    policy: th.policy,
    reasoningEffort: th.reasoningEffort || undefined,
  };
}

export function relayTargets(threads: Thread[], origin: string | undefined) {
  if (!origin) return [];
  const owner = ownerLookup(threads, false);
  return threads
    .filter(
      (th) =>
        isDelegatedThread(th) &&
        th.id !== origin &&
        th.turnCount > 0 &&
        (!th.lifecycle || th.lifecycle === "active") &&
        owner(th.id) === origin,
    )
    .map((th) => ({
      thread: th,
      route: relayRoute(origin, th),
      name: th.roleId!.split(":").slice(2).join(":").trim() || th.title,
    }));
}

// These are snapshots, or paths interpreted inside the recipient's own checkout.
// Never forward a live grant, share, host excerpt or service-specific reference.
export function canForwardFiles(
  provider: string,
  text: string,
  attachments: readonly ContextAttachment[],
) {
  const refs = text.split("[[ref:");
  const ids = new Set<string>();
  return (
    refs.length === attachments.length + 1 &&
    attachments.every((a, i) => {
      if (
        !a.refId ||
        ids.has(a.refId) ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(a.refId) ||
        !refs[i + 1].startsWith(a.refId + "]]") ||
        a.onDemand ||
        a.sourceId ||
        a.sourceThread ||
        a.sourceEvent ||
        a.sourceRevision ||
        a.sourcePath ||
        a.sourceEvents?.length ||
        a.extension ||
        a.lineStart ||
        a.lineEnd
      )
        return false;
      ids.add(a.refId);
      if (a.type === "file")
        return (
          !!a.path &&
          !a.snippet &&
          !a.content &&
          !a.mime &&
          !/[:\\]/.test(a.path) &&
          a.path
            .replace(/\/+$/, "")
            .split("/")
            .every((s) => s && s !== "." && s !== "..")
        );
      if (a.type === "external")
        return !!a.snippet && !a.path && !a.content && !a.mime;
      return (
        a.type === "image" &&
        provider === "api" &&
        !!a.content &&
        !!a.mime &&
        !a.path &&
        !a.snippet
      );
    })
  );
}

export function forwardLabel(
  text: string,
  attachments: readonly ContextAttachment[] = [],
) {
  const labels = new Map(attachments.map((a) => [a.refId, a.label]));
  return text.replace(
    /\[\[ref:([a-zA-Z0-9_-]+)\]\]/g,
    (_, id) => "@" + (labels.get(id) ?? "…"),
  );
}

type RelayIntent =
  | { valid: false }
  | { valid: true; route: DelegationRoute; text: string; name: string };
// Only editor atoms establish a recipient. Text pasted from another app never
// changes the route. If a draft lost the atom, never silently send to its owner.
export function relayIntent(
  doc: JSONContent | undefined,
  text: string,
  origin: string,
  threads: Thread[],
): RelayIntent | undefined {
  const markers = text.match(/\[\[to:[a-z0-9]{3,64}\]\]/g);
  if (!markers) return undefined;
  if (markers.length !== 1 || !doc) return { valid: false };
  const atoms: JSONContent[] = [];
  const visit = (node: JSONContent) => {
    if (node.type === "roverRef" && node.attrs?.kind === "delegate")
      atoms.push(node);
    node.content?.forEach(visit);
  };
  visit(doc);
  const attrs = atoms[0]?.attrs;
  if (
    atoms.length !== 1 ||
    !attrs?.relay ||
    "[[to:" + attrs.refId + "]]" !== markers[0]
  )
    return { valid: false };
  const target = relayTargets(threads, origin).find(
    (t) => t.thread.id === attrs.relay.child,
  );
  if (
    !target ||
    Object.entries(target.route).some(([k, v]) => attrs.relay[k] !== v)
  )
    return { valid: false };
  return {
    valid: true,
    route: target.route,
    text: text.replace(markers[0], "").trim(),
    name: target.name,
  };
}
