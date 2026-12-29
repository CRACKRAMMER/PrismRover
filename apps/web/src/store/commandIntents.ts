/**
 * Stable Command Intent Tracker (T01 / P1-47).
 *
 * Ensures a user send or create-thread action keeps the exact same stable
 * `requestId` / `commandId` across reconnects and transient transport retries
 * while minting a fresh ID once the host accepts the command (or when the
 * user edits the payload or explicitly sends a second identical message).
 */

export interface PendingCommandIntent {
  id: string;
  fingerprint: string;
  createdAt: number;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map(stableStringify).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return (
    "{" +
    keys
      .filter((k) => obj[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
      .join(",") +
    "}"
  );
}

export function fingerprintCommandPayload(payload: unknown): string {
  return stableStringify(payload);
}

export function isRetryableCommandError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err ?? "")).toLowerCase();
  if (!msg) return true;
  if (
    msg.includes("command_conflict") ||
    msg.includes("command conflict") ||
    msg.includes("invalid params") ||
    msg.includes("invalid request") ||
    msg.includes("permission denied") ||
    msg.includes("unauthorized") ||
    msg.includes("target no longer available") ||
    msg.includes("target_unavailable") ||
    msg.includes("budget exceeded") ||
    msg.includes("history import")
  ) {
    return false;
  }
  return true;
}

function defaultMintId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export class CommandIntentTracker {
  private pending = new Map<string, PendingCommandIntent>();
  private mint: (prefix: string) => string;

  constructor(mintId?: (prefix: string) => string) {
    this.mint = mintId ?? defaultMintId;
  }

  /**
   * Returns the pending `requestId`/`commandId` for `(scopeKey, payload)` if
   * the previous attempt with the identical payload did not receive an ack,
   * otherwise mints and records a fresh ID.
   */
  begin(scopeKey: string, prefix: string, payload: unknown): string {
    const fingerprint = fingerprintCommandPayload(payload);
    const existing = this.pending.get(scopeKey);
    if (existing && existing.fingerprint === fingerprint) {
      return existing.id;
    }
    const id = this.mint(prefix);
    this.pending.set(scopeKey, { id, fingerprint, createdAt: Date.now() });
    return id;
  }

  /** Clears the pending intent after host acceptance so a later identical message gets a new ID. */
  acknowledge(scopeKey: string, id: string): void {
    const existing = this.pending.get(scopeKey);
    if (existing && existing.id === id) {
      this.pending.delete(scopeKey);
    }
  }

  /**
   * Records a failed attempt. Keeps the intent when the failure may have left
   * the host outcome unknown (disconnect/timeout), and clears it on deterministic
   * validation/conflict errors so the next attempt starts clean.
   */
  fail(scopeKey: string, id: string, err: unknown): void {
    if (!isRetryableCommandError(err)) {
      this.acknowledge(scopeKey, id);
    }
  }

  /** Transfers a pre-minted prompt intent (e.g. from createThread -> first prompt retry). */
  adopt(scopeKey: string, id: string, payload: unknown): void {
    this.pending.set(scopeKey, {
      id,
      fingerprint: fingerprintCommandPayload(payload),
      createdAt: Date.now(),
    });
  }

  peek(scopeKey: string): PendingCommandIntent | undefined {
    return this.pending.get(scopeKey);
  }

  clearScope(scopeKey: string): void {
    this.pending.delete(scopeKey);
  }

  clearAll(): void {
    this.pending.clear();
  }
}
