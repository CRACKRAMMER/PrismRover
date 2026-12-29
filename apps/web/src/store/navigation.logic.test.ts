import { describe, expect, it } from "vitest";
import {
  navigationTarget,
  usageActive,
  canUseSettingsKey,
  settingsPage,
  settingsPages,
} from "./navigation.logic";

describe("navigation", () => {
  it("keeps all twelve sections distinct and migrates old links", () => {
    expect(new Set(settingsPages.map(settingsPage)).size).toBe(12);
    expect(
      [
        "extensions",
        "profiles",
        "archive",
        "ssh",
        "coord",
        "guardrails",
        "budget",
        "cost",
        "toString",
      ].map(settingsPage),
    ).toEqual([
      "skills",
      "models",
      "sessions",
      "host",
      "host",
      "policy",
      "policy",
      "usage",
      "general",
    ]);
  });
  it("does not change the return point when opening usage", () => {
    const source = {
      workspaceView: "automations",
      automationsTab: "swarm",
      activeThreadId: "A",
      settingsOpen: false,
      settingsTab: "models",
    };
    const next = { ...source, ...navigationTarget("usage", "swarm") };
    expect(next).toMatchObject({ ...source, settingsOpen: true, settingsTab: "usage" });
    expect(usageActive(next)).toBe(true);
    expect(usageActive({ ...next, settingsIndex: true })).toBe(false);
    expect(usageActive({ ...next, settingsOpen: false })).toBe(false);
    expect(usageActive({ ...next, settingsTab: "budget" })).toBe(false);
  });
  it("maps deep links without resetting the selected automation", () => {
    expect(navigationTarget("swarm", "runs")).toMatchObject({
      workspaceView: "automations",
      automationsTab: "swarm",
    });
    expect(navigationTarget("automations", "triggers")).toMatchObject({
      automationsTab: "triggers",
    });
    expect(navigationTarget("bots", "runs")).toMatchObject({ automationsTab: "bots" });
  });
  it("isolates shortcuts from the workspace behind settings", () => {
    expect(canUseSettingsKey("terminal", true)).toBe(false);
    expect(canUseSettingsKey("usage.cost", false)).toBe(false);
    expect(canUseSettingsKey("usage.cost", true)).toBe(true);
  });
});
