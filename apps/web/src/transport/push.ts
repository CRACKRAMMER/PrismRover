import { platform } from "@/platform";
import { initialTransport, useWorkbenchStore } from "@/store/useWorkbenchStore";
import { saved } from "./pairing";

interface Wake {
  id: string;
  deviceId: string;
  clicked?: boolean;
}
export function listenForPush(bridge: NonNullable<Window["AndroidPush"]>) {
  let stopped = false,
    running = false,
    again = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const synced = new Map<string, string>();
  const refresh = async () => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      const routes = (await saved()).filter(
        (r) => r.expectedHost && r.pinnedFingerprint,
      );
      if (stopped) return;
      const endpoint = bridge.getEndpoint();
      const pending: Wake[] = JSON.parse(bridge.pendingWakeups());
      for (const wake of pending) {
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
          if (!retry)
            retry = setTimeout(() => {
              retry = undefined;
              if (!stopped) void refresh();
            }, 1500);
          continue;
        }
        try {
          await Promise.all([
            initialTransport.call(
              "permission.list",
              { status: "pending" },
              { nodeId },
            ),
            initialTransport.call("question.list", undefined, { nodeId }),
          ]);
          if (stopped || !initialTransport.canSync(nodeId)) continue;
          const state = useWorkbenchStore.getState();
          if (wake.clicked) {
            if (!state.nodes.some((node) => node.id === nodeId)) continue;
            state.selectNode(nodeId);
            state.setMobileTab("chat");
          }
          if (useWorkbenchStore.getState().activeNodeId === nodeId)
            await state.refreshAll();
          bridge.acknowledgeWakeup(wake.deviceId, wake.id);
        } catch {
          /* Keep until authenticated direct reads succeed. */
        }
      }
      let status = endpoint ? "local" : "off";
      for (const route of routes) {
        if (!route.rtc) continue;
        const { coordUrl, clientId } = route.rtc;
        const key = JSON.stringify([coordUrl, clientId]);
        if (stopped) return;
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
            synced.set(key, endpoint);
          } catch {
            status = "failed";
            continue;
          }
        }
        if (endpoint && status !== "failed") status = "synced";
      }
      document.documentElement.dataset.pushSync = status;
      window.dispatchEvent(new Event("prismrover-push-status"));
    } catch {
      /* Device storage may still be locked during startup. */
    } finally {
      running = false;
      if (again && !stopped) {
        again = false;
        void refresh();
      }
    }
  };
  const events = [
    "prismrover-pairing-changed",
    "prismrover-blind-wakeup",
    "prismrover-push-endpoint",
    "online",
    "focus",
  ];
  for (const name of events) window.addEventListener(name, refresh);
  const timer = window.setInterval(refresh, 15000);
  void refresh();
  return () => {
    stopped = true;
    clearTimeout(retry);
    window.clearInterval(timer);
    for (const name of events) window.removeEventListener(name, refresh);
  };
}
