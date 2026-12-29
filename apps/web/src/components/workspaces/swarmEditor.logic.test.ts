import { describe, expect, it } from "vitest";
import type { RacingSnapshot, Worktree } from "@prism-rover/protocol";
import {
  isTeamDraft,
  prepareSwarm,
  teamIssue,
  worker,
  type Person,
  type TeamDraft,
} from "./swarmEditor.logic";

const lead: Person = {
  name: "lead",
  role: "Coordinator",
  provider: "api",
  profileId: "api",
  profileRevision: "first",
  policy: "request_review",
  workspaceMode: "inherit",
};
const member = worker(lead, [], true, false);
const draft: TeamDraft = {
  title: "Review",
  goal: "Compare the approaches",
  baseWorktreeId: "main",
  coordinator: lead,
  members: [member],
  tokens: "5000",
  turns: "1",
};
const tree: Worktree = {
  id: "main",
  repoId: "repo",
  targetId: "local",
  status: "ready",
  branch: "main",
  name: "main",
  baseBranch: "",
  path: "fixture",
  isMain: true,
  ahead: 0,
  behind: 0,
  additions: 0,
  deletions: 0,
  createdAt: "",
};
const origin: RacingSnapshot = {
  sourceId: "main",
  stamp: "snapshot",
  head: "head",
  branch: "main",
  paths: [{ path: "file", tracked: true, deleted: false, bytes: 1 }],
  skipped: 0,
};
const profiles = [{ id: "api", updatedAt: "first" }];
describe("team launch preview", () => {
  it("validates API revisions, including restored member drafts and the lead", () => {
    expect(isTeamDraft(draft)).toBe(true);
    expect(isTeamDraft({ ...draft, members: [{ ...member, profileRevision: 10 }] })).toBe(false);
    expect(teamIssue(draft, tree, ["api"], profiles, false)).toBeUndefined();
    expect(
      teamIssue(
        { ...draft, members: [{ ...member, profileRevision: "stale" }] },
        tree,
        ["api"],
        profiles,
        false,
      ),
    ).toMatch(/worker-1.*changed/);
    expect(teamIssue(draft, tree, ["api"], [{ id: "api", updatedAt: "second" }], false)).toMatch(
      /lead.*changed/,
    );
    const payload = prepareSwarm(draft, tree, origin, ["file"]);
    expect(payload?.coordinator?.profileRevision).toBe("first");
    expect(payload?.members?.[0].profileRevision).toBe("first");
    expect(payload).toMatchObject({
      repoId: "repo",
      snapshotStamp: "snapshot",
      includePaths: ["file"],
      startCoordinator: true,
    });
  });
  it("never silently widens the reviewed selection or transfers an API target to a CLI", () => {
    for (const paths of [["file", "file"], ["omitted"]]) {
      expect(prepareSwarm(draft, tree, origin, paths)).toBeUndefined();
    }
    expect(prepareSwarm(draft, tree, { ...origin, sourceId: "other" }, [])).toBeUndefined();
    const cli = { ...lead, provider: "codex" };
    const payload = prepareSwarm(
      { ...draft, coordinator: cli, members: [worker(cli, [], false, false)] },
      tree,
      origin,
      ["file"],
    );
    expect(payload?.includePaths).toEqual([]);
    expect(payload?.members?.[0].profileId).toBeUndefined();
    expect(payload?.coordinator?.profileRevision).toBeUndefined();
  });
  it("requires a turn for each initial dispatch and rejects impossible isolated copies", () => {
    expect(
      teamIssue(
        { ...draft, members: [{ ...member, brief: "Review" }] },
        tree,
        ["api"],
        profiles,
        false,
      ),
    ).toMatch(/turn budget/);
    expect(teamIssue(draft, { ...tree, kind: "folder" }, ["api"], profiles, false)).toMatch(
      /folder/,
    );
    expect(worker(lead, [{ ...member, name: "worker-2" }], true, true).name).toBe("worker-3");
  });
});
