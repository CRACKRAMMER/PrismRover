import { create } from "zustand";
import { SidebarUndo, type SidebarChange } from "./sidebarUndo.logic";

export const sidebarUndo = new SidebarUndo();
import { type PersistedSidebarPrefs, sidebarPreferences } from "./sidebarPrefs.logic";
import {
  applyManualReorder,
  type SidebarGroupBy,
  type SidebarSortBy,
  type SidebarStatusFilter,
  type SidebarSubtitleMode,
} from "@/components/layout/sidebarFilter.logic";

const STORAGE_KEY = "prismrover.sidebarPrefs.v1";
export const EMPTY_PIN_LIST: readonly string[] = [];
export const EMPTY_ORDER_LIST: readonly string[] = [];

function loadPersisted(): PersistedSidebarPrefs {
  let raw: string | null = null;
  try { raw = window.localStorage.getItem(STORAGE_KEY); } catch {
    // Storage denied. Preferences still work for this window.
  }
  return sidebarPreferences(raw);
}

function savePersisted(state: PersistedSidebarPrefs) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* quota full — keep in memory */
  }
}

function hostKey(hostId: string | null | undefined): string {
  return hostId || "local";
}

export function readKey(hostId: string | null | undefined, threadId: string): string {
  return `${hostKey(hostId)}::${threadId}`;
}

export interface SidebarPrefsState extends PersistedSidebarPrefs {
  setGroupBy: (groupBy: SidebarGroupBy) => void;
  setSortBy: (sortBy: SidebarSortBy) => void;
  setArchivedOnly: (archivedOnly: boolean) => void;
  setStatusFilter: (statusFilter: SidebarStatusFilter) => void;
  setProviderFilter: (providerFilter: string) => void;
  setUnreadOnly: (unreadOnly: boolean) => void;
  resetFilters: () => void;
  setSubtitle: (subtitle: SidebarSubtitleMode) => void;
  toggleDecoration: (
    key: "showDiffStats" | "showProviderBadge" | "showUnreadDot",
  ) => void;
  setAutoPin: (autoPin: boolean) => void;
  togglePinRepo: (hostId: string | null | undefined, repoId: string) => void;
  undoPin: (host:string, change:Extract<SidebarChange,{kind:"pin"}>)=>boolean;
  togglePinThread: (hostId: string | null | undefined, threadId: string) => void;
  setBatchPinThreads: (
    hostId: string | null | undefined,
    threadIds: readonly string[],
    pinned: boolean,
  ) => void;
  reorderRepo: (
    hostId: string | null | undefined,
    sourceRepoId: string,
    targetRepoId: string,
    allRepoIds: readonly string[],
  ) => void;
  reorderThread: (
    hostId: string | null | undefined,
    sourceThreadId: string,
    targetThreadId: string,
    groupThreadIds: readonly string[],
  ) => void;
  markThreadRead: (
    hostId: string | null | undefined,
    threadId: string,
    isoTimestamp?: string,
  ) => void;
  markAllRead: (
    hostId: string | null | undefined,
    threads: ReadonlyArray<{ id: string; updatedAt?: string }>,
  ) => void;
}

function pickPersisted(s: SidebarPrefsState): PersistedSidebarPrefs {
  return {
    groupBy: s.groupBy,
    sortBy: s.sortBy,
    archivedOnly: s.archivedOnly,
    statusFilter: s.statusFilter,
    providerFilter: s.providerFilter,
    unreadOnly: s.unreadOnly,
    subtitle: s.subtitle,
    showDiffStats: s.showDiffStats,
    showProviderBadge: s.showProviderBadge,
    showUnreadDot: s.showUnreadDot,
    autoPin: s.autoPin,
    pinnedRepoIdsByHost: s.pinnedRepoIdsByHost,
    pinnedThreadIdsByHost: s.pinnedThreadIdsByHost,
    manualRepoOrderByHost: s.manualRepoOrderByHost,
    manualThreadOrderByHost: s.manualThreadOrderByHost,
    readAtByHostThread: s.readAtByHostThread,
  };
}

export const useSidebarPrefs = create<SidebarPrefsState>((set, get) => {
  const update = (
    fn: (s: SidebarPrefsState) => Partial<PersistedSidebarPrefs>,
  ) => {
    set((s) => {
      const next = { ...s, ...fn(s) };
      savePersisted(pickPersisted(next));
      return next;
    });
  };

  return {
    ...loadPersisted(),
    setGroupBy: (groupBy) => update(() => ({ groupBy })),
    setSortBy: (sortBy) => update(() => ({ sortBy })),
    setArchivedOnly: (archivedOnly) => update(() => ({ archivedOnly })),
    setStatusFilter: (statusFilter) => update(() => ({ statusFilter })),
    setProviderFilter: (providerFilter) => update(() => ({ providerFilter })),
    setUnreadOnly: (unreadOnly) => update(() => ({ unreadOnly })),
    resetFilters: () =>
      update(() => ({
        statusFilter: "all",
        providerFilter: "all",
        unreadOnly: false,
        archivedOnly: false,
      })),
    setSubtitle: (subtitle) => update(() => ({ subtitle })),
    toggleDecoration: (key) => update((s) => ({ [key]: !s[key] })),
    setAutoPin: (autoPin) => update(() => ({ autoPin })),
    togglePinRepo: (hostId, repoId) =>
      update((s) => {
        const hk = hostKey(hostId);
        const cur = s.pinnedRepoIdsByHost[hk] ?? [];
        const next = cur.includes(repoId)
          ? cur.filter((id) => id !== repoId)
          : [repoId, ...cur];
        sidebarUndo.begin(hk)({kind:"pin", field:"pinnedRepoIdsByHost", before:cur, after:next});
        return {
          pinnedRepoIdsByHost: { ...s.pinnedRepoIdsByHost, [hk]: next },
        };
      }),
    togglePinThread: (hostId, threadId) =>
      update((s) => {
        const hk = hostKey(hostId);
        const cur = s.pinnedThreadIdsByHost[hk] ?? [];
        const next = cur.includes(threadId)
          ? cur.filter((id) => id !== threadId)
          : [threadId, ...cur];
        sidebarUndo.begin(hk)({kind:"pin", field:"pinnedThreadIdsByHost", before:cur, after:next});
        return {
          pinnedThreadIdsByHost: { ...s.pinnedThreadIdsByHost, [hk]: next },
        };
      }),
    undoPin: (host, change) => {
      const {field, before, after} = change;
      if (get()[field][host] !== after) return false;
      // Never replace pins changed in another open window.
      try {
        const raw = window.localStorage.getItem(STORAGE_KEY);
        if (raw && JSON.stringify(sidebarPreferences(raw)[field][host] ?? []) !== JSON.stringify(after)) return false;
      } catch { /* In-memory preferences still work. */ }
      update(s=>({[field]:{...s[field],[host]:before}}));
      return true;
    },
    setBatchPinThreads: (hostId, threadIds, pinned) =>
      update((s) => {
        const hk = hostKey(hostId);
        const cur = s.pinnedThreadIdsByHost[hk] ?? [];
        sidebarUndo.clear();
        let next: string[];
        if (pinned) {
          const seen = new Set(cur);
          const additions = threadIds.filter((id) => !seen.has(id));
          next = [...additions, ...cur];
        } else {
          const drop = new Set(threadIds);
          next = cur.filter((id) => !drop.has(id));
        }
        return {
          pinnedThreadIdsByHost: { ...s.pinnedThreadIdsByHost, [hk]: next },
        };
      }),
    reorderRepo: (hostId, sourceRepoId, targetRepoId, allRepoIds) =>
      update((s) => {
        const hk = hostKey(hostId);
        const cur = s.manualRepoOrderByHost[hk] ?? [];
        const next = applyManualReorder(cur, allRepoIds, sourceRepoId, targetRepoId);
        return {
          manualRepoOrderByHost: { ...s.manualRepoOrderByHost, [hk]: next },
        };
      }),
    reorderThread: (hostId, sourceThreadId, targetThreadId, groupThreadIds) =>
      update((s) => {
        const hk = hostKey(hostId);
        const cur = s.manualThreadOrderByHost[hk] ?? [];
        const next = applyManualReorder(cur, groupThreadIds, sourceThreadId, targetThreadId);
        return {
          manualThreadOrderByHost: { ...s.manualThreadOrderByHost, [hk]: next },
        };
      }),
    markThreadRead: (hostId, threadId, isoTimestamp) => {
      const key = readKey(hostId, threadId);
      const stamp = isoTimestamp || new Date().toISOString();
      const prev = get().readAtByHostThread[key];
      if (prev && prev >= stamp) return;
      update((s) => ({
        readAtByHostThread: { ...s.readAtByHostThread, [key]: stamp },
      }));
    },
    markAllRead: (hostId, threads) => {
      const now = new Date().toISOString();
      update((s) => {
        const map = { ...s.readAtByHostThread };
        for (const th of threads) {
          const stamp =
            th.updatedAt && th.updatedAt > now ? th.updatedAt : now;
          map[readKey(hostId, th.id)] = stamp;
        }
        return { readAtByHostThread: map };
      });
    },
  };
});
