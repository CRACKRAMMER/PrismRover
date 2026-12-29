import type {
  SwarmBoardPost,
  SwarmMember,
  SwarmMergeMemberResult,
  SwarmSession,
} from "@prism-rover/protocol";

/** Older hosts only supplied a heuristic verificationOk and a file count. */
export function canConfirmMerge(preview?: SwarmMergeMemberResult): boolean {
  return preview?.dryRun === true && !preview.merged && preview.preflight === "ready"
    && /^[a-f0-9]{64}$/.test(preview.previewRevision ?? "")
    && !preview.conflictFiles?.length;
}

export const SWARM_MEMBER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;

const RESERVED_MEMBER_NAMES = new Set(["all", "system", "user", "human"]);

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  codex: "Codex",
  claude_code: "Claude Code",
  "claude-code": "Claude Code",
  api: "API",
  opencode: "OpenCode",
  open_code: "OpenCode",
  "open-code": "OpenCode",
  gemini_cli: "Gemini CLI",
  "gemini-cli": "Gemini CLI",
  cursor: "Cursor",
  pi: "Pi",
};

export interface SwarmBudgetSummary {
  turnsPct: number;
  tokensPct: number;
  turnsLabel: string;
  tokensLabel: string;
  budgetExhausted: boolean;
}

export interface CreateSwarmCoordinatorDraft {
  name?: string;
  role?: string;
  provider: string;
  model?: string;
  profileId?: string;
  instanceId?: string;
  policy?: string;
}

export interface CreateSwarmMemberDraft {
  name: string;
  role: string;
  provider: string;
  model?: string;
  profileId?: string;
  instanceId?: string;
  workspaceMode?: "inherit" | "worktree";
  policy?: string;
  brief?: string;
}

export interface CreateSwarmDraft {
  title: string;
  goal: string;
  baseWorktreeId: string;
  maxTurns?: number;
  maxTokens?: number;
  coordinator?: CreateSwarmCoordinatorDraft;
  members: CreateSwarmMemberDraft[];
}

export interface CreateSwarmValidationResult {
  valid: boolean;
  errors: string[];
  fieldErrors: Record<string, string>;
}

export interface MergeQueuePartition {
  readyToMerge: SwarmMember[];
  merged: SwarmMember[];
  activeWorktrees: SwarmMember[];
}

export interface SwarmMemberStateCounts {
  working: number;
  waiting: number;
  blocked: number;
  done: number;
  killed: number;
}

export interface BoardTextSegment {
  type: "text" | "mention";
  value: string;
}

function clampNonNegInt(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

export function formatCompactTokens(tokens: number): string {
  const safe = clampNonNegInt(tokens);
  if (safe < 1_000) return String(safe);
  if (safe < 999_950) {
    if (safe >= 100_000) {
      return `${Math.round(safe / 1_000)}k`;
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

export function formatSwarmProviderLabel(provider: string): string {
  const trimmed = (provider ?? "").trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  if (Object.hasOwn(PROVIDER_LABELS, lower)) {
    return PROVIDER_LABELS[lower];
  }
  return trimmed
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function isValidSwarmMemberName(name: string): boolean {
  return SWARM_MEMBER_NAME_RE.test(name) && !RESERVED_MEMBER_NAMES.has(name);
}

/**
 * Computes global turn & token budget percentages, display labels, and exhaustion flag.
 */
export function computeSwarmBudget(
  session: Pick<SwarmSession, "usedTurns" | "maxTurns" | "usedTokens" | "maxTokens">,
): SwarmBudgetSummary {
  const usedTurns = clampNonNegInt(session.usedTurns);
  const maxTurns = clampNonNegInt(session.maxTurns);
  const usedTokens = clampNonNegInt(session.usedTokens);
  const maxTokens = clampNonNegInt(session.maxTokens);

  const turnsPct =
    maxTurns > 0 ? Math.min(100, Math.round((usedTurns / maxTurns) * 100)) : 0;
  const tokensPct =
    maxTokens > 0 ? Math.min(100, Math.round((usedTokens / maxTokens) * 100)) : 0;

  const turnsLabel =
    maxTurns > 0 ? `${usedTurns}/${maxTurns}` : `${usedTurns}/∞`;
  const tokensLabel =
    maxTokens > 0
      ? `${formatCompactTokens(usedTokens)}/${formatCompactTokens(maxTokens)}`
      : `${formatCompactTokens(usedTokens)}/∞`;

  const budgetExhausted =
    (maxTurns > 0 && usedTurns >= maxTurns) ||
    (maxTokens > 0 && usedTokens >= maxTokens);

  return {
    turnsPct,
    tokensPct,
    turnsLabel,
    tokensLabel,
    budgetExhausted,
  };
}

/**
 * Extracts `@member` and `@all` mentions from a message board post, normalized to
 * lowercase and deduplicated in order of first appearance.
 * Ignores email-like tokens (`alice@example.com`).
 */
export function extractBoardMentions(text: string): string[] {
  if (!text) return [];
  const regex = /(?:^|[^\w-])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,23})(?=$|[^\w-])/g;
  const seen = new Set<string>();
  const mentions: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const handle = match[1].toLowerCase();
    if (!seen.has(handle)) {
      seen.add(handle);
      mentions.push(handle);
    }
  }
  return mentions;
}

/**
 * Splits a board message into plain text and `@mention` token segments for safe rendering.
 */
export function segmentBoardTextWithMentions(text: string): BoardTextSegment[] {
  if (!text) return [];
  const regex = /(^|[^\w-])(@[a-zA-Z0-9][a-zA-Z0-9_-]{0,23})(?=$|[^\w-])/g;
  const segments: BoardTextSegment[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const prefix = match[1];
    const mentionToken = match[2];
    const mentionStart = match.index + prefix.length;
    if (mentionStart > cursor) {
      segments.push({ type: "text", value: text.slice(cursor, mentionStart) });
    }
    segments.push({ type: "mention", value: mentionToken });
    cursor = mentionStart + mentionToken.length;
  }
  if (cursor < text.length) {
    segments.push({ type: "text", value: text.slice(cursor) });
  }
  return segments;
}

/**
 * Inserts `@handle ` into a board composer string without creating broken spacing
 * or duplicating an identical trailing mention.
 */
export function insertMentionToken(currentText: string, handle: string): string {
  const cleanHandle = handle.trim().replace(/^@+/, "").toLowerCase();
  if (!cleanHandle) return currentText;
  const token = `@${cleanHandle}`;
  if (!currentText.trim()) return `${token} `;
  const trimmedEnd = currentText.trimEnd();
  const escaped = cleanHandle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`(?:^|\\s)@${escaped}$`, "i").test(trimmedEnd)) {
    return `${trimmedEnd} `;
  }
  const sep = /\s$/.test(currentText) ? "" : " ";
  return `${currentText}${sep}${token} `;
}

/**
 * Validates a Swarm creation form draft before calling `swarm.create`.
 */
export function validateCreateSwarmDraft(
  draft: CreateSwarmDraft,
  zh = false,
): CreateSwarmValidationResult {
  const errors: string[] = [];
  const fieldErrors: Record<string, string> = {};

  const pushError = (key: string, msg: string) => {
    if (!fieldErrors[key]) {
      fieldErrors[key] = msg;
    }
    errors.push(msg);
  };

  if (!draft.title?.trim()) {
    pushError(
      "title",
      zh ? "请填写协同任务标题" : "Swarm title is required.",
    );
  }
  if (!draft.goal?.trim()) {
    pushError(
      "goal",
      zh ? "请填写协同总目标" : "Swarm goal is required.",
    );
  }
  if (!draft.baseWorktreeId?.trim()) {
    pushError(
      "baseWorktreeId",
      zh ? "请选择基础工作树（Base Worktree）" : "Base worktree is required.",
    );
  }

  if (draft.maxTurns !== undefined) {
    if (!Number.isSafeInteger(draft.maxTurns) || draft.maxTurns < 1 || draft.maxTurns > 500) {
      pushError(
        "maxTurns",
        zh ? "轮次预算必须为 1–500 的正整数" : "Use 1 to 500 whole turns.",
      );
    }
  }
  if (draft.maxTokens !== undefined) {
    if (!Number.isSafeInteger(draft.maxTokens) || draft.maxTokens < 5000 || draft.maxTokens > 20_000_000) {
      pushError(
        "maxTokens",
        zh ? "Token 预算必须为 5,000–20,000,000 的正整数" : "Use 5,000 to 20,000,000 whole tokens.",
      );
    }
  }

  const seenNames = new Set<string>();

  if (draft.coordinator) {
    if (!draft.coordinator.provider?.trim()) {
      pushError(
        "coordinatorProvider",
        zh ? "请选择协调者执行引擎" : "Coordinator provider is required.",
      );
    }
    const coordName = (draft.coordinator.name ?? "coordinator").trim();
    if (!isValidSwarmMemberName(coordName)) {
      pushError(
        "coordinatorName",
        zh
          ? "协调者代号须为 1–24 位小写字母、数字、- 或 _（以字母或数字开头，且不能为 all）"
          : "Coordinator name must match [a-z0-9][a-z0-9_-]{0,23} and cannot be 'all'.",
      );
    } else {
      seenNames.add(coordName);
    }
  }

  const members = Array.isArray(draft.members) ? draft.members : [];
  if (members.length === 0) {
    pushError(
      "members",
      zh ? "请至少添加 1 位协作成员" : "Add at least one worker member.",
    );
  }

  members.forEach((member, idx) => {
    const rawName = (member.name ?? "").trim();
    if (!rawName) {
      pushError(
        `member.${idx}.name`,
        zh
          ? `第 ${idx + 1} 位成员缺少代号`
          : `Worker #${idx + 1} name is required.`,
      );
    } else if (!isValidSwarmMemberName(rawName)) {
      pushError(
        `member.${idx}.name`,
        zh
          ? `成员「${rawName}」代号无效：须为 1–24 位小写字母、数字、- 或 _（不能为 all）`
          : `Member '${rawName}' is invalid: use [a-z0-9][a-z0-9_-]{0,23} (not 'all').`,
      );
    } else if (seenNames.has(rawName)) {
      pushError(
        `member.${idx}.name`,
        zh
          ? `成员代号「${rawName}」重复，请保持唯一`
          : `Duplicate member name '${rawName}'; names must be unique.`,
      );
    } else {
      seenNames.add(rawName);
    }

    if (!member.provider?.trim()) {
      pushError(
        `member.${idx}.provider`,
        zh
          ? `成员「${rawName || `#${idx + 1}`}」必须指定执行引擎`
          : `Worker '${rawName || `#${idx + 1}`}' requires a provider.`,
      );
    }
  });

  return {
    valid: errors.length === 0,
    errors,
    fieldErrors,
  };
}

/**
 * Partitions isolated worktree members (`workspaceMode === "worktree"`) into
 * merge-ready/conflict, already merged, and still-active worktree queues.
 * Shared (`inherit`) members are excluded.
 */
export function partitionMergeQueue(
  members: readonly SwarmMember[],
): MergeQueuePartition {
  const readyToMerge: SwarmMember[] = [];
  const merged: SwarmMember[] = [];
  const activeWorktrees: SwarmMember[] = [];

  for (const member of members) {
    if (member.workspaceMode !== "worktree") continue;
    if (member.mergeStatus === "merged") {
      merged.push(member);
    } else if (
      member.mergeStatus === "ready" ||
      member.mergeStatus === "conflict" ||
      member.mergeStatus === "abort_failed" ||
      member.state === "done"
    ) {
      readyToMerge.push(member);
    } else {
      activeWorktrees.push(member);
    }
  }

  return { readyToMerge, merged, activeWorktrees };
}

/**
 * Counts swarm members by lifecycle state.
 */
export function summarizeMemberStates(
  members: readonly SwarmMember[],
): SwarmMemberStateCounts {
  const counts: SwarmMemberStateCounts = {
    working: 0,
    waiting: 0,
    blocked: 0,
    done: 0,
    killed: 0,
  };

  for (const member of members) {
    switch (member.state) {
      case "working":
        counts.working += 1;
        break;
      case "waiting":
        counts.waiting += 1;
        break;
      case "blocked":
        counts.blocked += 1;
        break;
      case "done":
        counts.done += 1;
        break;
      case "killed":
        counts.killed += 1;
        break;
    }
  }

  return counts;
}

/**
 * Deduplicates by monotonic `seq` (replacing any existing entry with the same `seq`)
 * and returns a fresh array sorted ascending by `seq`.
 */
export function appendOrMergeBoardPost(
  board: readonly SwarmBoardPost[],
  post: SwarmBoardPost,
): SwarmBoardPost[] {
  return mergeBoardPosts([post], board);
}

/**
 * Formats an ISO-8601 timestamp into a compact HH:MM:SS label without DOM/browser deps.
 */
export function formatSwarmTimestamp(iso: string): string {
  if (!iso) return "";
  const timeMatch = iso.match(/T(\d{2}:\d{2}:\d{2})/);
  if (timeMatch) return timeMatch[1];
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  const d = new Date(parsed);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function mergeBoardPosts(
  incoming: readonly SwarmBoardPost[],
  existing: readonly SwarmBoardPost[],
): SwarmBoardPost[] {
  const rows = new Map(existing.map(post => [post.seq, post]));
  for (const post of incoming) rows.set(post.seq, post);
  return [...rows.values()].sort((a, b) => a.seq - b.seq).slice(-500);
}

