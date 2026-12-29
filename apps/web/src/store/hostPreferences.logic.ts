// Same address boundary as the desktop invite. Empty means direct-only.
export function coordinatorAddress(input: string): string | null {
  const raw = input.trim();
  if (!raw) return "";
  if (
    raw.length > 2048 ||
    /[\\@\s?#]/.test(raw) ||
    /[\u0000-\u001f\u007f]/.test(raw) ||
    !/^https?:\/\/[^/]/i.test(raw)
  )
    return null;
  try {
    const u = new URL(raw);
    if (!u.hostname || u.username || u.password || u.port === "0") return null;
    const local =
      u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
    if (u.protocol !== "https:" && !local) return null;
    return u.href.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function canProbeStun(input: string) {
  const match = /^(?:[a-z\d.-]+|\[[a-f\d:]+\]):(\d{1,5})$/i.exec(input.trim());
  return !!match && Number(match[1]) > 0 && Number(match[1]) <= 65535;
}
