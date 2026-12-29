import type {
  InstallSkillInput,
  ManagedSkill,
  UpsertManagedMcpServerInput,
} from "@prism-rover/protocol";

export type SkillScopeFilter = "all" | "global" | "repo";

export type ValidationResult = { ok: true } | { ok: false; error: string };

export interface SkillInstallDraft {
  sourceKind: "inline" | "local" | "git";
  id?: string;
  name?: string;
  description?: string;
  content?: string;
  localPath?: string;
  gitUrl?: string;
  gitSubpath?: string;
  scope: "global" | "repo";
  repoId?: string;
}

export interface McpServerDraft {
  id: string;
  name: string;
  description?: string;
  transport: "stdio" | "http";
  command?: string;
  argsLine?: string;
  url?: string;
  envText?: string;
  secretEnvText?: string;
  headersText?: string;
  scope: "global" | "repo";
  repoId?: string;
}

export interface SkillDigestSummary {
  fileCount: number;
  primaryHash: string;
}

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const GIT_SCP_RE = /^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+:[^\s]+$/;

function isValidSafeId(id: string): boolean {
  return SAFE_ID_RE.test(id) && !id.includes("..");
}

function isValidGitUrl(raw: string): boolean {
  if (!raw || raw.startsWith("-") || /\s/.test(raw)) return false;
  if (GIT_SCP_RE.test(raw)) return true;
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === "https:" ||
        parsed.protocol === "http:" ||
        parsed.protocol === "ssh:") &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

function hasPathTraversal(subpath: string): boolean {
  if (subpath.startsWith("/") || subpath.startsWith("\\") || subpath.includes("\0")) {
    return true;
  }
  const parts = subpath.split(/[\\/]+/);
  return parts.some((segment) => segment === "..");
}

/**
 * Parses `KEY=VALUE` lines into a string map, ignoring blank lines,
 * `#` comment lines, and lines missing a non-empty key before `=`.
 */
export function parseKeyValueLines(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!raw) return result;

  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;

    const key = trimmed.slice(0, eqIdx).trim();
    if (!key) continue;

    let value = trimmed.slice(eqIdx + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }

  return result;
}

/**
 * Formats a `Record<string, string>` back into sorted `KEY=VALUE` lines.
 */
export function formatKeyValueLines(map?: Record<string, string>): string {
  if (!map) return "";
  return Object.keys(map)
    .sort()
    .map((key) => `${key}=${map[key] ?? ""}`)
    .join("\n");
}

/**
 * Splits a CLI argument line into tokens while respecting single quotes,
 * double quotes, and backslash escapes outside single quotes.
 */
export function parseArgsLine(raw: string): string[] {
  const args: string[] = [];
  let current = "";
  let hasToken = false;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (
        ch === "\\" &&
        i + 1 < raw.length &&
        (raw[i + 1] === '"' || raw[i + 1] === "\\")
      ) {
        i += 1;
        current += raw[i];
      } else {
        current += ch;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }

    if (ch === "\\" && i + 1 < raw.length) {
      i += 1;
      current += raw[i];
      hasToken = true;
      continue;
    }

    current += ch;
    hasToken = true;
  }

  if (hasToken) {
    args.push(current);
  }

  return args;
}

/**
 * Formats an array of CLI arguments back into a single shell-like string
 * that round-trips cleanly through `parseArgsLine`.
 */
export function formatArgsLine(args?: readonly string[]): string {
  if (!args || args.length === 0) return "";
  return args
    .map((arg) => {
      if (arg.length === 0) return '""';
      if (/[\s"'\\]/.test(arg)) {
        return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
      }
      return arg;
    })
    .join(" ");
}

/**
 * Filters managed skills by scope and multi-token case-insensitive query
 * across id, name, description, source metadata, and scope.
 */
export function filterSkills(
  skills: readonly ManagedSkill[],
  query: string,
  scopeFilter: SkillScopeFilter,
): ManagedSkill[] {
  const scoped =
    scopeFilter === "all"
      ? [...skills]
      : skills.filter((skill) => skill.scope === scopeFilter);

  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  if (tokens.length === 0) return scoped;

  return scoped.filter((skill) => {
    const haystack = [
      skill.id,
      skill.name,
      skill.description,
      skill.scope,
      skill.sourceKind,
      skill.sourceRef ?? "",
      skill.repoId ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

/**
 * Summarizes a skill's SHA-256 file manifest into file count and a short
 * 12-character digest prioritizing `SKILL.md` when present.
 */
export function summarizeSkillDigest(
  filesSha256: Record<string, string>,
): SkillDigestSummary {
  const entries = filesSha256 ?? {};
  const keys = Object.keys(entries).sort();
  if (keys.length === 0) {
    return { fileCount: 0, primaryHash: "" };
  }

  const skillMdKey =
    keys.find((k) => k === "SKILL.md") ??
    keys.find((k) => k.toLowerCase() === "skill.md") ??
    keys.find((k) => k.toLowerCase().endsWith("/skill.md")) ??
    keys[0];

  const rawHash = (entries[skillMdKey] ?? "").trim();
  return {
    fileCount: keys.length,
    primaryHash: rawHash.slice(0, 12),
  };
}

/**
 * Converts a display name into a valid PrismRover identifier slug.
 */
export function slugifyId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+/g, "-")
    .replace(/-+$/, "")
    .slice(0, 64);
}

/**
 * Validates a skill installation draft before invoking `skill.install`.
 */
export function validateSkillInstallDraft(
  draft: SkillInstallDraft,
  zh = false,
): ValidationResult {
  const id = draft.id?.trim() ?? "";
  const name = draft.name?.trim() ?? "";

  if (id && !isValidSafeId(id)) {
    return {
      ok: false,
      error: zh
        ? "Skill ID 需以字母或数字开头，仅允许字母、数字、点、下划线和连字符（最多 64 位，且不能包含 ..）。"
        : "Skill ID must start with a letter/digit and use only letters, digits, '.', '_', or '-' (max 64 chars, no '..').",
    };
  }

  if (draft.scope === "repo" && !draft.repoId?.trim()) {
    return {
      ok: false,
      error: zh
        ? "仓库级 Skill 需要指定目标仓库。"
        : "Select a repository for repo-scoped skills.",
    };
  }

  if (draft.sourceKind === "inline") {
    if (!id && !name) {
      return {
        ok: false,
        error: zh
          ? "内联安装需要填写 Skill ID 或名称。"
          : "Provide a skill ID or name for inline skills.",
      };
    }
    if (!draft.content?.trim()) {
      return {
        ok: false,
        error: zh
          ? "请填写 SKILL.md 内容。"
          : "Provide SKILL.md markdown content.",
      };
    }
    return { ok: true };
  }

  if (draft.sourceKind === "local") {
    const localPath = draft.localPath?.trim() ?? "";
    if (!localPath || localPath.includes("\0")) {
      return {
        ok: false,
        error: zh
          ? "请填写有效的本地目录或 SKILL.md 路径。"
          : "Provide a valid local directory or SKILL.md path.",
      };
    }
    return { ok: true };
  }

  // sourceKind === "git"
  const gitUrl = draft.gitUrl?.trim() ?? "";
  if (!isValidGitUrl(gitUrl)) {
    return {
      ok: false,
      error: zh
        ? "请填写有效的 Git 仓库地址（支持 https://、http://、ssh:// 或 git@host:path）。"
        : "Provide a valid Git repository URL (https://, http://, ssh://, or git@host:path).",
    };
  }

  const gitSubpath = draft.gitSubpath?.trim() ?? "";
  if (gitSubpath && hasPathTraversal(gitSubpath)) {
    return {
      ok: false,
      error: zh
        ? "Git 子路径必须为相对路径且不能包含 '..'。"
        : "Git subpath must be relative and cannot contain '..'.",
    };
  }

  return { ok: true };
}

/**
 * Validates an MCP server creation/edit draft before invoking `mcp.registryUpsert`.
 */
export function validateMcpServerDraft(
  draft: McpServerDraft,
  zh = false,
): ValidationResult {
  const id = draft.id.trim();
  if (!id) {
    return {
      ok: false,
      error: zh ? "请填写 MCP 服务器 ID。" : "Server ID is required.",
    };
  }
  if (!isValidSafeId(id)) {
    return {
      ok: false,
      error: zh
        ? "服务器 ID 需以字母或数字开头，仅允许字母、数字、点、下划线和连字符（最多 64 位，且不能包含 ..）。"
        : "Server ID must start with a letter/digit and use only letters, digits, '.', '_', or '-' (max 64 chars, no '..').",
    };
  }

  if (!draft.name.trim()) {
    return {
      ok: false,
      error: zh ? "请填写 MCP 服务器名称。" : "Server name is required.",
    };
  }

  if (draft.scope === "repo" && !draft.repoId?.trim()) {
    return {
      ok: false,
      error: zh
        ? "仓库级 MCP 服务器需要指定目标仓库。"
        : "Select a repository for repo-scoped MCP servers.",
    };
  }

  if (draft.transport === "stdio") {
    const cmd = draft.command?.trim() ?? "";
    if (!cmd || /[\r\n\0]/.test(cmd)) {
      return {
        ok: false,
        error: zh
          ? "Stdio 模式需要填写可执行命令（例如 npx、uvx 或本地二进制路径）。"
          : "Stdio transport requires an executable command (e.g. npx, uvx, or binary path).",
      };
    }
    return { ok: true };
  }

  // transport === "http"
  const rawUrl = draft.url?.trim() ?? "";
  if (!rawUrl) {
    return {
      ok: false,
      error: zh
        ? "HTTP 模式需要填写有效的服务端点 URL。"
        : "HTTP transport requires a server endpoint URL.",
    };
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return {
        ok: false,
        error: zh
          ? "HTTP 端点必须以 http:// 或 https:// 开头。"
          : "HTTP endpoint URL must use http:// or https://.",
      };
    }
  } catch {
    return {
      ok: false,
      error: zh
        ? "请输入格式正确的 HTTP(S) URL。"
        : "Enter a well-formed http:// or https:// URL.",
    };
  }

  return { ok: true };
}

/**
 * Builds a clean RPC payload for `skill.install` from a validated draft.
 */
export function buildInstallSkillInput(draft: SkillInstallDraft): InstallSkillInput {
  const id = draft.id?.trim() || undefined;
  const name = draft.name?.trim() || undefined;
  const description = draft.description?.trim() || undefined;
  const scope = draft.scope;
  const repoId = scope === "repo" ? draft.repoId?.trim() || undefined : undefined;

  if (draft.sourceKind === "inline") {
    return {
      sourceKind: "inline",
      id,
      name,
      description,
      content: draft.content ?? "",
      scope,
      repoId,
      enabled: true,
    };
  }

  if (draft.sourceKind === "local") {
    return {
      sourceKind: "local",
      id,
      name,
      description,
      localPath: draft.localPath?.trim(),
      scope,
      repoId,
      enabled: true,
    };
  }

  return {
    sourceKind: "git",
    id,
    name,
    description,
    gitUrl: draft.gitUrl?.trim(),
    gitSubpath: draft.gitSubpath?.trim() || undefined,
    scope,
    repoId,
    enabled: true,
  };
}

/**
 * Builds a clean RPC payload for `mcp.registryUpsert` from a validated draft.
 */
export function buildUpsertMcpServerInput(
  draft: McpServerDraft,
  opts?: { enabled?: boolean; removeSecretKeys?: readonly string[] },
): UpsertManagedMcpServerInput {
  const scope = draft.scope;
  const repoId = scope === "repo" ? draft.repoId?.trim() || undefined : undefined;
  const secretEnv = parseKeyValueLines(draft.secretEnvText ?? "");
  const removeSecretKeys =
    opts?.removeSecretKeys && opts.removeSecretKeys.length > 0
      ? [...opts.removeSecretKeys]
      : undefined;

  const base: UpsertManagedMcpServerInput = {
    id: draft.id.trim(),
    name: draft.name.trim(),
    description: draft.description?.trim() || undefined,
    transport: draft.transport,
    enabled: opts?.enabled ?? true,
    scope,
    repoId,
    ...(Object.keys(secretEnv).length > 0 ? { secretEnv } : {}),
    ...(removeSecretKeys ? { removeSecretKeys } : {}),
  };

  if (draft.transport === "stdio") {
    const env = parseKeyValueLines(draft.envText ?? "");
    return {
      ...base,
      command: draft.command?.trim(),
      args: parseArgsLine(draft.argsLine ?? ""),
      env,
    };
  }

  const headers = parseKeyValueLines(draft.headersText ?? "");
  return {
    ...base,
    url: draft.url?.trim(),
    headers,
  };
}
