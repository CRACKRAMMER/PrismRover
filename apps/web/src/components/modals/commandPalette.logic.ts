export type PaletteGroupId = "action" | "thread" | "worktree" | "node" | "extension";

export interface PaletteEntry {
  id: string;
  group: PaletteGroupId;
  groupLabel: string;
  title: string;
  subtitle?: string;
  shortcut?: string;
  keywords?: string[];
  disabled?: boolean;
}

export interface PaletteGroup {
  id: PaletteGroupId;
  label: string;
  items: PaletteEntry[];
}

const CANONICAL_PROVIDER_LABELS: Record<string, string> = {
  claude_code: "Claude Code",
  codex: "Codex",
  api: "Native API",
  opencode: "OpenCode",
  gemini_cli: "Gemini CLI",
  gemini: "Gemini CLI",
  cursor: "Cursor",
  pi: "Pi",
};

/**
 * Formats an internal provider identifier (e.g. `claude_code`, `codex`) into
 * a human-readable display label for Command Palette rows and empty-thread headers.
 */
export function formatProviderLabel(
  provider: string,
  agents?: ReadonlyArray<{ id: string; label?: string }>,
): string {
  const key = provider.trim();
  if (!key) return "";
  if (Object.hasOwn(CANONICAL_PROVIDER_LABELS, key)) {
    return CANONICAL_PROVIDER_LABELS[key];
  }
  const matched = agents?.find((a) => a.id === key)?.label?.trim();
  return matched || key;
}

const GROUP_ORDER: PaletteGroupId[] = [
  "action",
  "thread",
  "worktree",
  "node",
  "extension",
];

/**
 * Multi-token case-insensitive filtering & deterministic grouping for the
 * centered Command Palette (t3code-inspired).
 */
export function filterAndGroupPaletteItems(
  items: readonly PaletteEntry[],
  rawQuery: string,
): { flat: PaletteEntry[]; groups: PaletteGroup[] } {
  const tokens = rawQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  const matched =
    tokens.length === 0
      ? [...items]
      : items.filter((item) => {
          const haystack = [
            item.title,
            item.subtitle ?? "",
            item.groupLabel,
            ...(item.keywords ?? []),
          ]
            .join(" ")
            .toLowerCase();
          return tokens.every((tok) => haystack.includes(tok));
        });

  const byGroup = new Map<PaletteGroupId, PaletteGroup>();
  for (const item of matched) {
    let bucket = byGroup.get(item.group);
    if (!bucket) {
      bucket = { id: item.group, label: item.groupLabel, items: [] };
      byGroup.set(item.group, bucket);
    }
    bucket.items.push(item);
  }

  const groups: PaletteGroup[] = [];
  for (const gid of GROUP_ORDER) {
    const bucket = byGroup.get(gid);
    if (bucket && bucket.items.length > 0) {
      groups.push(bucket);
    }
  }
  const flat = groups.flatMap((g) => g.items);
  return { flat, groups };
}
