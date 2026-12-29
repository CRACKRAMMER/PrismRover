import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { create } from "zustand";
import type { PluginCatalog, PluginItem } from "@prism-rover/protocol";
import {
  initialTransport,
  useWorkbenchStore as store,
} from "@/store/useWorkbenchStore";
import { scopeOf, useDocuments } from "@/store/documents";
import { platform } from "@/platform";
import { pluginKey, samePluginScope } from "./plugin.logic";
import { onChange, pending } from "@/store/pluginEvents";
export { onChange, refreshCatalog } from "@/store/pluginEvents";

export function useLocalPlugins() {
  const local = store(
    (s) =>
      s.access === "control" &&
      !!s.activeNodeId &&
      (s.activeNodeId === initialTransport.localId ||
        s.nodes.some(
          (n) =>
            n.id === s.activeNodeId &&
            (n.kind === "local" || n.linkKind === "local"),
        )),
  );
  const transport = store((s) => s.transport);
  const tree = store((s) => s.activeWorktreeId);
  const allowed = local && !platform.isMobileOS;
  const host = store((s) => s.activeNodeId);
  const scope = useMemo(
    () => ({
      transport,
      activeNodeId: host,
      activeWorktreeId: tree,
      access: allowed ? "control" : "view",
    }),
    [transport, host, tree, allowed],
  );
  // A stale response cannot be shown while waiting for the next effect.
  const [result, show] = useState<{
    scope: typeof scope;
    catalog?: PluginCatalog;
    error?: string;
  }>();
  const seq = useRef(0);
  const refresh = useCallback(() => {
    if (!allowed || !host || !samePluginScope(scope, store.getState())) return;
    const id = ++seq.current;
    const valid = () =>
      id === seq.current && samePluginScope(scope, store.getState());
    void pending
      .read(transport, host, tree, () =>
        transport.call("plugin.list", { worktreeId: tree ?? undefined }),
      )
      .then((catalog) => {
        if (valid()) show({ scope, catalog });
      })
      .catch((e) => {
        if (valid()) show({ scope, error: String(e) });
      });
  }, [allowed, transport, host, tree, scope]);
  useEffect(() => {
    refresh();
    const off = onChange(refresh);
    return () => {
      seq.current++;
      off();
    };
  }, [refresh]);
  const current = result?.scope === scope ? result : undefined;
  return {
    catalog: current?.catalog,
    error: current?.error ?? "",
    refresh,
    allowed,
    transport,
    tree,
    scope,
  };
}
export function openPlugin(item: PluginItem, command: string) {
  const s = store.getState();
  const title = item.summary.manifest.contributes.commands.find(
    (c) => c.id === command,
  )?.title;
  if (
    !title ||
    item.project === false ||
    !s.activeWorktreeId ||
    !s.activeNodeId
  )
    return;
  const scope = scopeOf(s);
  const plugin = {
    id: item.summary.manifest.id,
    digest: item.summary.digest,
    command,
    temporary: !item.enabled,
  };
  const threadId = s.activeThreadId ?? undefined;
  const id = pluginKey(scope, threadId, plugin);
  store.setState({
    settingsOpen: false,
    workspaceView: "chat",
    mobileTab: "chat",
    inspectorOpen: true,
  });
  useDocuments
    .getState()
    .open({ id, scope, kind: "plugin", path: title, threadId, plugin });
}
type Recipe = { scope: string; name: string; prompt: string; source: string };
export const usePluginRecipe = create<{ recipe?: Recipe }>(() => ({}));
