import { expect, it } from "vitest";
import {
  connectedHost,
  pruneQuotas,
  rememberQuota,
  selectedQuotaScope,
  startupSelection,
} from "./hostStatus.logic";
import type { RateLimitGuardStatus } from "@prism-rover/protocol";

it("never treats another open connection as access to the selected host", () => {
  const a = { id: "a", kind: "local" as const, status: "online" as const };
  const b = {
    id: "b",
    kind: "local" as const,
    status: "offline" as const,
    dtlsFingerprint: "one",
  };
  const state = {
    activeNodeId: "b",
    nodes: [a, b],
    connectionState: { phase: "open" },
  };
  expect(connectedHost(state)).toBeNull();
  expect(connectedHost({ ...state, activeNodeId: "a" })).toBe("a");
  const key = selectedQuotaScope(state)!;
  const history = rememberQuota(
    new Map(),
    key,
    {
      cooldowns: [],
      quotas: [],
      config: { managedEnvsEnabled: true },
    } as unknown as RateLimitGuardStatus,
    "now",
  );
  expect(history.get(key)?.report).not.toHaveProperty("config");
  expect(pruneQuotas(history, state)).toBe(history);
  for (const nodes of [
    [a],
    [{ ...b, dtlsFingerprint: "two" }],
    [{ ...b, status: "error" as const }],
  ]) {
    expect(pruneQuotas(history, { ...state, nodes }).size).toBe(0);
  }
  expect(
    pruneQuotas(history, {
      ...state,
      connectionState: { phase: "unauthorized" },
    }).size,
  ).toBe(0);
});

it("restores a saved host or the default only while startup owns the choice", () => {
  const first = { id: "a", kind: "local" as const, status: "online" as const };
  const primary = { ...first, id: "p", preferredOnStartup: true };
  const saved = { ...first, id: "s" };
  const nodes = [first, primary, saved];
  expect(startupSelection(nodes, {})).toBe("p");
  expect(startupSelection(nodes, { saved: "s" })).toBe("s");
  expect(startupSelection(nodes, { saved: "gone" })).toBeUndefined();
  expect(startupSelection(nodes, undefined)).toBeUndefined();
  expect(
    startupSelection([first, { ...primary, status: "connecting" }], {}),
  ).toBeUndefined();
  expect(
    startupSelection([first, { ...primary, kind: "ssh" }], {}),
  ).toBeUndefined();
});
