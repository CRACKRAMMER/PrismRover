import { expect, it } from "vitest";
import { ledgerInterval, usagePrice, redactUsage } from "./usageAnalytics.logic";
import type { UsageAnalyticsResponse, UsageEntry } from "@prism-rover/protocol";

it("drills into UTC weeks and quarters without widening a partial period", () => {
  const now = Date.parse("2026-01-02T01:30:00Z");
  expect(ledgerInterval("7d", "quarter", "2025-Q4", now)).toEqual({
    since: "2025-12-27",
    until: "2025-12-31",
  });
  expect(ledgerInterval("30d", "week", "2025-12-29", now)).toEqual({
    since: "2025-12-29",
    until: "2026-01-04",
  });
  expect(ledgerInterval("all", "month", "2024-02", now)).toEqual({
    since: "2024-02-01",
    until: "2024-02-29",
  });
  expect(ledgerInterval("7d", "day", "2026-02-30", now)).toEqual({});
  expect(ledgerInterval("all", "quarter", "2026-Q0", now)).toEqual({});
});
it("never equates missing prices to a reported zero", () => {
  const row = { requestCount: 3, estimatedCostUsd: 0 };
  expect(usagePrice(row, false)).toBe("Unpriced");
  expect(usagePrice({ ...row, unpricedRequestCount: 0 }, false)).toBe("$0.00");
  expect(usagePrice({ ...row, estimatedCostUsd: 4, unpricedRequestCount: 1 }, true)).toContain(
    "部分未计价",
  );
  expect(usagePrice({ ...row, requestCount: 0 }, true)).toBe("—");
});
it("redacts titles in the summary and detail rows on export without mutating the open page", () => {
  const row = { key: "t", label: "sensitive", secondary: "/sensitive" };
  const report = { byRepo: [row], topThreads: [row] } as UsageAnalyticsResponse;
  const entries = [{ threadTitle: "sensitive", repoName: "sensitive" }] as UsageEntry[];
  expect(JSON.stringify(redactUsage(report, entries))).not.toContain("sensitive");
  expect(row.label).toBe("sensitive");
});
