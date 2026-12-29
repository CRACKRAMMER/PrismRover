import type { PortForward } from "@prism-rover/protocol";

export function parsePort(raw: string): number | undefined {
  const text = raw.trim();
  if (!/^[1-9][0-9]{0,4}$/.test(text)) return;
  const num = Number(text);
  return num <= 65535 ? num : undefined;
}

function loopback(host: string): string | undefined {
  if (host === "localhost") return "127.0.0.1";
  if (host === "::1" || host === "[::1]") return "[::1]";
  const octets = host.split(".");
  if (
    octets.length === 4 &&
    octets[0] === "127" &&
    octets.every((v) => /^(?:0|[1-9][0-9]{0,2})$/.test(v) && Number(v) <= 255)
  )
    return host;
}

export function isLoopbackUrl(raw: string) {
  try {
    const url = new URL(raw);
    return (
      ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      (!!loopback(url.hostname) || url.hostname.endsWith(".localhost"))
    );
  } catch {
    return false;
  }
}

// The daemon route is meaningful only on its own origin. Never resolve it
// relative to the Tauri shell, or render credentials from a legacy proxyUrl.
export function portAddress(port: PortForward): string | undefined {
  if (
    port.status !== "active" ||
    !Number.isInteger(port.localPort) ||
    !parsePort(String(port.localPort)) ||
    !parsePort(String(port.remotePort))
  )
    return;
  const direct =
    port.targetId === "local" && port.localPort === port.remotePort;
  const host = direct ? loopback(port.remoteHost) : "127.0.0.1";
  return host ? "http://" + host + ":" + port.localPort + "/" : undefined;
}

export function inWorkspace(
  port: PortForward,
  worktree: string | null,
  owner: boolean,
) {
  return (
    port.status === "active" &&
    (!port.worktreeId || port.worktreeId === worktree) &&
    (owner ||
      (port.targetId === "local" &&
        port.shareWithDevices === true &&
        port.localPort === port.remotePort)) &&
    portAddress(port) !== undefined
  );
}
