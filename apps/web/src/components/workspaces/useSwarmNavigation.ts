import { useCallback, useEffect, useRef, useState } from "react";
import type { SwarmBoardPost, SwarmSnapshot } from "@prism-rover/protocol";
import { workspaceNavigation } from "@/store/workspaceNavigation";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { appendOrMergeBoardPost, mergeBoardPosts } from "./swarmView.logic";

export function useSwarmNavigation() {
  const transport = useWorkbenchStore((s) => s.transport);
  const showToast = useWorkbenchStore((s) => s.showToast);
  const useNav = workspaceNavigation(transport);
  const focus = useNav((s) => s.focus);
  const swarms = useNav((s) => s.sessions);
  const loadingList = useNav((s) => s.loading);
  const { selectSwarm, setSessions } = useNav.getState();
  const [loaded, setSnapshot] = useState<SwarmSnapshot | null>(null);
  const [loadingSnapshot, setLoadingSnapshot] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const listSeq = useRef(0);
  const fetchSeq = useRef(0);
  const updates = useRef(0);
  const pending = useRef<SwarmBoardPost[]>([]);

  const loadSnapshot = useCallback(
    async (id: string) => {
      const current = useNav.getState().focus;
      if (!id || id !== current.id) return;
      const seq = ++fetchSeq.current;
      const live = () =>
        useNav.getState().focus === current && seq === fetchSeq.current;
      pending.current = [];
      setLoadingSnapshot(true);
      setLoadFailed(false);
      try {
        const { swarm } = await transport.call("swarm.get", { swarmId: id });
        if (!live()) return;
        if (swarm.session.id !== id)
          throw new Error("The host returned a different swarm.");
        setSnapshot({
          ...swarm,
          board: mergeBoardPosts(swarm.board, pending.current),
        });
        setSessions((prev) =>
          prev.map((s) => (s.id === id ? swarm.session : s)),
        );
      } catch (err) {
        if (live()) {
          setLoadFailed(true);
          setSnapshot(null);
          showToast(err instanceof Error ? err.message : String(err), "error");
        }
      } finally {
        if (live()) {
          pending.current = [];
          setLoadingSnapshot(false);
        }
      }
    },
    [useNav, setSessions, transport, showToast],
  );

  const refreshSwarms = useCallback(
    async (reload = true) => {
      const seq = ++listSeq.current;
      const version = updates.current;
      const initial = useNav.getState().focus;
      useNav.setState({ loading: true });
      try {
        const res = await transport.call("swarm.list", undefined);
        if (seq !== listSeq.current) return;
        const list = res.swarms ?? [];
        // A push can precede the response to an earlier list call.
        const live = useNav.getState();
        if (version !== updates.current) {
          const seen = new Map(live.sessions.map((s) => [s.id, s]));
          for (const item of list)
            if (!seen.has(item.id)) seen.set(item.id, item);
          setSessions([...seen.values()]);
        } else setSessions(list);
        if (live.focus !== initial) return;
        const sessions = useNav.getState().sessions;
        if (!initial.id || !sessions.some((s) => s.id === initial.id)) {
          selectSwarm(
            (sessions.find((s) => s.status === "active") ?? sessions[0])?.id ??
              "",
          );
        } else if (reload) await loadSnapshot(initial.id);
      } catch (err) {
        if (seq === listSeq.current) {
          setLoadFailed(true);
          showToast(err instanceof Error ? err.message : String(err), "error");
        }
      } finally {
        if (seq === listSeq.current) useNav.setState({ loading: false });
      }
    },
    [transport, loadSnapshot, selectSwarm, setSessions, showToast, useNav],
  );

  useEffect(() => {
    const offUpdated = transport.on("swarm.updated", ({ swarm }) => {
      ++updates.current;
      const session = swarm.session;
      setSessions((prev) =>
        prev.some((s) => s.id === session.id)
          ? prev.map((s) => (s.id === session.id ? session : s))
          : [session, ...prev],
      );
      const current = useNav.getState().focus;
      if (!current.id) selectSwarm(session.id);
      if (current.id !== session.id) return;
      ++fetchSeq.current;
      pending.current = [];
      setLoadingSnapshot(false);
      setLoadFailed(false);
      setSnapshot((prev) =>
        prev?.session.id === session.id
          ? { ...swarm, board: mergeBoardPosts(swarm.board, prev.board) }
          : swarm,
      );
    });
    const offBoard = transport.on("swarm.boardPosted", ({ swarmId, post }) => {
      if (useNav.getState().focus.id !== swarmId || post.swarmId !== swarmId)
        return;
      pending.current = [...pending.current.slice(-499), post];
      setSnapshot((prev) =>
        prev?.session.id === swarmId
          ? { ...prev, board: appendOrMergeBoardPost(prev.board, post) }
          : prev,
      );
    });
    void refreshSwarms(false);
    return () => {
      ++listSeq.current;
      ++fetchSeq.current;
      offBoard();
      offUpdated();
    };
  }, [refreshSwarms, setSessions, selectSwarm, useNav, transport]);

  useEffect(() => {
    setSnapshot(null);
    if (focus.id) void loadSnapshot(focus.id);
    return () => {
      ++fetchSeq.current;
    };
  }, [focus, loadSnapshot]);

  return {
    useNav,
    focus,
    swarms,
    setSwarms: setSessions,
    loadingList,
    loadingSnapshot,
    loadFailed,
    snapshot: loaded?.session.id === focus.id ? loaded : null,
    setSnapshot,
    loadSnapshot,
    refreshSwarms,
    selectSwarm,
    isCurrent: () => useNav.getState().focus === focus,
  };
}
