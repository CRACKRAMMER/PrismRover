import type {
  SidebarGroupBy,
  SidebarSortBy,
  SidebarStatusFilter,
  SidebarSubtitleMode,
} from "@/components/layout/sidebarFilter.logic";

export interface PersistedSidebarPrefs {
  groupBy: SidebarGroupBy;
  sortBy: SidebarSortBy;
  archivedOnly: boolean;
  statusFilter: SidebarStatusFilter;
  providerFilter: string;
  unreadOnly: boolean;
  subtitle: SidebarSubtitleMode;
  showDiffStats: boolean;
  showProviderBadge: boolean;
  showUnreadDot: boolean;
  autoPin: boolean;
  pinnedRepoIdsByHost: Record<string, string[]>;
  pinnedThreadIdsByHost: Record<string, string[]>;
  manualRepoOrderByHost: Record<string, string[]>;
  manualThreadOrderByHost: Record<string, string[]>;
  readAtByHostThread: Record<string, string>;
}

const DEFAULTS: PersistedSidebarPrefs = {
  groupBy: "project",
  sortBy: "manual",
  archivedOnly: false,
  statusFilter: "all",
  providerFilter: "all",
  unreadOnly: false,
  subtitle: "none",
  showDiffStats: true,
  showProviderBadge: false,
  showUnreadDot: true,
  autoPin: false,
  pinnedRepoIdsByHost: {},
  pinnedThreadIdsByHost: {},
  manualRepoOrderByHost: {},
  manualThreadOrderByHost: {},
  readAtByHostThread: {},
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function listMap(value: unknown): Record<string, string[]> {
  const result: Record<string, string[]> = Object.create(null);
  for (const [host, ids] of Object.entries(record(value))) {
    if (Array.isArray(ids)) {
      result[host] = Array.from(
        new Set(
          ids.filter((id): id is string => typeof id === "string" && !!id),
        ),
      );
    }
  }
  return result;
}

function choice<T extends string>(
  value: unknown,
  allowed: T[],
  fallback: T,
): T {
  return allowed.find((item) => item === value) ?? fallback;
}

/** Validate each field independently. Don't discard pins on other hosts when a
 * single field from a previous version has a different shape. */
export function sidebarPreferences(raw: string | null): PersistedSidebarPrefs {
  let data: Record<string, unknown>;
  try {
    data = record(raw && JSON.parse(raw));
  } catch {
    data = {};
  }
  const bool = (key: keyof PersistedSidebarPrefs) =>
    typeof data[key] === "boolean" ? data[key] : DEFAULTS[key] === true;
  const readAtByHostThread: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(record(data.readAtByHostThread))) {
    if (typeof value === "string" && Number.isFinite(Date.parse(value)))
      readAtByHostThread[key] = value;
  }
  return {
    groupBy: choice(
      data.groupBy,
      ["project", "repo", "environment", "status", "none"],
      DEFAULTS.groupBy,
    ),
    sortBy: choice(
      data.sortBy,
      ["manual", "recent", "created", "name", "needs_you"],
      DEFAULTS.sortBy,
    ),
    statusFilter: choice(
      data.statusFilter,
      ["all", "needs_you", "working", "idle", "error", "done"],
      DEFAULTS.statusFilter,
    ),
    subtitle: choice(
      data.subtitle,
      ["none", "branch", "model", "path"],
      DEFAULTS.subtitle,
    ),
    providerFilter:
      (typeof data.providerFilter === "string" && data.providerFilter.trim()) ||
      DEFAULTS.providerFilter,
    archivedOnly: bool("archivedOnly"),
    unreadOnly: bool("unreadOnly"),
    showDiffStats: bool("showDiffStats"),
    showProviderBadge: bool("showProviderBadge"),
    showUnreadDot: bool("showUnreadDot"),
    autoPin: bool("autoPin"),
    pinnedRepoIdsByHost: listMap(data.pinnedRepoIdsByHost),
    pinnedThreadIdsByHost: listMap(data.pinnedThreadIdsByHost),
    manualRepoOrderByHost: listMap(data.manualRepoOrderByHost),
    manualThreadOrderByHost: listMap(data.manualThreadOrderByHost),
    readAtByHostThread,
  };
}
