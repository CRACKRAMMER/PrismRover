import { it, expect } from "vitest";
import type { RacingComparison, RacingHunk } from "@prism-rover/protocol";
import {
  canApply,
  chooseHunks,
  currentScore,
  fullSelection,
  groupsByFile,
  recommendedFiles,
  rankingCurrent,
  recoveryReason,
  toggleIds,
} from "./delivery.logic";
const h = (id: string): RacingHunk => ({
  id,
  kind: "edit",
  path: "docs",
  line: 1,
  removed: "a",
  inserted: "b",
  additions: 1,
  deletions: 1,
});
const a = {
  worktreeId: "a",
  revision: "a1",
  head: "0",
  hunks: [h("a1"), h("a2")],
  skipped: 0,
  verification: null,
};
const b = { ...a, worktreeId: "b", hunks: [h("b1")] };
const review: RacingComparison = {
  sourceId: "source",
  head: "0",
  results: [a, b],
  unavailable: ["idle"],
  last: null,
};
it("treats null and missing scores as unscored and keeps an exact, verified zero", () => {
  const live = { ...a, verification: true, verificationReportId: "verified" };
  const score = { judgeScore: 0, judgeReportId: "verified" };
  expect(currentScore(score, live)).toBe(0);
  expect(currentScore({ ...score, judgeScore: null }, live)).toBeNull();
  expect(currentScore({}, live)).toBeNull();
  expect(currentScore(score, undefined)).toBeNull();
  expect(currentScore(score, { ...live, skipped: 1 })).toBeNull();
  expect(
    currentScore(score, { ...live, verificationReportId: "later" }),
  ).toBeNull();
  const stale = { ...live, verificationStale: true };
  expect(currentScore(score, stale)).toBeNull();
  expect(fullSelection(stale)).toEqual([]);
  expect(
    chooseHunks("race", "target", { ...review, results: [stale] }, ["a1"]),
  ).toBeNull();
});

it("selects only tracked paths by default and keeps untracked files opt-in", () => {
  const file = { path: "a", tracked: true, deleted: true, bytes: 0 };
  expect(
    recommendedFiles({
      sourceId: "",
      head: "a",
      branch: "",
      stamp: "",
      paths: [file, { ...file, path: "b", tracked: false }],
      skipped: 2,
    }),
  ).toEqual(["a"]);
});
it("toggles partial groups and preserves both candidate identities", () => {
  expect(groupsByFile(a.hunks)).toEqual([["docs", a.hunks]]);
  expect(toggleIds(["a1", "b1"], fullSelection(a))).toEqual(["a1", "b1", "a2"]);
  expect(toggleIds(["a1", "b1", "a2"], fullSelection(a))).toEqual(["b1"]);
  expect(chooseHunks("race", "source", review, ["a2", "b1"])?.choices).toEqual([
    { worktreeId: "a", hunks: ["a2"] },
    { worktreeId: "b", hunks: ["b1"] },
  ]);
});
it("refuses stale/failed selections, self targets and conflict previews", () => {
  expect(fullSelection({ ...a, skipped: 1 })).toEqual([]);
  for (const target of ["a", "b", "idle", ""])
    expect(chooseHunks("race", target, review, ["a1"])).toBeNull();
  for (const list of [["unknown"], ["a1", "a1"], [], ["a1", "b1"]])
    expect(
      chooseHunks(
        "race",
        "source",
        { ...review, results: [a, { ...b, verification: false }] },
        list,
      ),
    ).toBeNull();
  const selection = chooseHunks("race", "source", review, ["a1"])!;
  const plan = {
    targetId: "source",
    targetBranch: "main",
    revision: "123",
    previewId: "preview",
    expiresAt: 600,
    validation: { status: "structural" as const, checks: [] },
    hunks: a.hunks,
    conflicts: [],
    checks: [],
  };
  expect(canApply(plan, selection)).toBe(true);
  expect(
    canApply(
      { ...plan, validation: { status: "failed", checks: [] } },
      selection,
    ),
  ).toBe(false);
  for (const changed of [
    { targetId: "new" },
    { hunks: [] },
    { revision: "" },
    { previewId: "" },
    { conflicts: ["x"] },
  ])
    expect(canApply({ ...plan, ...changed }, selection)).toBe(false);
});

it("withdraws ranking if any scored candidate changes or another becomes eligible", () => {
  const scored = { worktreeId: "a", judgeScore: 96, judgeReportId: "A" };
  const unscored = { worktreeId: "b" };
  const liveA = { ...a, verification: true, verificationReportId: "A" };
  const liveB = { ...b, verification: true, verificationReportId: "B" };
  const baseline = { ...review, unavailable: [], results: [liveA, b] };
  expect(rankingCurrent([scored, unscored], baseline)).toBe(true);
  const more = { ...baseline, results: [liveA, liveB] };
  expect(rankingCurrent([scored, unscored], more)).toBe(false);
  const both = [scored, { ...unscored, judgeScore: 72, judgeReportId: "B" }];
  expect(rankingCurrent(both, more)).toBe(true);
  expect(
    rankingCurrent(both, {
      ...more,
      results: [liveA, { ...liveB, verificationReportId: "C" }],
    }),
  ).toBe(false);
  expect(rankingCurrent(both, { ...more, unavailable: ["b"] })).toBe(false);
});

it("distinguishes a changed checkout, index and old receipts before recovery", () => {
  expect(recoveryReason("legacy", true)).toContain("旧回执");
  expect(recoveryReason("checkout", false)).toContain("branch");
  expect(recoveryReason("head", true)).toContain("提交");
  expect(recoveryReason("index", true)).toContain("暂存");
  expect(recoveryReason("protected", false)).toContain("protected");
  expect(recoveryReason("unavailable", false)).toContain("verify");
});
