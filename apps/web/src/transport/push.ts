import { platform } from "@/platform";
import { initialTransport, useWorkbenchStore } from "@/store/useWorkbenchStore";
import { readTargets } from "@/store/attention";
import { saved } from "./pairing";

export function listenForPush(bridge: NonNullable<Window["AndroidPush"]>) {
  let stopped = false;
  let running = false;
  let again = false;
  let revision = 0;
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const synced = new Map<string, string>();

  const refresh = async () => {
    if (stopped || document.visibilityState === "hidden") return;
    if (running) {
      again = true;
      return;
    }
    clearTimeout(retry);
    running = true;
    let retryNeeded = false;
    const attempt = revision;
    const stale = () =>
      stopped || revision !== attempt || document.visibilityState === "hidden";
    try {
      if (!bridge.isReady()) {
        retryNeeded = true;
        bridge.refreshState();
        return;
      }
      const routes = (await saved()).filter(
        (r) => r.expectedHost && r.pinnedFingerprint,
      );
      if (stale()) return;
      for (const wake of bridge.pendingWakeups()) {
        if (stale()) return;
        const candidates = routes.filter(
          (r) => (r.rtc?.hostId ?? r.expectedHost) === wake.deviceId,
        );
        if (candidates.length !== 1) {
          if (wake.clicked)
            useWorkbenchStore
              .getState()
              .showToast("请检查主机配对 / Check host pairing", "info");
          bridge.acknowledgeWakeup(wake.deviceId, wake.id);
          continue;
        }
        const route = candidates[0];
        const nodeId = route.expectedHost!;
        initialTransport.restore(route);
        if (!initialTransport.canSync(nodeId)) {
          retryNeeded = true;
          continue;
        }
        try {
          const before = useWorkbenchStore.getState();
          const targets = await readTargets(initialTransport, nodeId);
          if (stale()) return;
          if (!initialTransport.canSync(nodeId)) {
            retryNeeded = true;
            continue;
          }
          const state = useWorkbenchStore.getState();
          if (
            wake.clicked &&
            state.activeNodeId === before.activeNodeId &&
            state.activeThreadId === before.activeThreadId
          ) {
            if (!state.nodes.some((node) => node.id === nodeId)) {
              retryNeeded = true;
              continue;
            }
            // A blind wake identifies only a host. Never guess a specific
            // approval or bypass the mobile banner's review step.
            if (targets.length) {
              if (state.activeNodeId !== nodeId) await state.selectNode(nodeId);
              if (stale()) return;
              if (useWorkbenchStore.getState().activeNodeId === nodeId)
                useWorkbenchStore.getState().setMobileTab("chat");
            } else
              state.showToast(
                state.locale === "zh"
                  ? "主机已同步，暂无待办。"
                  : "Host synced. Nothing pending.",
                "info",
              );
          }
          if (useWorkbenchStore.getState().activeNodeId === nodeId)
            await useWorkbenchStore.getState().refreshAll();
          if (stale()) return;
          if (!initialTransport.canSync(nodeId)) {
            retryNeeded = true;
            continue;
          }
          bridge.acknowledgeWakeup(wake.deviceId, wake.id);
        } catch {
          // Keep until authenticated direct reads succeed.
          retryNeeded = true;
        }
      }
      const endpoint = bridge.getEndpoint();
      let status = endpoint ? "local" : "off";
      const seen = new Set<string>();
      for (const route of routes) {
        if (stale()) return;
        if (!route.rtc) continue;
        const { coordUrl, clientId } = route.rtc;
        const key = JSON.stringify([coordUrl, clientId]);
        if (seen.has(key)) continue;
        seen.add(key);
        if (synced.get(key) !== endpoint) {
          try {
            await platform.native.coordRequest({
              coordUrl,
              deviceId: clientId,
              method: "POST",
              path:
                "/api/v1/devices/" +
                encodeURIComponent(clientId) +
                "/push-endpoint",
              body: { pushEndpoint: endpoint },
            });
            if (stale()) return;
            synced.set(key, endpoint);
          } catch {
            status = "failed";
            retryNeeded = true;
            continue;
          }
        }
        if (endpoint && status !== "failed") status = "synced";
      }
      if (stale()) return;
      document.documentElement.dataset.pushSync = status;
      window.dispatchEvent(new Event("prismrover-push-status"));
    } catch {
      // Device storage may still be locked during startup.
      retryNeeded = true;
    } finally {
      running = false;
      if (again && !stopped) {
        again = false;
        void refresh();
      } else if (retryNeeded && !stale()) {
        const delay = Math.min(30_000, 1000 * 2 ** Math.min(failures++, 5));
        retry = setTimeout(refresh, delay);
      } else failures = 0;
    }
  };
  const invalidate = (event: Event) => {
    if (event.type !== "focus" && event.type !== "online") revision++;
    // An in-flight POST may have changed the coordinator even if its reply
    // is obsolete. Repeat with the current registration in that case.
    if (
      event.type === "prismrover-pairing-changed" ||
      (running && event.type === "prismrover-push-sync")
    )
      synced.clear();
    failures = 0;
    clearTimeout(retry);
    void refresh();
  };
  const events = [
    "prismrover-pairing-changed",
    "prismrover-push-sync",
    "online",
    "focus",
  ];
  for (const name of events) window.addEventListener(name, invalidate);
  document.addEventListener("visibilitychange", invalidate);
  void refresh();
  return () => {
    stopped = true;
    clearTimeout(retry);
    document.removeEventListener("visibilitychange", invalidate);
    for (const name of events) window.removeEventListener(name, invalidate);
  };
}
