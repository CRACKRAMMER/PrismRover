// Only these failures occur before the engine can have loaded the URL.
// Timeouts, disconnections, policy failures and errors mentioning Chromium
// can be ambiguous. Never retry them automatically in a different renderer.
export function knownOfflineEngine(reason: string) {
  return (
    reason === "Rust engine offline" ||
    reason === "Install Chromium/Chrome or set PRISM_ROVER_BROWSER"
  );
}

export function allowLocalPreview(raw: string, owner: boolean, reason: string) {
  if (!owner || !knownOfflineEngine(reason)) return false;
  try {
    const url = new URL(raw);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost")
    );
  } catch {
    return false;
  }
}
