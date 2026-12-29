import type { AgentCommandItem, Thread } from "@prism-rover/protocol";

type Source = Pick<
  Thread,
  | "id"
  | "worktreeId"
  | "repoId"
  | "provider"
  | "profileId"
  | "instanceId"
  | "roleId"
>;
type View = {
  activeNodeId: string | null;
  activeThreadId: string | null;
  threads: readonly Source[];
  agentCommands: AgentCommandItem[];
  agentCommandScope?: string;
};
const empty: AgentCommandItem[] = [];
export function commandScope(host: string | null, thread: Source) {
  return JSON.stringify([
    host,
    thread.repoId,
    thread.worktreeId,
    thread.id,
    thread.provider,
    thread.profileId,
    thread.instanceId,
    thread.roleId,
  ]);
}

// An old result may be cached while a new session is loading or unavailable.
// No caller should interpret that result as a catalogue for the visible session.
export function commandsFor(state: View, id?: string) {
  if (!id || state.activeThreadId !== id || !state.agentCommandScope)
    return empty;
  const thread = state.threads.find((t) => t.id === id);
  return thread &&
    state.agentCommandScope === commandScope(state.activeNodeId, thread)
    ? state.agentCommands
    : empty;
}

const indexes = new WeakMap<
  readonly AgentCommandItem[],
  ReadonlyMap<string, AgentCommandItem>
>();
export function indexCommands(items: readonly AgentCommandItem[]) {
  const cached = indexes.get(items);
  if (cached) return cached;
  const byName = new Map<string, AgentCommandItem>();
  for (const item of items) {
    if (item.name.startsWith("/") && !byName.has(item.name))
      byName.set(item.name, item);
  }
  indexes.set(items, byName);
  return byName;
}
