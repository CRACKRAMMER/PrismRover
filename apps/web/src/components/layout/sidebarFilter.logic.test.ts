import { describe, expect, it } from "vitest";
import {
  applyManualReorder,
  buildSidebarViewModel,
  countActiveSidebarFilters,
  filterSidebarProjects,
  isThreadUnread,
  type SidebarViewOptions,
} from "./sidebarFilter.logic";

describe("sidebarFilter.logic", () => {
  const repos = [
    { id: "r1", name: "PrismRover", path: "/code/PrismRover" },
    { id: "r2", name: "Citadel", path: "/code/Citadel" },
    { id: "r3", name: "Alpha", path: "/code/Alpha" },
  ];
  const worktrees = [
    { id: "w1", repoId: "r1", branch: "main", targetId: "local" },
    { id: "w2", repoId: "r2", branch: "feat/auth", targetId: "ssh-prod" },
    { id: "w3", repoId: "r3", branch: "fix/scroll", targetId: "local" },
  ];
  const threads = [
    {
      id: "t1",
      repoId: "r1",
      worktreeId: "w1",
      title: "YouTube browser bug",
      provider: "codex",
      status: "idle",
      turnCount: 2,
      createdAt: "2026-12-20T10:00:00Z",
      updatedAt: "2026-12-22T10:00:00Z",
    },
    {
      id: "t2",
      repoId: "r1",
      worktreeId: "w1",
      title: "Sidebar density",
      provider: "claude_code",
      status: "working",
      turnCount: 1,
      createdAt: "2026-12-21T10:00:00Z",
      updatedAt: "2026-12-24T08:00:00Z",
    },
    {
      id: "t3",
      repoId: "r2",
      worktreeId: "w2",
      title: "OAuth refresh",
      provider: "api",
      status: "blocked",
      turnCount: 3,
      createdAt: "2026-12-23T10:00:00Z",
      updatedAt: "2026-12-24T09:00:00Z",
    },
    {
      id: "t4",
      repoId: "r3",
      worktreeId: "w3",
      title: "Scroll snap fix",
      provider: "codex",
      status: "error",
      turnCount: 1,
      createdAt: "2026-12-19T10:00:00Z",
      updatedAt: "2026-12-21T10:00:00Z",
    },
    { id: "rover_main", worktreeId: "w1", title: "Rover" },
  ];

  const baseOpts: SidebarViewOptions = {
    groupBy: "project",
    sortBy: "manual",
    archivedOnly: false,
    statusFilter: "all",
    providerFilter: "all",
    unreadOnly: false,
    autoPin: false,
  };

  it("done is a separate filter and never hides an approval or running state", () => {
    const marked=threads.map(t=>({...t, markedDone:t.id==="t1"}));
    const ids=(statusFilter: SidebarViewOptions["statusFilter"])=>buildSidebarViewModel({
      repos, worktrees, threads:marked, query:"",
      options:{...baseOpts,statusFilter}, pinnedRepoIds:[], pinnedThreadIds:[],
      needsYouThreadIds:new Set(["t1"]),unreadThreadIds:new Set<string>(),
    }).sections.flatMap(g=>g.threads.map(t=>t.id));
    expect(ids("done")).toEqual(["t1"]);
    expect(ids("needs_you")).toContain("t1");
    expect(ids("all")).toContain("t1");
  });

  it("returns all repos and excludes rover_main when query is empty", () => {
    const res = filterSidebarProjects(repos, worktrees, threads, "");
    expect(res).toHaveLength(3);
    expect(res[0].threads.map((t) => t.id)).toEqual(["t1", "t2"]);
    expect(res[1].threads.map((t) => t.id)).toEqual(["t3"]);
  });

  it("keeps all threads of a repo when the repo name or branch matches", () => {
    const res = filterSidebarProjects(repos, worktrees, threads, "prismrover");
    expect(res).toHaveLength(1);
    expect(res[0].repo.id).toBe("r1");
    expect(res[0].threads.map((t) => t.id)).toEqual(["t1", "t2"]);
  });

  it("filters down to matching threads across repos", () => {
    const res = filterSidebarProjects(repos, worktrees, threads, "youtube");
    expect(res).toHaveLength(1);
    expect(res[0].threads.map((t) => t.id)).toEqual(["t1"]);

    const res2 = filterSidebarProjects(repos, worktrees, threads, "oauth");
    expect(res2).toHaveLength(1);
    expect(res2[0].repo.id).toBe("r2");
    expect(res2[0].threads.map((t) => t.id)).toEqual(["t3"]);
  });

  it("pins projects to the top and surfaces manual + auto-pinned threads", () => {
    const vm = buildSidebarViewModel({
      repos,
      worktrees,
      threads,
      query: "",
      options: { ...baseOpts, autoPin: true },
      pinnedRepoIds: ["r3"],
      pinnedThreadIds: ["t1"],
      needsYouThreadIds: new Set(["t3"]),
      unreadThreadIds: new Set(),
    });
    // Pinned repo r3 floats to first slot
    expect(vm.sections.map((s) => s.id)).toEqual(["r3", "r1", "r2"]);
    expect(vm.sections[0].pinned).toBe(true);
    // Manual pin t1 comes first, then auto-pinned working (t2) & needs-you (t3)
    expect(vm.pinnedThreads.map((p) => [p.thread.id, p.autoPinned])).toEqual([
      ["t1", false],
      ["t2", true],
      ["t3", true],
    ]);
  });

  it("supports Group By environment, status, repo, and none", () => {
    const byEnv = buildSidebarViewModel({
      repos,
      worktrees,
      threads,
      query: "",
      options: { ...baseOpts, groupBy: "environment" },
      pinnedRepoIds: [],
      pinnedThreadIds: [],
      needsYouThreadIds: new Set(["t3"]),
      unreadThreadIds: new Set(),
    });
    expect(byEnv.sections.map((s) => s.id)).toEqual(["env:local", "env:ssh-prod"]);
    expect(byEnv.sections[0].threads.map((t) => t.id)).toEqual(["t1", "t2", "t4"]);

    const byStatus = buildSidebarViewModel({
      repos,
      worktrees,
      threads,
      query: "",
      options: { ...baseOpts, groupBy: "status" },
      pinnedRepoIds: [],
      pinnedThreadIds: [],
      needsYouThreadIds: new Set(["t3"]),
      unreadThreadIds: new Set(),
    });
    expect(byStatus.sections.map((s) => s.statusKey)).toEqual([
      "needs_you",
      "working",
      "idle",
      "error",
    ]);

    const flat = buildSidebarViewModel({
      repos,
      worktrees,
      threads,
      query: "",
      options: { ...baseOpts, groupBy: "none", sortBy: "recent" },
      pinnedRepoIds: [],
      pinnedThreadIds: [],
      needsYouThreadIds: new Set(["t3"]),
      unreadThreadIds: new Set(),
    });
    expect(flat.sections).toHaveLength(1);
    expect(flat.sections[0].kind).toBe("flat");
    expect(flat.sections[0].threads.map((t) => t.id)).toEqual([
      "t3",
      "t2",
      "t1",
      "t4",
    ]);
  });

  it("sorts by name, created, and needs_you, and applies status/provider/unread/archivedOnly filters", () => {
    const byName = buildSidebarViewModel({
      repos,
      worktrees,
      threads,
      query: "",
      options: { ...baseOpts, sortBy: "name" },
      pinnedRepoIds: [],
      pinnedThreadIds: [],
      needsYouThreadIds: new Set(),
      unreadThreadIds: new Set(),
    });
    expect(byName.sections.map((s) => s.label)).toEqual([
      "Alpha",
      "Citadel",
      "PrismRover",
    ]);

    const filtered = buildSidebarViewModel({
      repos,
      worktrees,
      threads,
      query: "",
      options: {
        ...baseOpts,
        statusFilter: "needs_you",
        providerFilter: "api",
        unreadOnly: true,
      },
      pinnedRepoIds: [],
      pinnedThreadIds: [],
      needsYouThreadIds: new Set(["t3"]),
      unreadThreadIds: new Set(["t3"]),
    });
    expect(filtered.sections).toHaveLength(1);
    expect(filtered.sections[0].threads.map((t) => t.id)).toEqual(["t3"]);
    expect(
      countActiveSidebarFilters({
        statusFilter: "needs_you",
        providerFilter: "api",
        unreadOnly: true,
        archivedOnly: false,
      }),
    ).toBe(3);

    const archivedOnly = buildSidebarViewModel({
      repos,
      archivedRepos: [{ id: "r_old", name: "OldApp", path: "/code/OldApp" }],
      worktrees,
      threads,
      hiddenThreads: [
        {
          id: "t_arch",
          repoId: "r1",
          worktreeId: "w1",
          title: "Archived session",
          provider: "codex",
          status: "idle",
          turnCount: 1,
          createdAt: "2026-12-18T10:00:00Z",
          updatedAt: "2026-12-18T10:00:00Z",
        },
      ],
      query: "",
      options: { ...baseOpts, archivedOnly: true },
      pinnedRepoIds: [],
      pinnedThreadIds: [],
      needsYouThreadIds: new Set(),
      unreadThreadIds: new Set(),
    });
    expect(archivedOnly.archivedRepos.map((r) => r.id)).toEqual(["r_old"]);
    expect(archivedOnly.archivedThreads.map((t) => t.id)).toEqual(["t_arch"]);
  });

  it("computes unread status accurately against readAt timestamp and active thread", () => {
    expect(isThreadUnread(threads[0], undefined, "t2")).toBe(true);
    expect(isThreadUnread(threads[0], undefined, "t1")).toBe(false);
    expect(isThreadUnread(threads[0], "2026-12-22T10:00:00Z", "t2")).toBe(false);
    expect(isThreadUnread(threads[0], "2026-12-21T00:00:00Z", "t2")).toBe(true);
  });

  it("reorders repos and threads deterministically in manual sort mode while keeping pins first", () => {
    expect(applyManualReorder(["r1"], ["r1", "r2", "r3"], "r3", "r1")).toEqual([
      "r3",
      "r1",
      "r2",
    ]);
    expect(applyManualReorder(["r1", "r2"], ["r1", "r2"], "r1", "r1")).toEqual([
      "r1",
      "r2",
    ]);

    const vm = buildSidebarViewModel({
      repos,
      worktrees,
      threads,
      query: "",
      options: { ...baseOpts, sortBy: "manual" },
      pinnedRepoIds: ["r2"],
      pinnedThreadIds: [],
      manualRepoOrder: ["r3", "r1", "r2"],
      manualThreadOrder: ["t2", "t1"],
      needsYouThreadIds: new Set(),
      unreadThreadIds: new Set(),
    });
    // Pinned repo r2 stays first; unpinned follow manualRepoOrder (r3 before r1).
    expect(vm.sections.map((s) => s.id)).toEqual(["r2", "r3", "r1"]);
    // Inside r1, t2 appears before t1 per manualThreadOrder.
    expect(vm.sections[2].threads.map((t) => t.id)).toEqual(["t2", "t1"]);
  });
});
