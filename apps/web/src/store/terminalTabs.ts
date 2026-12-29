import type { PtySession } from "@prism-rover/protocol";
type State = { ptySessions: PtySession[]; activePtyId: string | null };

// The host retains exited processes for scrollback and replays them on refresh.
// Closing a tab belongs to this device, not the shared host process.
type Exit = Pick<PtySession, "exitCode" | "exitedAt">;
type Memory = { closed?: boolean; exit?: Exit };
const seen = new WeakMap<object, Map<string, Memory>>();
const index = (host: string | null, id: string) => JSON.stringify([host, id]);
function remember(
  transport: object,
  host: string | null,
  id: string,
  value: Memory,
) {
  const map = seen.get(transport) ?? new Map<string, Memory>();
  seen.set(transport, map);
  const key = index(host, id);
  const last = map.get(key);
  map.delete(key);
  map.set(key, { ...last, ...value });
  // The daemon retains 16 old processes. Keep a bounded window large enough
  // for delayed create acknowledgements without retaining any terminal output.
  if (map.size > 512) map.delete(map.keys().next().value!);
}
export function rememberTerminalExit(
  transport: object,
  host: string | null,
  id: string,
  exit: Exit,
) {
  remember(transport, host, id, { exit });
}
export function terminalStatus(
  transport: object,
  host: string | null,
  session: PtySession,
): PtySession {
  if (session.status === "exited") {
    rememberTerminalExit(transport, host, session.id, {
      exitedAt: session.exitedAt,
      exitCode: session.exitCode,
    });
    return session;
  }
  const exit = seen.get(transport)?.get(index(host, session.id))?.exit;
  return exit ? { ...session, ...exit, status: "exited" } : session;
}
export function forgetTerminal(
  transport: object,
  id: string,
  host: string | null = null,
) {
  remember(transport, host, id, { closed: true });
}

export function reconcileTerminals(
  before: PtySession[],
  live: PtySession[],
  snapshot: PtySession[],
) {
  if (live === before) return snapshot;
  const known = new Map(before.map((p) => [p.id, p]));
  const result = new Map(snapshot.map((p) => [p.id, p]));
  for (const p of live) {
    if (known.get(p.id) !== p && result.get(p.id)?.status !== "exited")
      result.set(p.id, p);
  }
  return [...result.values()];
}

export function terminalTabs(
  s: State & { activeNodeId?: string | null },
  sessions: PtySession[],
  transport: object,
  pinned: (session: PtySession) => boolean = () => false,
): State {
  const host = s.activeNodeId ?? null;
  const ptySessions = sessions
    .map((p) => terminalStatus(transport, host, p))
    .filter(
      (p) =>
        !p.internalMirror &&
        !seen.get(transport)?.get(index(host, p.id))?.closed &&
        !(p.status === "exited" && p.exitCode === 0 && !pinned(p)),
    );
  const active = ptySessions.find((p) => p.id === s.activePtyId);
  if (active) return { ptySessions, activePtyId: active.id };
  const i = s.ptySessions.findIndex((p) => p.id === s.activePtyId);
  const live = new Set(
    ptySessions.filter((p) => p.status === "running").map((p) => p.id),
  );
  const neighbors =
    i < 0
      ? []
      : [...s.ptySessions.slice(i + 1), ...s.ptySessions.slice(0, i).reverse()];
  const next =
    neighbors.find((p) => live.has(p.id)) ??
    ptySessions.find((p) => live.has(p.id)) ??
    ptySessions[0];
  return { ptySessions, activePtyId: next?.id ?? null };
}
