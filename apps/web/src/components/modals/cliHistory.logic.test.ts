import { expect, it } from "vitest";
import { importDestinations } from "./cliHistory.logic";

it("names only ready local targets and disambiguates identical project/branch pairs", () => {
  const a = {
    id: "a",
    repoId: "1",
    name: "main",
    path: "/x/shop",
    branch: "main",
    targetId: "local",
    status: "ready" as const,
  };
  const b = { ...a, id: "b", repoId: "2", path: "/y/shop" };
  const repos = ["1", "2"].map((id) => ({ id, name: "Shop" }));
  expect(
    importDestinations(repos, [
      a,
      { ...b, targetId: "ssh" },
      { ...b, repoId: "missing" },
    ]).map((o) => o.label),
  ).toEqual(["Shop · main"]);
  expect(importDestinations(repos, [a, b]).map((o) => o.label)).toEqual([
    "Shop · main · /x/shop",
    "Shop · main · /y/shop",
  ]);
});
