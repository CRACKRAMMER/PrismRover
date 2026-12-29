/** Mirror rover-crypto's SHA-256 representation. A malformed pin is never "unknown". */
export function fingerprint(value: string): string {
  const hex = value.trim().replace(/^(?:sha-256 |sha256:)\s*/i, "");
  if (!/^(?:[a-f0-9]{64}|(?:[a-f0-9]{2}:){31}[a-f0-9]{2})$/i.test(hex)) {
    throw new Error("无效的主机证书指纹 / Invalid host fingerprint");
  }
  return (
    "sha-256 " + hex.replaceAll(":", "").toUpperCase().match(/../g)!.join(":")
  );
}

export function hostKey(endpoint: string) {
  if (endpoint === "rtc" || endpoint === "ssh") return endpoint;
  const u = new URL(endpoint);
  if (
    !["https:", "wss:"].includes(u.protocol) ||
    u.username ||
    u.password ||
    u.port === "0" ||
    u.search ||
    u.hash ||
    /[\\\s?#]/.test(endpoint)
  ) {
    throw new Error("仅可使用加密的主机地址 / Invalid secure host URL");
  }
  u.protocol = "wss:";
  u.pathname =
    u.pathname.replace(/\/+$/, "").replace(/\/(?:ws|pair)$/, "") + "/ws";
  return u.href;
}

export function knownPins(
  pins: Record<string, string>,
  endpoints: string[],
  id?: string,
) {
  const keys = new Set(
    endpoints.filter((url) => url !== "rtc" && url !== "ssh").map(hostKey),
  );
  if (id) keys.add("node:" + id);
  const selected = new Set<string>();
  for (const [key, value] of Object.entries(pins)) {
    const normalized = /^(https|wss):/i.test(key) ? hostKey(key) : key;
    if (keys.has(normalized)) selected.add(fingerprint(value));
  }
  return [...selected];
}

export function trustedHost(
  pins: Record<string, string>,
  endpoint: string,
  id?: string,
  requested?: string,
  replace?: string,
): string {
  const stored = knownPins(pins, [endpoint], id);
  const target = requested === undefined ? stored[0] : fingerprint(requested);
  const previous = replace && id ? fingerprint(replace) : undefined;
  if (!target)
    throw new Error(
      "请先确认主机证书指纹 / Confirm the host fingerprint before connecting",
    );
  if (
    stored.some((fp) => fp !== target && fp !== previous) ||
    (previous && !stored.length)
  ) {
    throw new Error(
      "主机证书指纹发生变化，请核对并重新配对 / Host fingerprint changed. Verify and pair again.",
    );
  }
  return target;
}
