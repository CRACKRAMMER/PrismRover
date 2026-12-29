import { expect, it } from "vitest";
import { sidebarPreferences } from "./sidebarPrefs.logic";

it("loads a visible sidebar for missing, corrupt or obsolete preferences", () => {
  for (const bytes of [null, "{", "null", "[]", '"old"']) {
    expect(sidebarPreferences(bytes)).toMatchObject({
      archivedOnly: false,
      unreadOnly: false,
      statusFilter: "all",
      providerFilter: "all",
      groupBy: "project",
      sortBy: "manual",
      subtitle: "none",
      showDiffStats: true,
    });
  }
});

it("keeps intact fields and other hosts without restoring arbitrary state", () => {
  const date = "2025-12-01T00:00:00.000Z";
  const prefs = sidebarPreferences(
    JSON.stringify({
      archivedOnly: "false",
      unreadOnly: true,
      showDiffStats: false,
      groupBy: "repo",
      subtitle: 3,
      sortBy: "newest",
      providerFilter: [],
      bad: {},
      togglePinRepo: 1,
      pinnedThreadIdsByHost: { a: ["t", 4, "", "t", "u"], b: 8, c: ["v"] },
      manualRepoOrderByHost: { a: {}, b: ["r1", "r2"] },
      readAtByHostThread: { "a::t": date, b: false, c: "not a date" },
    }),
  );
  expect(prefs).toMatchObject({
    archivedOnly: false,
    unreadOnly: true,
    showDiffStats: false,
    groupBy: "repo",
    subtitle: "none",
    sortBy: "manual",
    providerFilter: "all",
  });
  expect(prefs.pinnedThreadIdsByHost).toEqual({ a: ["t", "u"], c: ["v"] });
  expect(prefs.manualRepoOrderByHost).toEqual({ b: ["r1", "r2"] });
  expect(prefs.readAtByHostThread).toEqual({ "a::t": date });
  expect(prefs).not.toHaveProperty("bad");
  expect(prefs).not.toHaveProperty("togglePinRepo");
});
