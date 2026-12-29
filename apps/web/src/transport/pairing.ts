import { brandName } from "@/platform/workspaces";
import { platform } from "@/platform";
import type { AddNodeRequest } from "./types";
import { inferLinkKind, type LiveRoverTransport } from "./live";
import {
  fingerprint,
  hostKey,
  knownPins,
  trustedHost,
} from "./hostTrust.logic";

const key = "paired_hosts_v1";
const validId = (id: unknown): id is string =>
  typeof id === "string" &&
  /^[A-Za-z0-9._-]{1,160}$/.test(id) &&
  ![".", ".."].includes(id);
const invalid = "配对码无效或已过期 / Invalid or expired invitation";

export class PairingError extends Error {}
interface Invitation {
  host: string;
  urls: string[];
  fingerprint: string;
  invite: string;
  expires: number;
  coordinator?: {
    coordUrl: string;
    deviceId: string;
    stunEndpoints?: string[];
  };
}
function checkAddress(address: unknown) {
  if (
    typeof address !== "string" ||
    address.length > 2048 ||
    !/^wss:\/\/[^/?#@]+\/ws$/i.test(address)
  )
    throw new PairingError(invalid);
  return hostKey(address);
}

function readInvite(text: string): Invitation {
  if (!text || text.length > 32_768) throw new PairingError(invalid);
  const code: Invitation = JSON.parse(text);
  if (
    !validId(code.host) ||
    !Number.isSafeInteger(code.expires) ||
    code.expires <= Date.now() ||
    typeof code.fingerprint !== "string" ||
    !/^sha-256 ([0-9a-f]{2}:){31}[0-9a-f]{2}$/i.test(code.fingerprint) ||
    typeof code.invite !== "string" ||
    !/^[a-z2-7]{26}$/i.test(code.invite) ||
    !Array.isArray(code.urls) ||
    !code.urls.length ||
    code.urls.length > 32
  )
    throw new PairingError(invalid);
  if (code.coordinator !== undefined) {
    const { coordUrl, deviceId, stunEndpoints = [] } = code.coordinator;
    if (
      !validId(deviceId) ||
      typeof coordUrl !== "string" ||
      coordUrl.length > 2048 ||
      /[\\@\s?#]/.test(coordUrl)
    )
      throw new PairingError(invalid);
    const u = new URL(coordUrl);
    const local =
      u.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
    if (
      (u.protocol !== "https:" && !local) ||
      u.port === "0" ||
      !Array.isArray(stunEndpoints) ||
      stunEndpoints.length > 1 ||
      stunEndpoints.some((s) => s !== "stun:" + u.hostname + ":3478")
    )
      throw new PairingError(invalid);
  }
  return {
    ...code,
    fingerprint: fingerprint(code.fingerprint),
    urls: [...new Set(code.urls.map(checkAddress))],
  };
}
export function parseInvite(text: string) {
  // JSON and URL engines can include part of the input in their error messages.
  try {
    return readInvite(text);
  } catch {
    throw new PairingError(invalid);
  }
}

/** Show changes before consuming the invite or registering the companion. */
export async function replacedPin(code: Invitation) {
  const stored = knownPins(
    await platform.native.listPinnedHosts(),
    code.urls,
    code.host,
  ).filter((fp) => fp !== code.fingerprint);
  if (stored.length > 1)
    throw new PairingError(
      "已保存的指纹不一致，请先在主机核对地址 / Conflicting host fingerprints. Verify the network address.",
    );
  return stored.at(0);
}

export async function saved(): Promise<AddNodeRequest[]> {
  const data = await platform.secureStore.get(key);
  try {
    const routes: AddNodeRequest[] = JSON.parse(data || "[]");
    if (!Array.isArray(routes)) throw new Error();
    return routes.map(
      ({
        expectedHost,
        url,
        endpoints,
        pinnedFingerprint,
        token,
        rtc,
        name,
      }) => {
        if (
          !validId(expectedHost) ||
          !pinnedFingerprint ||
          !token ||
          typeof token !== "string" ||
          !url
        )
          throw new Error();
        return {
          kind: "tailscale",
          expectedHost,
          url: checkAddress(url),
          endpoints: endpoints?.map(checkAddress),
          pinnedFingerprint: fingerprint(pinnedFingerprint),
          token,
          rtc,
          name: typeof name === "string" ? name : "",
        };
      },
    );
  } catch {
    throw new PairingError(
      "已保存的配对记录无法读取 / Unable to read paired hosts",
    );
  }
}
let writes: Promise<void> = Promise.resolve();
function update(id: string, next?: AddNodeRequest) {
  const op = writes.then(async () => {
    const others = (await saved()).filter((r) => r.expectedHost !== id);
    if (next) others.push(next);
    await platform.secureStore.set(key, JSON.stringify(others));
    window.dispatchEvent(new Event("prismrover-pairing-changed"));
  });
  writes = op.catch(() => {});
  return op;
}
export function forgetDevice(id: string) {
  return update(id);
}
export async function restoreDevices(pool: LiveRoverTransport) {
  for (const route of await saved()) pool.restore(route);
}
export function remember(route: AddNodeRequest) {
  if (!route.expectedHost) throw new PairingError(invalid);
  const safe = { ...route };
  delete safe.previousFingerprint;
  return update(route.expectedHost, safe);
}

export async function redeem(
  text: string,
  name: string,
  coordToken = "",
  previousFingerprint?: string,
  trustedCoordinator?: string,
) {
  const code = parseInvite(text);
  if ((await replacedPin(code)) !== previousFingerprint) {
    throw new PairingError(
      "主机指纹已变更，请重新核对 / Verify the new host fingerprint",
    );
  }
  const identity = await platform.native.getDeviceIdentity();
  if (!identity)
    throw new PairingError("无法读取本机身份 / Device identity unavailable");
  let rtc: AddNodeRequest["rtc"];
  if (coordToken) {
    if (
      !code.coordinator ||
      code.coordinator.coordUrl !== trustedCoordinator ||
      new URL(code.coordinator.coordUrl).protocol !== "https:"
    ) {
      throw new PairingError(
        "请先在设置中核对协调服务地址 / Verify the HTTPS coordinator URL in Settings",
      );
    }
    const { coordUrl, deviceId, stunEndpoints } = code.coordinator;
    const res = await platform.native.coordRequest<{
      device: { deviceId: string };
    }>({
      coordUrl,
      method: "POST",
      path: "/api/v1/devices/register",
      body: {
        alias: name.slice(0, 60) || brandName,
        role: "client",
        pairingToken: coordToken,
        ...identity,
      },
    });
    if (!validId(res.device?.deviceId))
      throw new PairingError("设备注册失败 / Registration failed");
    rtc = {
      coordUrl,
      hostId: deviceId,
      clientId: res.device.deviceId,
      stun: stunEndpoints ?? [],
    };
  }
  const pins = await platform.native.listPinnedHosts();
  for (const url of code.urls) {
    if (code.expires <= Date.now()) throw new PairingError(invalid);
    const handle = crypto.randomUUID();
    try {
      const previous = knownPins(pins, [url], code.host).includes(
        previousFingerprint ?? "",
      )
        ? previousFingerprint
        : undefined;
      trustedHost(pins, url, code.host, code.fingerprint, previous);
      await platform.native.connectNode({
        nodeId: handle,
        expectedHost: code.host,
        wsUrl: new URL("/pair", url).href,
        pinnedFingerprint: code.fingerprint,
        previousFingerprint: previous,
        authToken: code.invite,
        linkKind: inferLinkKind(url),
      });
      const response = await platform.native.rpcCall<{
        id: string;
        token: string;
      }>(handle, "device.pair", {
        name: name.slice(0, 60),
        fingerprint: identity.dtlsFingerprint,
      });
      if (
        !validId(response.id) ||
        typeof response.token !== "string" ||
        !/^[0-9a-f]{64}$/i.test(response.token)
      )
        throw new PairingError(invalid);
      const route: AddNodeRequest = {
        rtc,
        name: "",
        expectedHost: code.host,
        url,
        kind: "tailscale",
        token: response.token,
        pinnedFingerprint: code.fingerprint,
        previousFingerprint: previous,
        endpoints: [url, ...code.urls.filter((u) => u !== url)],
      };
      return { route, id: response.id, expires: code.expires };
    } catch (e) {
      if (e instanceof PairingError) throw e;
    } finally {
      await platform.native.disconnectNode(handle).catch(() => {});
    }
  }
  throw new PairingError(
    "无法直连主机，请核对网络和配对码 / Cannot reach host. Check your connection and invitation.",
  );
}
