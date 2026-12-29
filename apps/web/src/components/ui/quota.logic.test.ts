import { describe, it, expect } from "vitest";
import type { RateLimitGuardStatus } from "@prism-rover/protocol";
import { quotaName, quotaReading, quotaValue } from "./quota.logic";

describe("observed quota", () => {
  const now = Date.parse("2026-01-03T14:00:00Z");
  const target = {provider:"api", profileId:"a", model:"llm"};
  const status = { cooldowns: [], quotas:[{
    provider:"api", targetKey:"profile:a", model:"llm", observedAt:new Date(now).toISOString(),
    expiresAt:new Date(now + 60_000).toISOString(),
    windows:[
      {kind:"requests", remaining:0},
      {kind:"input-tokens", remainingPercent:72},
      {kind:"output-tokens", remainingPercent:0.3, resetsAt:new Date(now + 5000).toISOString()},
      {kind:"bad", remainingPercent:-1},
      {kind:"corrupt", remainingPercent:0, resetsAt:"invalid"},
    ],
  }]} as unknown as RateLimitGuardStatus;

  it("displays the lowest valid percentage unless an available dimension is pinned", () => {
    const snap = quotaReading(status, target, now)!;
    expect(snap.windows).toHaveLength(3);
    expect(quotaValue(snap.primary, false)).toBe("<1%");
    expect(quotaReading(status, target, now + 5000)?.primary.remainingPercent).toBe(72);
    expect(quotaReading(status, target, now, "requests")?.primary.remaining).toBe(0);
    expect(quotaName({kind:"secondary", minutes:10080}, true)).toBe("7 天");
  });
  it("rejects stale readings and never borrows a different model, profile or host", () => {
    expect(quotaReading(status, {...target,model:"other"}, now)).toBeNull();
    expect(quotaReading(status, {...target,profileId:"b"}, now)).toBeNull();
    expect(quotaReading(null, target, now)).toBeNull();
    expect(quotaReading(status, target, now+60_000)).toBeNull();
    expect(quotaReading(status, target, now-35_000)).toBeNull();
  });
});
