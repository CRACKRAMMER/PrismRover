import { expect, it } from "vitest";
import type {
  Repository,
  Worktree,
  Thread,
  PtySession,
  PortForward,
} from "@prism-rover/protocol";
import { busyProject, markProject, projectList } from "./projects";

const repo = { id: "project" } as Repository;
const tree = { id: "main", repoId: repo.id, status: "ready" } as Worktree;
const session = {
  id: "session",
  worktreeId: tree.id,
  repoId: repo.id,
  status: "idle",
} as Thread;
const pty = {
  id: "terminal",
  worktreeId: tree.id,
  status: "running",
} as PtySession;
const activity = {
  worktrees: [tree],
  threads: [session],
  ptySessions: [],
  portForwards: [],
};

it("keeps hidden projects out of worktree and conversation lists only on this device and host", () => {
  for (const state of ["removed", "archived"] as const) {
    markProject("local", repo.id, state);
    const local = projectList("local", [repo], activity);
    expect(local.repos).toEqual([]);
    expect(local.worktrees).toEqual([]);
    expect(local.threads).toEqual([]);
    expect(local.archivedProjects).toEqual(state === "archived" ? [repo] : []);
    expect(local.removedProjects).toEqual(state === "removed" ? [repo] : []);
    expect(projectList("remote", [repo], activity).threads).toEqual([session]);
    markProject("local", repo.id);
    expect(projectList("local", [repo], activity).threads).toEqual([session]);
  }
});

it("reveals work resumed on another client and protects terminals, approvals and forwards", () => {
  expect(
    busyProject(repo.id, {
      ...activity,
      ptySessions: [{ ...pty, internalMirror: true }],
    }),
  ).toBe(false);
  for (const running of [
    { ...activity, threads: [{ ...session, status: "working" as const }] },
    { ...activity, threads: [{ ...session, status: "blocked" as const }] },
    { ...activity, ptySessions: [pty] },
    {
      ...activity,
      portForwards: [{ worktreeId: tree.id, status: "active" } as PortForward],
    },
  ]) {
    markProject("host", repo.id, "archived");
    expect(projectList("host", [repo], running).repos).toEqual([repo]);
    expect(projectList("host", [repo], activity).repos).toEqual([repo]);
  }
});

it("does not move project-bound bots into the virtual workspace when their tree is removed", () => {
  const global = {...session, id:"bot", repoId:"", worktreeId:"wt_rover_main", roleId:"bot:one"};
  const orphan = {...session, id:"orphan", worktreeId:"missing", roleId:"bot:two"};
  expect(projectList("another", [repo], {...activity,threads:[global,orphan]}).threads).toEqual([global]);
});
