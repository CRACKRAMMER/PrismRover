import { expect, it } from "vitest";
import type { Schedule, ScheduleDestination, Desk, Thread, Worktree } from "@prism-rover/protocol";
import {
  acceptsSchedule,
  destinationHost,
  lastScheduleTime,
  localScheduleTime,
  manualAction,
  matchesScheduleDestination,
  runLabel,
  scheduleProblem,
  scheduleSources,
  scheduleStatus,
  scheduleTarget,
  scheduleWrite,
} from "./schedule.logic";
const job: Schedule = {
  id: "j",
  name: "Notes",
  threadId: "th",
  text: "Read",
  mode: "session",
  every: "once",
  next: 100,
  enabled: false,
  targetStatus: "bound",
  catchUp: false,
  history: [{ at: 9200, result: "skipped_missed", nominalAt: 100 }],
};
it("recognizes one-off missed and late runs by nominal time and allows a single catch-up", () => {
  expect(scheduleStatus(job, true)).toContain("跳过");
  expect(manualAction(job, 9300)).toBe("missed");
  const caught = {
    ...job,
    history: [{ at: 9300, nominalAt: 100, manual: true, result: "accepted" }],
  };
  expect(scheduleStatus(caught, false)).toBe("Accepted");
  expect(manualAction(caught, 9400)).toBeUndefined();
  expect(manualAction({ ...job, targetStatus: "requiresBinding" }, 9400)).toBeUndefined();
  expect(manualAction({ ...job, running: true }, 9400)).toBeUndefined();
});
it("never shows a queued request as completed or prints legacy host errors", () => {
  expect(runLabel("queued", true)).toBe("已排队");
  expect(runLabel("requires_binding: private path", false)).toBe("Review target");
  expect(runLabel("dispatch_error: private path", true)).not.toContain("private");
  expect(manualAction({ ...job, next: 9999, enabled: true }, 9400)).toBe("run");
  expect(scheduleStatus({ ...job, history: [{ at: 300, result: "" }] }, false)).toBe("Paused");
});

const source = {
  id: "s",
  worktreeId: "tree",
  repoId: "repo",
  provider: "api",
  model: "known",
  profileId: "p",
  policy: "auto",
} as Thread;
const tree = { id: "tree", repoId: "repo", branch: "main", status: "ready", createdAt: "v1" } as Worktree;

it("keeps schedule confirmation locked until preview and visible revisions agree", () => {
  const preview: ScheduleDestination = {
    threadId: source.id,
    repoId: source.repoId,
    worktreeId: tree.id,
    branch: tree.branch,
    createdAt: tree.createdAt,
    provider: source.provider,
    profileId: "p",
    profileRevision: "v2",
    instanceId: "",
    instanceRevision: "",
    model: source.model,
    reasoningEffort: "",
    policy: source.policy,
  };
  const matches = (view?: ScheduleDestination, revision?: string) =>
    matchesScheduleDestination(view, source, tree, revision, undefined);
  expect(matches(preview, "v2")).toBe(true);
  expect(matches(undefined, "v2")).toBe(false);
  expect(matches(preview)).toBe(false);
  expect(matches(preview, "v1")).toBe(false);
  expect(matches({ ...preview, profileRevision: "" })).toBe(false);
  for (const field of Object.keys(preview)) {
    expect(matches({ ...preview, [field]: "other" }, "v2")).toBe(false);
  }
  const cli = { ...source, provider: "codex", profileId: "", instanceId: "office" } as Thread;
  const cliView = {
    ...preview,
    provider: "codex",
    profileId: "",
    profileRevision: "",
    instanceId: "office",
    instanceRevision: "v2",
  };
  expect(matchesScheduleDestination(cliView, cli, tree, undefined, "v1")).toBe(false);
  expect(matchesScheduleDestination(cliView, cli, tree, undefined, "v2")).toBe(true);
  expect(matchesScheduleDestination(cliView, cli, tree, undefined, undefined)).toBe(false);
});
const desk = { jobs: [], sessions: {}, version: 33 } as unknown as Desk;
const review = "a".repeat(64);
const draft = {
  ...job,
  receiverHash: review,
  id: "job_new",
  threadId: "s",
  target: scheduleTarget(source, tree),
};
it("new definitions cannot inherit history and bind exactly the visible source", () => {
  expect(acceptsSchedule(draft)).toBe(true);
  expect(acceptsSchedule({ ...draft, revision: -1 })).toBe(false);
  expect(acceptsSchedule({ ...draft, id: "", revision: 0 })).toBe(false);
  expect(acceptsSchedule({ ...draft, next: 1e28 })).toBe(false);
  expect(acceptsSchedule({ ...draft, every: "monthly" })).toBe(false);
  expect(localScheduleTime(lastScheduleTime + 1)).toBe("");
  expect(localScheduleTime(60)).toHaveLength(16);
  const request = scheduleWrite(draft, source);
  expect(request.id).toBe("");
  expect(request.receiverHash).toBe(review);
  expect(request.job).toMatchObject({
    id: draft.id,
    provider: "api",
    profileId: "p",
    model: "known",
    worktreeId: "tree",
  });
  expect(request.job).not.toHaveProperty("history");
  expect(request.job).not.toHaveProperty("target");
  expect(request.job).not.toHaveProperty("running");
  const update = scheduleWrite({ ...draft, revision: 8 }, source);
  expect(update).toMatchObject({ id: draft.id, expectedRevision: 8 });
});
it("requires an active independent source and review after an endpoint or checkout change", () => {
  const blocked = [
    { provider: "agy" },
    { policy: "turbo" },
    { worktreeId: "b" },
    { repoId: "b" },
    { sideChatParentId: "parent" },
    { roleId: "delegate:one" },
    { roleId: "consult:two" },
    { lifecycle: "archiving" },
    { profileId: "" },
  ].map((changes) => ({ ...source, ...changes }) as Thread);
  expect(scheduleSources([source, ...blocked], [tree], desk)).toEqual([source]);
  expect(
    scheduleSources([source], [tree], {
      ...desk,
      sessions: { s: { state: "trash", queue: [], paused: false } },
    }),
  ).toEqual([]);
  expect(scheduleProblem(draft, desk, source, tree, 50, review)).toBeUndefined();
  for (const change of [
    { provider: "codex" },
    { model: "other" },
    { profileId: "rotated" },
    { policy: "request_review" as const },
  ])
    expect(scheduleProblem(draft, desk, { ...source, ...change }, tree, 50, review)).toBe(
      "changed",
    );
  expect(scheduleProblem(draft, desk, source, { ...tree, branch: "dev" }, 50, review)).toBe(
    "changed",
  );
  expect(scheduleProblem({ ...draft, revision: 42 }, desk, source, tree, 50, review)).toBe("stale");
  expect(scheduleProblem(draft, desk, source, tree, 101, review)).toBe("time");
  expect(
    scheduleProblem({ ...draft, text: "测".repeat(16001) }, desk, source, tree, 50, review),
  ).toBe("size");
});

it("keeps invalid, obsolete or unavailable schedule previews from authorizing a save", () => {
  expect(scheduleProblem(draft, desk, source, tree, 50, undefined)).toBe("checking");
  expect(scheduleProblem(draft, desk, source, tree, 50, "")).toBe("unavailable");
  expect(scheduleProblem(draft, desk, source, tree, 50, "f".repeat(64))).toBe("changed");
  expect(
    scheduleProblem({ ...draft, receiverHash: undefined }, desk, source, tree, 50, review),
  ).toBe("changed");
  expect(acceptsSchedule({ ...draft, receiverHash: "broken" })).toBe(false);
  expect(destinationHost("https://user:pass@example.test:9090/service?api_key=private")).toBe(
    "example.test:9090",
  );
  expect(destinationHost("file:///hidden")).toBe("");
  expect(destinationHost("not an endpoint")).toBe("");
});
