import { useLayoutEffect, useRef, useState } from "react";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { connectorScope } from "./prReview.logic";

type State = ReturnType<typeof store.getState>;
export function route(s: State) {
  return connectorScope(
    s.worktrees.find((t) => t.id === s.activeWorktreeId),
    s.threads.find((t) => t.id === s.activeThreadId),
    s.access,
    s.activeNodeId,
  );
}

type Channel = "issues" | "pr" | "ci" | "post" | "create" | "worktree" | "send";

// No shared issue or PR cache. One mounted checkout, provider, receiver and
// revision own these responses. Closing a tool also retires its callbacks.
export function useConnectorActions() {
  const transport = store((s) => s.transport);
  const scope = store(route);
  const pending = useRef(new Map<Channel, symbol>());
  const [busy, setBusy] = useState<Partial<Record<Channel, boolean>>>({});
  useLayoutEffect(() => {
    const requests = pending.current;
    return () => {
      requests.clear();
    };
  }, [transport, scope]);

  function current() {
    const s = store.getState();
    return s.transport === transport && route(s) === scope;
  }

  async function run<T>(
    key: Channel,
    work: (s: State) => Promise<T>,
    accepted: (result: T, s: State) => void,
  ) {
    if (!current() || pending.current.has(key)) return;
    const token = Symbol(key);
    pending.current.set(key, token);
    setBusy((b) => ({ ...b, [key]: true }));
    const active = () => pending.current.get(key) === token && current();
    try {
      const result = await work(store.getState());
      if (active()) accepted(result, store.getState());
    } catch (error) {
      if (active())
        store
          .getState()
          .showToast(
            error instanceof Error ? error.message : String(error),
            "error",
          );
    } finally {
      if (pending.current.get(key) === token) {
        pending.current.delete(key);
        setBusy((b) => ({ ...b, [key]: false }));
      }
    }
  }
  return { busy, run };
}
