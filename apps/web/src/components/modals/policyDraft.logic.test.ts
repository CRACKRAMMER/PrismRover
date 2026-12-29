import { expect, it } from "vitest";
import { policyDraft, policyPatch } from "./policyDraft.logic";
import { interfacePreferences } from "@/store/interfacePreferences.logic";

const base = {
  revision: "one",
  allowCommands: ["git status"],
  denyCommands: ["stop"],
  protectedPaths: ["cred"],
  secretScanEnabled: true,
  maxAutoFixRetries: 1,
  dailyBudgetUsd: 4,
  pauseOnBudgetExceeded: true,
};
const draft = policyDraft(base);
it("requires deliberate confirmation for every relaxed rule and increased spend", () => {
  expect(policyPatch(base, draft).weaker).toBe(false);
  for (const change of [
    { allow: "git status\ncargo test" },
    { deny: "" },
    { protected: "" },
    { desktop: true },
    { scan: false },
  ])
    expect(policyPatch(base, { ...draft, ...change }).weaker).toBe(true);
  for (const change of [{ budget: "0" }, { budget: "5" }, { pause: false }])
    expect(policyPatch(base, { ...draft, ...change }).changesLimit).toBe(true);
  expect(
    policyPatch(base, { ...draft, compaction: "dest", judge: "dest" }).changedDestinations,
  ).toEqual(["dest"]);
});
it("keeps the edited revision and rejects missing, negative or nonfinite amounts", () => {
  for (const budget of ["", " ", "-0.01", "Infinity", "1e999"])
    expect(policyPatch(base, { ...draft, budget }).valid).toBe(false);
  expect(
    policyPatch(base, { ...draft, budget: "0.25", deny: " first \r\n\n second " }).rules,
  ).toMatchObject({ revision: "one", dailyBudgetUsd: 0.25, denyCommands: ["first", "second"] });
});
it("allows a conservative default and never migrates full access from preferences", () => {
  expect(interfacePreferences({ defaultPolicy: "request_review" }).defaultPolicy).toBe(
    "request_review",
  );
  expect(interfacePreferences({ defaultPolicy: "turbo" }).defaultPolicy).toBe("auto");
});
