import { useEffect } from "react";
import { create } from "zustand";
import type { AppearanceSnapshot } from "@prism-rover/protocol";
import { initialTransport } from "@/store/useWorkbenchStore";
import { useAppearance, validatedShared, type Shared } from "./appearance";

interface Link {
  host: string;
  revision?: string;
  base?: string;
}
interface Conflict {
  value: Shared;
  revision: string;
  writable: boolean;
}
interface State {
  link?: Link;
  conflict?: Conflict;
  status: "off" | "pending" | "ready" | "offline" | "conflict" | "denied";
  choose: (host: string) => void;
}
const key = "prismrover.appearance.sync.v1";
function load(): Link | undefined {
  try {
    const link = JSON.parse(localStorage.getItem(key) ?? "null");
    if (typeof link?.host === "string" && link.host) return link;
  } catch {
    /* No persisted preference. */
  }
}
const initial = load();
export const useSync = create<State>((set) => ({
  link: initial,
  status: initial ? "pending" : "off",
  choose: (host) => {
    const link = host ? { host } : undefined;
    if (link) localStorage.setItem(key, JSON.stringify(link));
    else localStorage.removeItem(key);
    set({ link, conflict: undefined, status: link ? "pending" : "off" });
  },
}));

// A simultaneous edit on another device must not be overwritten by the last
// device to reconnect. Only the selected host is used, even when tabs change.
export function reconcile(link: Link, local: Shared, snapshot: AppearanceSnapshot) {
  const remote = snapshot.value == null ? undefined : validatedShared(snapshot.value);
  const mine = JSON.stringify(local);
  if (!remote) return snapshot.writable ? "send" : "wait";
  if (mine === JSON.stringify(remote)) return "same";
  if (link.base === mine) return "receive";
  if (snapshot.writable && link.revision === snapshot.revision) return "send";
  return "conflict";
}
let busy = false;
export async function syncNow(decision?: "send" | "receive") {
  const { link, conflict } = useSync.getState();
  const { saved, draft, commit } = useAppearance.getState();
  if (!link || draft || busy) return;
  const nodeId = link.host;
  const current = () =>
    useSync.getState().link === link && useAppearance.getState().saved === saved && !useAppearance.getState().draft;
  busy = true;
  try {
    if (!initialTransport.canSync(nodeId)) throw Error("offline");
    const options = { nodeId, timeoutMs: 5500 };
    let snap = await initialTransport.call("appearance.get", undefined, options);
    if (!current()) return;
    let action = reconcile(link, saved.shared, snap);
    if (
      action === "conflict" &&
      conflict &&
      decision &&
      conflict.revision === snap.revision &&
      (decision === "receive" || snap.writable)
    )
      action = decision;
    if (action === "wait") {
      useSync.setState({ status: "pending", conflict: undefined });
      return;
    }
    if (action === "conflict") {
      useSync.setState({
        status: "conflict",
        conflict: { value: validatedShared(snap.value), revision: snap.revision, writable: snap.writable },
      });
      return;
    }
    if (action === "send") {
      snap = await initialTransport.call("appearance.save", { revision: snap.revision, value: saved.shared }, options);
      if (!current()) return;
    }
    const shared = validatedShared(snap.value);
    if (action === "receive") commit({ ...saved, shared });
    const next = { host: nodeId, revision: snap.revision, base: JSON.stringify(shared) };
    localStorage.setItem(key, JSON.stringify(next));
    useSync.setState({ link: next, status: "ready", conflict: undefined });
  } catch (err) {
    if (current())
      useSync.setState({
        status: /permission|not enabled|denied/i.test(String(err)) ? "denied" : "offline",
        conflict: undefined,
      });
  } finally {
    busy = false;
  }
}
export function useSyncLoop() {
  const host = useSync((s) => s.link?.host);
  const saved = useAppearance((s) => s.saved);
  useEffect(() => {
    if (!host) return;
    const poll = () => void syncNow();
    const timer = setInterval(poll, 8000);
    const off = initialTransport.onNodes(poll);
    window.addEventListener("online", poll);
    poll();
    return () => {
      off();
      clearInterval(timer);
      window.removeEventListener("online", poll);
    };
  }, [host, saved]);
}
