export type DelegationMode = "consult" | "delegate";

export type DelegationStatusTone = "working" | "blocked" | "done" | "error" | "unknown";

export function isNativeChild(key: string) {
  return /^native_(codex|claude_code)_[0-9a-f]{24}$/.test(key);
}

export interface DelegationCardModel {
  source?: "codex_native" | "claude_code_native";
  threadId: string;
  childTurn?: number;
  parentProvider?: string;
  provider: string;
  model?: string;
  role?: string;
  mode: DelegationMode;
  policy: string;
  depth: number;
  status: string;
  branch?: string;
  assistantText?: string;
  error?: string;
  additions?: number;
  deletions?: number;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
}

export interface DelegationEventLike {
  id: string;
  turn: number;
  kind: string;
  payload?: unknown;
}

export interface DelegationRenderMap {
  primaryByEventId: Map<string, DelegationCardModel>;
  suppressedEventIds: Set<string>;
  batches: Map<string, DelegationCardModel[]>;
}

const KNOWN_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  claude_code: "Claude Code",
  "claude-code": "Claude Code",
  claude: "Claude Code",
  codex: "Codex",
  gemini_cli: "Gemini CLI",
  "gemini-cli": "Gemini CLI",
  gemini: "Gemini CLI",
  opencode: "OpenCode",
  open_code: "OpenCode",
  "open-code": "OpenCode",
  api: "API",
  cursor: "Cursor",
  pi: "Pi",
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOptionalString(
  obj: Record<string, unknown>,
  key: string,
  fallbackKey?: string,
): string | undefined {
  const raw = obj[key] ?? (fallbackKey ? obj[fallbackKey] : undefined);
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readOptionalNonNegInt(
  obj: Record<string, unknown>,
  key: string,
  fallbackKey?: string,
): number | undefined {
  const raw = obj[key] ?? (fallbackKey ? obj[fallbackKey] : undefined);
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  return Math.max(0, Math.floor(raw));
}

function readNonNegNumber(
  obj: Record<string, unknown>,
  key: string,
  fallbackKey?: string,
): number {
  const raw = obj[key] ?? (fallbackKey ? obj[fallbackKey] : undefined);
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 0;
  return Math.max(0, raw);
}

/**
 * Safely parses a `delegation` thread event payload (accepting either
 * `{ delegation: DelegationInvocationResult }` or a flat delegation object).
 * Returns `null` when required identity fields (`threadId`, `provider`) are
 * missing or malformed.
 */
export function parseDelegationPayload(
  payload: Record<string, unknown> | undefined,
): DelegationCardModel | null {
  if (!isPlainRecord(payload)) return null;

  let source: Record<string, unknown>;
  if ("delegation" in payload && payload.delegation !== undefined) {
    if (!isPlainRecord(payload.delegation)) return null;
    source = payload.delegation;
  } else {
    source = payload;
  }

  const threadId = readOptionalString(source, "threadId", "thread_id");
  const provider = readOptionalString(source, "provider");
  if (!threadId || !provider) return null;

  const native = provider === "codex" ? "codex_native" : provider === "claude_code" ? "claude_code_native" : undefined;
  const providerOwned = isNativeChild(threadId);
  if (providerOwned && (!native || native !== source.source || !threadId.startsWith("native_" + provider + "_"))) return null;
  if (!providerOwned && source.source !== undefined) return null;
  const rawMode = readOptionalString(source, "mode")?.toLowerCase();
  const mode: DelegationMode = rawMode === "delegate" ? "delegate" : "consult";

  const status = readOptionalString(source, "status") ?? "unknown";
  const policy = readOptionalString(source, "policy") ?? "";
  const depth = readOptionalNonNegInt(source, "depth") ?? 0;

  return {
    threadId,
    ...(providerOwned ? { source: native } : {}),
    childTurn: readOptionalNonNegInt(source, "childTurn", "child_turn"),
    parentProvider: readOptionalString(source, "parentProvider", "parent_provider"),
    provider,
    model: readOptionalString(source, "model"),
    role: readOptionalString(source, "role"),
    mode,
    policy,
    depth,
    status,
    branch: readOptionalString(source, "branch"),
    assistantText: readOptionalString(source, "assistantText", "assistant_text"),
    error: readOptionalString(source, "error"),
    additions: readOptionalNonNegInt(source, "additions"),
    deletions: readOptionalNonNegInt(source, "deletions"),
    inputTokens: readOptionalNonNegInt(source, "inputTokens", "input_tokens") ?? 0,
    outputTokens: readOptionalNonNegInt(source, "outputTokens", "output_tokens") ?? 0,
    durationMs: Math.round(readNonNegNumber(source, "durationMs", "duration_ms")),
  };
}

/**
 * Formats an agent provider identifier into a human-friendly badge label.
 */
export function formatProviderBadge(provider: string): string {
  const trimmed = (provider ?? "").trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  if (Object.hasOwn(KNOWN_PROVIDER_LABELS, lower)) {
    return KNOWN_PROVIDER_LABELS[lower];
  }
  return trimmed
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function formatCompactCount(count: number): string {
  const safe = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  if (safe < 1000) return String(safe);
  if (safe < 999_950) {
    if (safe >= 100_000) {
      return `${Math.round(safe / 1000)}k`;
    }
    const tenths = Math.round(safe / 100);
    return `${(tenths / 10).toFixed(1).replace(/\.0$/, "")}k`;
  }
  if (safe >= 100_000_000) {
    return `${Math.round(safe / 1_000_000)}M`;
  }
  const tenths = Math.round(safe / 100_000);
  return `${(tenths / 10).toFixed(1).replace(/\.0$/, "")}M`;
}

/**
 * Formats input/output token totals into a compact `tabular-nums` display string.
 * Returns an empty string when both counts are zero/invalid.
 */
export function formatDelegationTokens(
  inputTokens: number,
  outputTokens: number,
): string {
  const safeIn = Number.isFinite(inputTokens) ? Math.max(0, Math.floor(inputTokens)) : 0;
  const safeOut = Number.isFinite(outputTokens) ? Math.max(0, Math.floor(outputTokens)) : 0;
  if (safeIn === 0 && safeOut === 0) return "";
  return `${formatCompactCount(safeIn)} in / ${formatCompactCount(safeOut)} out`;
}

/**
 * Collapses a delegation reply into a bounded inline preview while respecting
 * Unicode code points (safe for CJK & emoji) and preferring word boundaries.
 */
export function collapseDelegationPreview(
  text: string,
  maxChars = 240,
): { preview: string; truncated: boolean } {
  const normalized = (text ?? "").trim();
  if (!normalized) return { preview: "", truncated: false };

  const limit =
    typeof maxChars === "number" && Number.isFinite(maxChars)
      ? Math.max(1, Math.floor(maxChars))
      : 240;

  const chars = Array.from(normalized);
  if (chars.length <= limit) {
    return { preview: normalized, truncated: false };
  }

  const rawSlice = chars.slice(0, limit).join("");
  const lastBreak = Math.max(rawSlice.lastIndexOf(" "), rawSlice.lastIndexOf("\n"));
  const cut =
    lastBreak >= Math.floor(rawSlice.length * 0.65)
      ? rawSlice.slice(0, lastBreak)
      : rawSlice;

  return {
    preview: `${cut.trimEnd()}…`,
    truncated: true,
  };
}

/**
 * Formats delegation elapsed duration into a concise label (`350ms`, `12s`, `1m 5s`).
 */
export function formatDelegationDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return "";
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const secs = Math.round(durationMs / 1000);
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return mins > 0 ? `${mins}m ${rem}s` : `${rem}s`;
}

export function isDelegationActive(status: string): boolean {
  const normalized = (status ?? "").trim().toLowerCase();
  return ["working", "running", "in_progress", "blocked", "waiting", "pending"].includes(normalized);
}

export function resolveDelegationStatusTone(status: string): DelegationStatusTone {
  const normalized = (status ?? "").trim().toLowerCase();
  if (normalized === "working" || normalized === "running" || normalized === "in_progress") {
    return "working";
  }
  if (normalized === "blocked" || normalized === "pending" || normalized === "waiting") {
    return "blocked";
  }
  if (
    normalized === "error" ||
    normalized === "failed" ||
    normalized === "quota_exhausted" ||
    normalized === "cancelled" ||
    normalized === "canceled"
  ) {
    return "error";
  }
  return ["idle", "done", "completed", "succeeded"].includes(normalized) ? "done" : "unknown";
}

export function delegationSummary(models: readonly { status: string }[]) {
  const counts = {
    total: models.length, done: 0, waiting: 0, running: 0, failed: 0, queued: 0,
    timedOut: 0, unavailable: 0, disconnected: 0, unknown: 0,
  };
  for (const { status } of models) {
    switch (status) {
      case "timed_out": counts.timedOut++; break;
      case "unavailable": counts.unavailable++; break;
      case "queued": counts.queued++; break;
      case "detached":
      case "disconnected": counts.disconnected++; break;
      default:
        switch (resolveDelegationStatusTone(status)) {
          case "blocked": counts.waiting++; break;
          case "working": counts.running++; break;
          case "error": counts.failed++; break;
          case "done": counts.done++; break;
          default: counts.unknown++;
        }
    }
  }
  return counts;
}

// The backing thread becomes idle even on cancellation. Require evidence for
// this exact turn, and use a matching parent event to retain the stop reason.
export function childActivity(
  thread: {status: string; turnCount: number},
  events: readonly {kind: string; turn: number}[] | undefined,
  card: DelegationCardModel | undefined,
  pending: boolean,
) {
  if (pending) return "blocked";
  if (thread.status !== "idle") return thread.status;
  if (card?.childTurn === thread.turnCount && !isDelegationActive(card.status)) return card.status;
  const current = events?.filter(e => e.turn === thread.turnCount);
  if (current?.some(e => e.kind === "error")) return "failed";
  return current?.some(e => e.kind === "assistant_message") ? "idle" : "unknown";
}

function mergeDelegationSnapshots(
  prev: DelegationCardModel,
  next: DelegationCardModel,
): DelegationCardModel {
  if (prev.childTurn !== undefined && next.childTurn !== undefined) {
    if (prev.childTurn > next.childTurn) return prev;
    if (prev.childTurn < next.childTurn) return next;
  }
  return {
    ...next,
    parentProvider: next.parentProvider ?? prev.parentProvider,
    model: next.model ?? prev.model,
    role: next.role ?? prev.role,
    branch: next.branch ?? prev.branch,
    assistantText: next.assistantText ?? prev.assistantText,
    error: next.error ?? prev.error,
    additions: next.additions ?? prev.additions,
    deletions: next.deletions ?? prev.deletions,
    inputTokens: Math.max(prev.inputTokens, next.inputTokens),
    outputTokens: Math.max(prev.outputTokens, next.outputTokens),
    durationMs: Math.max(prev.durationMs, next.durationMs),
  };
}

/**
 * Coalesces repeated `delegation` status updates for the same `(turn, childThreadId)`
 * into a single stable DOM slot (keyed at the first event ID) so live progress updates
 * mutate the existing card in place instead of stacking duplicate cards.
 */
export function buildDelegationRenderMap(
  events: readonly DelegationEventLike[],
): DelegationRenderMap {
  const primaryByEventId = new Map<string, DelegationCardModel>();
  const suppressedEventIds = new Set<string>();
  const primaryIdByTurnThread = new Map<string, string>();
  const byTurn = new Map<number, string[]>();

  for (const ev of events) {
    if (ev.kind !== "delegation") continue;
    const parsed = parseDelegationPayload(
      isPlainRecord(ev.payload) ? ev.payload : undefined,
    );
    if (!parsed) {
      suppressedEventIds.add(ev.id);
      continue;
    }
    const turnKey = Number.isFinite(ev.turn) ? ev.turn : 0;
    const slotKey = `${turnKey}:${parsed.threadId}`;
    const existingPrimaryId = primaryIdByTurnThread.get(slotKey);
    if (!existingPrimaryId) {
      primaryIdByTurnThread.set(slotKey, ev.id);
      const ids = byTurn.get(turnKey) ?? [];
      ids.push(ev.id);
      byTurn.set(turnKey, ids);
      primaryByEventId.set(ev.id, parsed);
    } else {
      suppressedEventIds.add(ev.id);
      const prev = primaryByEventId.get(existingPrimaryId);
      primaryByEventId.set(
        existingPrimaryId,
        prev ? mergeDelegationSnapshots(prev, parsed) : parsed,
      );
    }
  }

  const batches = new Map<string, DelegationCardModel[]>();
  for (const ids of byTurn.values()) batches.set(ids[0], ids.map(id => primaryByEventId.get(id)!));
  return { primaryByEventId, suppressedEventIds, batches };
}

export function delegationActivity(
  model: DelegationCardModel,
  live: { status: string; turnCount: number } | undefined,
  waiting: boolean,
  queued: boolean,
) {
  if (model.source || !live || live.turnCount !== model.childTurn) return model.status;
  if (waiting) return "blocked";
  if (isDelegationActive(live.status)) return live.status;
  if (queued) return "queued";
  if (!isDelegationActive(model.status)) return model.status;
  return live.status === "idle" ? "unknown" : live.status;
}
