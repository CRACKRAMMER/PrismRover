import type { AndroidPushBridge } from "./index";

export interface AndroidPushPort {
  postMessage(message: string): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

export type PendingWake = { id: string; deviceId: string; clicked: boolean };
type Snapshot = {
  endpoint: string;
  distributor: string;
  registered: boolean;
  keepAlive: boolean;
  granted: boolean;
  pending: PendingWake[];
};
export const validDistributor = (value: string) =>
  value.length <= 255 &&
  /^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(value);

function isWake(value: unknown): value is PendingWake {
  const wake = value as Partial<PendingWake> | undefined;
  return (
    !!wake &&
    typeof wake.clicked === "boolean" &&
    typeof wake.id === "string" &&
    /^[0-9a-f-]{36}$/.test(wake.id) &&
    typeof wake.deviceId === "string" &&
    /^[A-Za-z0-9._:-]{1,128}$/.test(wake.deviceId)
  );
}

// Source and frame enforcement lives in the native listener. An incomplete
// reply never stands for "unregister" and never replaces a valid snapshot.
function decode(data: unknown): Snapshot | null {
  if (typeof data !== "string" || data.length > 65536) return null;
  try {
    const s = JSON.parse(data);
    if (
      !s ||
      typeof s.endpoint !== "string" ||
      s.endpoint.length > 4096 ||
      typeof s.distributor !== "string" ||
      s.distributor.length > 255 ||
      typeof s.registered !== "boolean" ||
      typeof s.keepAlive !== "boolean" ||
      typeof s.granted !== "boolean" ||
      !Array.isArray(s.pending) ||
      s.pending.length > 128 ||
      !s.pending.every(isWake)
    )
      return null;
    if (s.endpoint) {
      const url = new URL(s.endpoint);
      if (
        !s.registered ||
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.hash
      )
        return null;
    }
    return s;
  } catch {
    return null;
  }
}

export function connectPush(
  port: AndroidPushPort,
  changed: (sync: boolean) => void,
): AndroidPushBridge {
  let current: Snapshot | null = null;
  const send = (op: string, fields?: object) =>
    port.postMessage(JSON.stringify({ op, ...fields }));
  port.onmessage = ({ data }) => {
    const next = decode(data);
    if (!next) return;
    const previous = current;
    current = next;
    const sync =
      previous?.endpoint !== next.endpoint ||
      next.pending.some(
        (w) =>
          !previous?.pending.some(
            (p) => w.id === p.id && w.deviceId === p.deviceId,
          ),
      );
    changed(sync);
  };
  return {
    refreshState: () => send("state"),
    isReady: () => current !== null,
    isRegistered: () => current?.registered ?? false,
    getEndpoint: () => current?.endpoint ?? "",
    getDistributor: () => current?.distributor ?? "",
    hasNotificationPermission: () => current?.granted ?? false,
    requestNotificationPermission: () => send("permission"),
    isKeepAliveEnabled: () => current?.keepAlive ?? false,
    setKeepAlive: (enabled) => send("keepAlive", { enabled }),
    registerUnifiedPush: (distributor) => {
      if (!current || !validDistributor(distributor.trim())) return false;
      send("register", { distributor: distributor.trim() });
      return true;
    },
    unregisterUnifiedPush: () => send("unregister"),
    pendingWakeups: () => current?.pending.slice() ?? [],
    acknowledgeWakeup: (deviceId, id) => {
      if (current?.pending.some((p) => p.id === id && p.deviceId === deviceId))
        send("ack", { deviceId, id });
    },
  };
}
