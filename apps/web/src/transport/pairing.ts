import { brandName } from "@/platform/workspaces";
import { platform } from "@/platform";
import type { AddNodeRequest } from "./types";
import { inferLinkKind, type LiveRoverTransport } from "./live";

const key = "paired_hosts_v1";
export async function saved(): Promise<AddNodeRequest[]> {
  return JSON.parse((await platform.secureStore.get(key)) || "[]");
}

export async function forgetDevice(id: string) {
  await platform.secureStore.set(key, JSON.stringify((await saved()).filter((r) => r.expectedHost !== id)));
}

export async function restoreDevices(pool: LiveRoverTransport) {
  for (const route of await saved()) pool.restore(route);
}

export function parseInvite(text: string) {
  const code = JSON.parse(text) as {
    host: string;
    urls: string[];
    fingerprint: string;
    invite: string;
    expires: number;
    coordinator?: { coordUrl: string; deviceId: string; stunEndpoints?: string[] };
  };
  if (
    !code.host ||
    !Number.isFinite(code.expires) ||
    code.expires <= Date.now() ||
    !/^sha-256 ([0-9a-f]{2}:){31}[0-9a-f]{2}$/i.test(code.fingerprint) ||
    !/^[a-z2-7]{26}$/i.test(code.invite) ||
    !Array.isArray(code.urls) ||
    !code.urls.length ||
    code.urls.some((address) => {
      const u = new URL(address);
      return u.protocol !== "wss:" || u.username || u.password || u.pathname !== "/ws" || u.search || u.hash;
    })
  )
    throw new Error("配对码无效或已过期 / Invalid or expired invitation");
  return code;
}

export async function redeem(text: string, name: string, coordToken = "") {
  const code = parseInvite(text);
  const identity = await platform.native.getDeviceIdentity();
  let rtc: AddNodeRequest["rtc"];
  if (identity && code.coordinator && coordToken) {
    const { coordUrl, deviceId, stunEndpoints } = code.coordinator;
    if (new URL(coordUrl).protocol !== "https:") throw new Error("HTTPS coordinator required");
    const res = await platform.native.coordRequest<{ device: { deviceId: string } }>({
      coordUrl,
      method: "POST",
      path: "/api/v1/devices/register",
      body: {
        alias: name || brandName,
        role: "client",
        pairingToken: coordToken,
        ...identity,
      },
    });
    rtc = { coordUrl, hostId: deviceId, clientId: res.device.deviceId, stun: stunEndpoints ?? [] };
  }
  let lastError: unknown;
  for (const url of code.urls) {
    const handle = crypto.randomUUID();
    try {
      const endpoint = new URL("/pair", url).href;
      await platform.native.connectNode({
        nodeId: handle,
        wsUrl: endpoint,
        pinnedFingerprint: code.fingerprint,
        authToken: code.invite,
        linkKind: inferLinkKind(url),
      });
      const response = await platform.native.rpcCall<{ id: string; token: string }>(handle, "device.pair", {
        name: name.slice(0, 60),
        fingerprint: identity?.dtlsFingerprint,
      });
      const route: AddNodeRequest = {
        rtc,
        name: "",
        expectedHost: code.host,
        url,
        kind: "tailscale",
        token: response.token,
        pinnedFingerprint: code.fingerprint,
        endpoints: [url, ...code.urls.filter((u) => u !== url)],
      };
      return { route, id: response.id, expires: code.expires };
    } catch (e) {
      lastError = e;
    } finally {
      await platform.native.disconnectNode(handle);
    }
  }
  throw new Error("无法直连主机 / No direct route. " + String(lastError));
}

export async function remember(route: AddNodeRequest) {
  const others = (await saved()).filter((r) => r.expectedHost !== route.expectedHost);
  await platform.secureStore.set(key, JSON.stringify([...others, route]));
  window.dispatchEvent(new Event("prismrover-pairing-changed"));
}
