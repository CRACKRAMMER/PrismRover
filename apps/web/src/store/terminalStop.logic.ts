import type { PtySession } from "@prism-rover/protocol";

type Session = Pick<PtySession, "id" | "createdAt" | "status">;
type Host = { transport: object; activeNodeId: string | null };
export type StopTarget = Host & Pick<Session, "id" | "createdAt">;
type Snapshot = Host & { ptySessions: readonly Session[] };

export function sameTerminal(a: StopTarget, b: StopTarget): boolean {
  return a.transport === b.transport && a.activeNodeId === b.activeNodeId &&
    a.id === b.id && a.createdAt === b.createdAt;
}

export function stopStatus(state: Snapshot, target: StopTarget) {
  if (state.transport !== target.transport || state.activeNodeId !== target.activeNodeId)
    return "detached";
  return state.ptySessions.find(p => p.id === target.id && p.createdAt === target.createdAt)
    ?.status ?? "detached";
}

// pty.kill acknowledges the signal. Only the host's exit event or a refreshed
// session snapshot can confirm exit. A timeout must leave the shell accessible.
export function waitForTerminalExit(
  source: { getState(): Snapshot; subscribe(listener: () => void): () => void },
  target: StopTarget,
  timeoutMs = 5000,
): Promise<void> {
  if (stopStatus(source.getState(), target) !== "running") return Promise.resolve();
  return new Promise(resolve => {
    function finish() {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    }
    const timer = setTimeout(finish, timeoutMs);
    const unsubscribe = source.subscribe(() => {
      if (stopStatus(source.getState(), target) !== "running") finish();
    });
  });
}
