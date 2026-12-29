export interface SidebarRepoLite {
  id: string;
  name: string;
  path?: string;
}

export interface SidebarWorktreeLite {
  id: string;
  repoId: string;
  branch?: string;
  name?: string;
  path?: string;
  targetId?: string;
  isMain?: boolean;
}

export interface SidebarThreadLite {
  markedDone?: boolean;
  id: string;
  repoId?: string;
  worktreeId: string;
  title: string;
  provider?: string;
  model?: string;
  status?: string;
  turnCount?: number;
  createdAt?: string;
  updatedAt?: string;
  parentThreadId?: string;
  sideChatParentId?: string;
}

export type SidebarGroupBy =
  | "project"
  | "repo"
  | "environment"
  | "status"
  | "none";

export type SidebarSortBy =
  | "manual"
  | "recent"
  | "created"
  | "name"
  | "needs_you";

export type SidebarStatusFilter =
  | "done"
  | "all"
  | "needs_you"
  | "working"
  | "idle"
  | "error";

export type SidebarSubtitleMode = "none" | "branch" | "model" | "path";

export interface SidebarViewOptions {
  groupBy: SidebarGroupBy;
  sortBy: SidebarSortBy;
  archivedOnly: boolean;
  statusFilter: SidebarStatusFilter;
  providerFilter: string;
  unreadOnly: boolean;
  autoPin: boolean;
}

export interface FilteredRepoGroup<
  R extends SidebarRepoLite,
  W extends SidebarWorktreeLite,
  T extends SidebarThreadLite,
> {
  repo: R;
  worktrees: W[];
  threads: T[];
  pinned?: boolean;
}

export interface SidebarSectionGroup<
  R extends SidebarRepoLite,
  W extends SidebarWorktreeLite,
  T extends SidebarThreadLite,
> {
  id: string;
  kind: "project" | "repo" | "environment" | "status" | "flat";
  label: string;
  statusKey?: "needs_you" | "working" | "idle" | "error";
  repo?: R;
  worktrees: W[];
  threads: T[];
  pinned?: boolean;
}

export interface SidebarViewModel<
  R extends SidebarRepoLite,
  W extends SidebarWorktreeLite,
  T extends SidebarThreadLite,
> {
  pinnedThreads: Array<{ thread: T; autoPinned: boolean }>;
  sections: Array<SidebarSectionGroup<R, W, T>>;
  archivedRepos: R[];
  archivedThreads: T[];
  totalVisibleThreads: number;
}

export function isThreadNeedsYou(
  thread: SidebarThreadLite,
  needsYouThreadIds: ReadonlySet<string>,
): boolean {
  return thread.status === "blocked" || needsYouThreadIds.has(thread.id);
}

export function classifyThreadStatusBucket(
  thread: SidebarThreadLite,
  needsYouThreadIds: ReadonlySet<string>,
): "needs_you" | "working" | "idle" | "error" {
  if (isThreadNeedsYou(thread, needsYouThreadIds)) return "needs_you";
  if (thread.status === "working") return "working";
  if (thread.status === "error") return "error";
  return "idle";
}

export function isThreadUnread(
  thread: SidebarThreadLite,
  readAtIso: string | undefined,
  activeThreadId: string | null | undefined,
): boolean {
  if (!thread.id || thread.id === activeThreadId) return false;
  const hasActivity = (thread.turnCount ?? 0) > 0 || (thread.status && thread.status !== "idle");
  if (!hasActivity) return false;
  if (!readAtIso) return true;
  return (thread.updatedAt ?? "") > readAtIso;
}

export function countActiveSidebarFilters(
  opts: Pick<
    SidebarViewOptions,
    "statusFilter" | "providerFilter" | "unreadOnly" | "archivedOnly"
  >,
): number {
  let n = 0;
  if (opts.statusFilter !== "all") n += 1;
  if (opts.providerFilter && opts.providerFilter !== "all") n += 1;
  if (opts.unreadOnly) n += 1;
  if (opts.archivedOnly) n += 1;
  return n;
}

function tokenizeQuery(rawQuery: string): string[] {
  return rawQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function threadMatchesFilters<T extends SidebarThreadLite>(
  th: T,
  opts: Pick<SidebarViewOptions, "statusFilter" | "providerFilter" | "unreadOnly">,
  needsYouThreadIds: ReadonlySet<string>,
  unreadIds: ReadonlySet<string>,
): boolean {
  if (opts.statusFilter === "done") {
    if (!th.markedDone) return false;
  } else if (opts.statusFilter !== "all") {
    const bucket = classifyThreadStatusBucket(th, needsYouThreadIds);
    if (bucket !== opts.statusFilter) return false;
  }
  if (opts.providerFilter && opts.providerFilter !== "all") {
    if ((th.provider ?? "") !== opts.providerFilter) return false;
  }
  if (opts.unreadOnly && !unreadIds.has(th.id)) {
    return false;
  }
  return true;
}

export function applyManualReorder(
  currentOrder: readonly string[],
  visibleIds: readonly string[],
  sourceId: string,
  targetId: string,
): string[] {
  if (!sourceId || !targetId || sourceId === targetId) {
    return [...currentOrder];
  }
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const id of currentOrder) {
    if (id && !seen.has(id)) {
      seen.add(id);
      merged.push(id);
    }
  }
  for (const id of visibleIds) {
    if (id && !seen.has(id)) {
      seen.add(id);
      merged.push(id);
    }
  }
  const srcIdx = merged.indexOf(sourceId);
  const tgtIdx = merged.indexOf(targetId);
  if (srcIdx === -1 || tgtIdx === -1) return merged;
  const [moved] = merged.splice(srcIdx, 1);
  merged.splice(tgtIdx, 0, moved);
  return merged;
}

function compareThreads<T extends SidebarThreadLite>(
  a: T,
  b: T,
  sortBy: SidebarSortBy,
  pinnedIndex: ReadonlyMap<string, number>,
  needsYouThreadIds: ReadonlySet<string>,
  originalIndex: ReadonlyMap<string, number>,
  manualThreadIndex: ReadonlyMap<string, number>,
): number {
  const pa = pinnedIndex.get(a.id);
  const pb = pinnedIndex.get(b.id);
  if (pa !== undefined && pb !== undefined) return pa - pb;
  if (pa !== undefined) return -1;
  if (pb !== undefined) return 1;

  switch (sortBy) {
    case "recent": {
      const cmp = (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
      if (cmp !== 0) return cmp;
      break;
    }
    case "created": {
      const cmp = (b.createdAt ?? "").localeCompare(a.createdAt ?? "");
      if (cmp !== 0) return cmp;
      break;
    }
    case "name": {
      const cmp = a.title.localeCompare(b.title, undefined, {
        sensitivity: "base",
        numeric: true,
      });
      if (cmp !== 0) return cmp;
      break;
    }
    case "needs_you": {
      const rank = (th: T) => {
        const bucket = classifyThreadStatusBucket(th, needsYouThreadIds);
        return bucket === "needs_you"
          ? 0
          : bucket === "working"
            ? 1
            : bucket === "error"
              ? 2
              : 3;
      };
      const rc = rank(a) - rank(b);
      if (rc !== 0) return rc;
      const cmp = (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
      if (cmp !== 0) return cmp;
      break;
    }
    case "manual": {
      const ma = manualThreadIndex.get(a.id);
      const mb = manualThreadIndex.get(b.id);
      if (ma !== undefined && mb !== undefined) return ma - mb;
      if (ma !== undefined) return -1;
      if (mb !== undefined) return 1;
      break;
    }
    default:
      break;
  }
  return (originalIndex.get(a.id) ?? 0) - (originalIndex.get(b.id) ?? 0);
}

/**
 * Filters sidebar projects and threads using inline search query (t3code pattern).
 * Kept exported for backwards compatibility with existing tests & callers.
 */
export function filterSidebarProjects<
  R extends SidebarRepoLite,
  W extends SidebarWorktreeLite,
  T extends SidebarThreadLite,
>(
  repos: readonly R[],
  worktrees: readonly W[],
  threads: readonly T[],
  rawQuery: string,
): Array<FilteredRepoGroup<R, W, T>> {
  const tokens = tokenizeQuery(rawQuery);
  const out: Array<FilteredRepoGroup<R, W, T>> = [];

  for (const repo of repos) {
    const repoWts = worktrees.filter((w) => w.repoId === repo.id);
    const wtIds = new Set(repoWts.map((w) => w.id));
    const repoThreads = threads.filter(
      (th) =>
        th.id !== "rover_main" &&
        !th.sideChatParentId &&
        wtIds.has(th.worktreeId),
    );

    if (tokens.length === 0) {
      out.push({ repo, worktrees: repoWts, threads: repoThreads });
      continue;
    }

    const repoHaystack = [
      repo.name,
      repo.path ?? "",
      ...repoWts.map((w) => `${w.branch ?? ""} ${w.name ?? ""}`),
    ]
      .join(" ")
      .toLowerCase();
    const repoMatches = tokens.every((tok) => repoHaystack.includes(tok));

    if (repoMatches) {
      out.push({ repo, worktrees: repoWts, threads: repoThreads });
      continue;
    }

    const matchedThreads = repoThreads.filter((th) => {
      const hay = `${th.title} ${th.provider ?? ""} ${th.model ?? ""}`.toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    });

    if (matchedThreads.length > 0) {
      out.push({ repo, worktrees: repoWts, threads: matchedThreads });
    }
  }

  return out;
}

/**
 * Full Orca-style sidebar view builder supporting:
 * - Project & Thread pinning + Auto Pin (working / needs-you)
 * - Group By: project | repo | environment | status | none
 * - Sort By: manual | recent | created | name | needs_you
 * - Archived Only view
 * - Status, Provider, Unread Only & inline search filters
 */
export function buildSidebarViewModel<
  R extends SidebarRepoLite,
  W extends SidebarWorktreeLite,
  T extends SidebarThreadLite,
>(params: {
  repos: readonly R[];
  archivedRepos?: readonly R[];
  worktrees: readonly W[];
  threads: readonly T[];
  hiddenThreads?: readonly T[];
  query: string;
  options: SidebarViewOptions;
  pinnedRepoIds: readonly string[];
  pinnedThreadIds: readonly string[];
  manualRepoOrder?: readonly string[];
  manualThreadOrder?: readonly string[];
  needsYouThreadIds: ReadonlySet<string>;
  unreadThreadIds: ReadonlySet<string>;
  environmentLabel?: (targetId: string) => string;
  statusLabel?: (key: "needs_you" | "working" | "idle" | "error") => string;
}): SidebarViewModel<R, W, T> {
  const {
    repos,
    archivedRepos = [],
    worktrees,
    threads,
    hiddenThreads = [],
    query,
    options,
    pinnedRepoIds,
    pinnedThreadIds,
    manualRepoOrder = [],
    manualThreadOrder = [],
    needsYouThreadIds,
    unreadThreadIds,
    environmentLabel = (id) => (id === "local" || !id ? "Local" : id),
    statusLabel = (k) =>
      k === "needs_you"
        ? "Needs you"
        : k === "working"
          ? "Working"
          : k === "error"
            ? "Error"
            : "Idle",
  } = params;

  const tokens = tokenizeQuery(query);

  if (options.archivedOnly) {
    const matchedArchivedRepos =
      tokens.length === 0
        ? [...archivedRepos]
        : archivedRepos.filter((r) => {
            const hay = `${r.name} ${r.path ?? ""}`.toLowerCase();
            return tokens.every((tok) => hay.includes(tok));
          });
    const matchedArchivedThreads = hiddenThreads.filter((th) => {
      if (th.id === "rover_main" || th.sideChatParentId) return false;
      if (
        options.providerFilter !== "all" &&
        (th.provider ?? "") !== options.providerFilter
      ) {
        return false;
      }
      if (tokens.length === 0) return true;
      const hay = `${th.title} ${th.provider ?? ""} ${th.model ?? ""}`.toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    });
    return {
      pinnedThreads: [],
      sections: [],
      archivedRepos: matchedArchivedRepos,
      archivedThreads: matchedArchivedThreads,
      totalVisibleThreads: matchedArchivedThreads.length,
    };
  }

  const pinnedRepoIndex = new Map<string, number>();
  pinnedRepoIds.forEach((id, idx) => pinnedRepoIndex.set(id, idx));

  const pinnedThreadIndex = new Map<string, number>();
  pinnedThreadIds.forEach((id, idx) => pinnedThreadIndex.set(id, idx));

  const manualRepoIndex = new Map<string, number>();
  manualRepoOrder.forEach((id, idx) => manualRepoIndex.set(id, idx));

  const manualThreadIndex = new Map<string, number>();
  manualThreadOrder.forEach((id, idx) => manualThreadIndex.set(id, idx));

  const originalThreadIndex = new Map<string, number>();
  threads.forEach((th, idx) => originalThreadIndex.set(th.id, idx));

  const originalRepoIndex = new Map<string, number>();
  repos.forEach((r, idx) => originalRepoIndex.set(r.id, idx));

  const wtById = new Map<string, W>(worktrees.map((w) => [w.id, w]));
  const repoById = new Map<string, R>(repos.map((r) => [r.id, r]));

  const hasThreadFilter =
    options.statusFilter !== "all" ||
    (options.providerFilter !== "" && options.providerFilter !== "all") ||
    options.unreadOnly;

  // Step 1: Collect candidate visible threads across active repos
  const repoGroups = filterSidebarProjects(repos, worktrees, threads, query).map(
    (g) => {
      const filteredThreads = g.threads
        .filter((th) =>
          threadMatchesFilters(th, options, needsYouThreadIds, unreadThreadIds),
        )
        .sort((a, b) =>
          compareThreads(
            a,
            b,
            options.sortBy,
            pinnedThreadIndex,
            needsYouThreadIds,
            originalThreadIndex,
            manualThreadIndex,
          ),
        );
      return {
        ...g,
        threads: filteredThreads,
        pinned: pinnedRepoIndex.has(g.repo.id),
      };
    },
  );

  // If thread-level filters (status/provider/unread) are active, hide repos with 0 matching threads.
  const filteredRepoGroups = hasThreadFilter
    ? repoGroups.filter((g) => g.threads.length > 0)
    : repoGroups;

  const allMatchedThreads = filteredRepoGroups.flatMap((g) => g.threads);

  // Step 2: Build Pinned Threads list (manual pins + optional Auto Pin)
  const pinnedThreads: Array<{ thread: T; autoPinned: boolean }> = [];
  const pinnedSeen = new Set<string>();
  const matchedById = new Map<string, T>(allMatchedThreads.map((t) => [t.id, t]));

  for (const tid of pinnedThreadIds) {
    const th = matchedById.get(tid);
    if (th && !pinnedSeen.has(th.id)) {
      pinnedSeen.add(th.id);
      pinnedThreads.push({ thread: th, autoPinned: false });
    }
  }
  if (options.autoPin) {
    for (const th of allMatchedThreads) {
      if (pinnedSeen.has(th.id)) continue;
      const bucket = classifyThreadStatusBucket(th, needsYouThreadIds);
      if (bucket === "needs_you" || bucket === "working") {
        pinnedSeen.add(th.id);
        pinnedThreads.push({ thread: th, autoPinned: true });
      }
    }
  }

  // Step 3: Precompute per-group sort keys once (avoids O(R log R * T) reductions)
  // and sort project/repo groups cleanly (pinned repos ALWAYS first!)
  const groupMeta = new Map<
    string,
    { latestUpdate: string; latestCreated: string; hasNeedsYou: boolean }
  >();
  for (const g of filteredRepoGroups) {
    let latestUpdate = "";
    let latestCreated = "";
    let hasNeedsYou = false;
    for (const th of g.threads) {
      const upd = th.updatedAt ?? "";
      if (upd > latestUpdate) latestUpdate = upd;
      const cr = th.createdAt ?? "";
      if (cr > latestCreated) latestCreated = cr;
      if (!hasNeedsYou && isThreadNeedsYou(th, needsYouThreadIds)) {
        hasNeedsYou = true;
      }
    }
    groupMeta.set(g.repo.id, { latestUpdate, latestCreated, hasNeedsYou });
  }

  const sortedRepoGroups = [...filteredRepoGroups].sort((a, b) => {
    const pa = pinnedRepoIndex.get(a.repo.id);
    const pb = pinnedRepoIndex.get(b.repo.id);
    if (pa !== undefined && pb !== undefined) return pa - pb;
    if (pa !== undefined) return -1;
    if (pb !== undefined) return 1;

    const maMeta = groupMeta.get(a.repo.id);
    const mbMeta = groupMeta.get(b.repo.id);
    switch (options.sortBy) {
      case "recent": {
        const cmp = (mbMeta?.latestUpdate ?? "").localeCompare(
          maMeta?.latestUpdate ?? "",
        );
        if (cmp !== 0) return cmp;
        break;
      }
      case "created": {
        const cmp = (mbMeta?.latestCreated ?? "").localeCompare(
          maMeta?.latestCreated ?? "",
        );
        if (cmp !== 0) return cmp;
        break;
      }
      case "name": {
        const cmp = a.repo.name.localeCompare(b.repo.name, undefined, {
          sensitivity: "base",
          numeric: true,
        });
        if (cmp !== 0) return cmp;
        break;
      }
      case "needs_you": {
        const na = maMeta?.hasNeedsYou ? 0 : 1;
        const nb = mbMeta?.hasNeedsYou ? 0 : 1;
        if (na !== nb) return na - nb;
        const cmp = (mbMeta?.latestUpdate ?? "").localeCompare(
          maMeta?.latestUpdate ?? "",
        );
        if (cmp !== 0) return cmp;
        break;
      }
      case "manual": {
        const ma = manualRepoIndex.get(a.repo.id);
        const mb = manualRepoIndex.get(b.repo.id);
        if (ma !== undefined && mb !== undefined) return ma - mb;
        if (ma !== undefined) return -1;
        if (mb !== undefined) return 1;
        break;
      }
      default:
        break;
    }
    return (
      (originalRepoIndex.get(a.repo.id) ?? 0) -
      (originalRepoIndex.get(b.repo.id) ?? 0)
    );
  });

  // Step 4: Shape sections per `groupBy`
  let sections: Array<SidebarSectionGroup<R, W, T>> = [];

  if (options.groupBy === "project" || options.groupBy === "repo") {
    sections = sortedRepoGroups.map((g) => ({
      id: g.repo.id,
      kind: options.groupBy === "repo" ? "repo" : "project",
      label: g.repo.name,
      repo: g.repo,
      worktrees: g.worktrees,
      threads: g.threads,
      pinned: g.pinned,
    }));
  } else if (options.groupBy === "environment") {
    const envBuckets = new Map<string, { wts: W[]; threads: T[] }>();
    for (const th of allMatchedThreads) {
      const wt = wtById.get(th.worktreeId);
      const envId = wt?.targetId || "local";
      const bucket = envBuckets.get(envId) ?? { wts: [], threads: [] };
      if (wt && !bucket.wts.some((w) => w.id === wt.id)) bucket.wts.push(wt);
      bucket.threads.push(th);
      envBuckets.set(envId, bucket);
    }
    const orderedEnvIds = [...envBuckets.keys()].sort((a, b) => {
      if (a === "local") return -1;
      if (b === "local") return 1;
      return a.localeCompare(b);
    });
    sections = orderedEnvIds.map((envId) => {
      const bucket = envBuckets.get(envId)!;
      return {
        id: `env:${envId}`,
        kind: "environment",
        label: environmentLabel(envId),
        worktrees: bucket.wts,
        threads: [...bucket.threads].sort((a, b) =>
          compareThreads(
            a,
            b,
            options.sortBy,
            pinnedThreadIndex,
            needsYouThreadIds,
            originalThreadIndex,
            manualThreadIndex,
          ),
        ),
      };
    });
  } else if (options.groupBy === "status") {
    const order: Array<"needs_you" | "working" | "idle" | "error"> = [
      "needs_you",
      "working",
      "idle",
      "error",
    ];
    for (const key of order) {
      const bucketThreads = allMatchedThreads
        .filter((th) => classifyThreadStatusBucket(th, needsYouThreadIds) === key)
        .sort((a, b) =>
          compareThreads(
            a,
            b,
            options.sortBy,
            pinnedThreadIndex,
            needsYouThreadIds,
            originalThreadIndex,
            manualThreadIndex,
          ),
        );
      if (bucketThreads.length === 0) continue;
      sections.push({
        id: `status:${key}`,
        kind: "status",
        statusKey: key,
        label: statusLabel(key),
        worktrees: [],
        threads: bucketThreads,
      });
    }
  } else {
    // "none" — flat thread list
    const flatThreads = [...allMatchedThreads].sort((a, b) =>
      compareThreads(
        a,
        b,
        options.sortBy,
        pinnedThreadIndex,
        needsYouThreadIds,
        originalThreadIndex,
        manualThreadIndex,
      ),
    );
    if (flatThreads.length > 0) {
      const firstWt = wtById.get(flatThreads[0].worktreeId);
      const firstRepo = firstWt ? repoById.get(firstWt.repoId) : undefined;
      sections = [
        {
          id: "flat",
          kind: "flat",
          label: "",
          repo: firstRepo,
          worktrees: [...worktrees],
          threads: flatThreads,
        },
      ];
    }
  }

  return {
    pinnedThreads,
    sections,
    archivedRepos: [],
    archivedThreads: [],
    totalVisibleThreads: allMatchedThreads.length,
  };
}
