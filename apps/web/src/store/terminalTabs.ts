import type { PtySession } from "@prism-rover/protocol";
type State = { ptySessions: PtySession[]; activePtyId: string | null };

// The host retains exited processes for scrollback and replays them on refresh.
// Closing a tab belongs to this device, not the shared host process.
const closed = new WeakMap<object, Set<string>>();
export function forgetTerminal(transport: object, id: string) {
  const ids = closed.get(transport) ?? new Set<string>();
  ids.add(id);
  closed.set(transport, ids);
}
export function terminalTabs(
  s: State,
  sessions: PtySession[],
  transport: object,
): State {
  const ids = closed.get(transport);
  const ptySessions = sessions.filter(
    (p) =>
      !p.internalMirror &&
      !ids?.has(p.id) &&
      !(p.status === "exited" && p.exitCode === 0),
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
