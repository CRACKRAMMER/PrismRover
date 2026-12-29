import { describe, expect, it } from "vitest";
import {
  buildDelegationRenderMap,
  collapseDelegationPreview,
  formatDelegationDuration,
  formatDelegationTokens,
  formatProviderBadge,
  isDelegationActive,
  parseDelegationPayload,
  resolveDelegationStatusTone,
} from "./delegationCard.logic";

describe("delegationCard.logic", () => {
  describe("parseDelegationPayload", () => {
    it("never confuses native display keys with controllable host conversations", () => {
      for (const provider of ["codex", "claude_code"]) {
        const item = { provider, source: provider + "_native", threadId: "native_" + provider + "_" + "a".repeat(24) };
        expect(parseDelegationPayload(item)?.source).toBe(item.source);
        expect(parseDelegationPayload({ ...item, source: undefined })).toBeNull();
        expect(parseDelegationPayload({ ...item, provider: "api" })).toBeNull();
        expect(parseDelegationPayload({ ...item, threadId: "th_other" })).toBeNull();
        const group = buildDelegationRenderMap(["running","completed","running","detached"].map((status, n) => ({
          id:String(n),turn:1,kind:"delegation",payload:{delegation:{...item, status}}
        })));
        expect(group.batches.get("0")).toHaveLength(1);
        expect(group.primaryByEventId.get("0")?.status).toBe("detached");
      }
    });
    it("extracts full delegation model from nested payload.delegation", () => {
      const model = parseDelegationPayload({
        delegation: {
          threadId: "th_child_1",
          parentProvider: "codex",
          provider: "claude_code",
          model: "claude-sonnet-4-5",
          role: "security-reviewer",
          mode: "delegate",
          policy: "auto",
          depth: 2,
          status: "idle",
          branch: "wt/sub-security-a1b",
          assistantText: "Checked auth middleware and hardened token verification.",
          error: "",
          additions: 42,
          deletions: 7,
          inputTokens: 12_400,
          outputTokens: 3_150,
          durationMs: 8_420,
        },
      });

      expect(model).toEqual({
        threadId: "th_child_1",
        parentProvider: "codex",
        provider: "claude_code",
        model: "claude-sonnet-4-5",
        role: "security-reviewer",
        mode: "delegate",
        policy: "auto",
        depth: 2,
        status: "idle",
        branch: "wt/sub-security-a1b",
        assistantText: "Checked auth middleware and hardened token verification.",
        error: undefined,
        additions: 42,
        deletions: 7,
        inputTokens: 12_400,
        outputTokens: 3_150,
        durationMs: 8_420,
      });
    });

    it("extracts delegation model from flat payload and applies safe defaults", () => {
      const model = parseDelegationPayload({
        threadId: "th_flat",
        provider: "gemini_cli",
        mode: "consult",
        status: "working",
      });

      expect(model).toEqual({
        threadId: "th_flat",
        parentProvider: undefined,
        provider: "gemini_cli",
        model: undefined,
        role: undefined,
        mode: "consult",
        policy: "",
        depth: 0,
        status: "working",
        branch: undefined,
        assistantText: undefined,
        error: undefined,
        additions: undefined,
        deletions: undefined,
        inputTokens: 0,
        outputTokens: 0,
        durationMs: 0,
      });
    });

    it("normalizes negative/NaN numbers and unknown mode safely", () => {
      const model = parseDelegationPayload({
        threadId: "  th_norm  ",
        provider: "  api  ",
        mode: "UNKNOWN",
        depth: -3,
        additions: -10,
        deletions: Number.NaN,
        inputTokens: -50,
        outputTokens: 123.9,
        durationMs: -100,
        assistantText: "   ",
        error: "Rate limit hit",
      });

      expect(model).toEqual({
        threadId: "th_norm",
        parentProvider: undefined,
        provider: "api",
        model: undefined,
        role: undefined,
        mode: "consult",
        policy: "",
        depth: 0,
        status: "unknown",
        branch: undefined,
        assistantText: undefined,
        error: "Rate limit hit",
        additions: 0,
        deletions: undefined,
        inputTokens: 0,
        outputTokens: 123,
        durationMs: 0,
      });
    });

    it("returns null for missing or malformed payloads", () => {
      expect(parseDelegationPayload(undefined)).toBeNull();
      expect(parseDelegationPayload(null as unknown as Record<string, unknown>)).toBeNull();
      expect(parseDelegationPayload([] as unknown as Record<string, unknown>)).toBeNull();
      expect(parseDelegationPayload({})).toBeNull();
      expect(parseDelegationPayload({ delegation: null })).toBeNull();
      expect(parseDelegationPayload({ delegation: "corrupt" })).toBeNull();
      expect(parseDelegationPayload({ threadId: "th_1" })).toBeNull();
      expect(parseDelegationPayload({ provider: "codex" })).toBeNull();
      expect(parseDelegationPayload({ threadId: "   ", provider: "codex" })).toBeNull();
      expect(parseDelegationPayload({ threadId: 123, provider: "codex" })).toBeNull();
    });
  });

  describe("formatProviderBadge", () => {
    it("maps canonical providers to polished display badges", () => {
      expect(formatProviderBadge("claude_code")).toBe("Claude Code");
      expect(formatProviderBadge("codex")).toBe("Codex");
      expect(formatProviderBadge("gemini_cli")).toBe("Gemini CLI");
      expect(formatProviderBadge("opencode")).toBe("OpenCode");
      expect(formatProviderBadge("api")).toBe("API");
      expect(formatProviderBadge("CLAUDE_CODE")).toBe("Claude Code");
      expect(formatProviderBadge("  gemini_cli  ")).toBe("Gemini CLI");
    });

    it("capitalizes custom/unknown providers and handles empty strings", () => {
      expect(formatProviderBadge("aider")).toBe("Aider");
      expect(formatProviderBadge("custom_agent_v2")).toBe("Custom Agent V2");
      expect(formatProviderBadge("local-runner")).toBe("Local Runner");
      expect(formatProviderBadge("")).toBe("");
      expect(formatProviderBadge("   ")).toBe("");
    });
  });

  describe("formatDelegationTokens", () => {
    it("formats small, thousands, and millions compactly", () => {
      expect(formatDelegationTokens(0, 0)).toBe("");
      expect(formatDelegationTokens(-5, Number.NaN)).toBe("");
      expect(formatDelegationTokens(420, 180)).toBe("420 in / 180 out");
      expect(formatDelegationTokens(1_000, 500)).toBe("1k in / 500 out");
      expect(formatDelegationTokens(12_450, 3_100)).toBe("12.5k in / 3.1k out");
      expect(formatDelegationTokens(125_400, 999_990)).toBe("125k in / 1M out");
      expect(formatDelegationTokens(2_450_000, 1_000_000)).toBe("2.5M in / 1M out");
    });
  });

  describe("collapseDelegationPreview", () => {
    it("returns full text when within limit and empty when blank", () => {
      expect(collapseDelegationPreview("")).toEqual({ preview: "", truncated: false });
      expect(collapseDelegationPreview("   \n  ")).toEqual({ preview: "", truncated: false });
      expect(collapseDelegationPreview("Short reply", 50)).toEqual({
        preview: "Short reply",
        truncated: false,
      });
      expect(collapseDelegationPreview("exact", 5)).toEqual({
        preview: "exact",
        truncated: false,
      });
    });

    it("truncates long English text on a clean word boundary with ellipsis", () => {
      const text = "Investigated the SQLite WAL lock contention and found two concurrent writers.";
      const res = collapseDelegationPreview(text, 40);
      expect(res.truncated).toBe(true);
      expect(res.preview.endsWith("…")).toBe(true);
      expect(res.preview.length).toBeLessThanOrEqual(41);
      expect(res.preview).toBe("Investigated the SQLite WAL lock…");
    });

    it("truncates continuous CJK and emoji strings without breaking code points", () => {
      const cjk = "已完成跨框架子会话委派检查并且确认所有安全策略继承无异常情况";
      const res = collapseDelegationPreview(cjk, 10);
      expect(res).toEqual({
        preview: "已完成跨框架子会话委…",
        truncated: true,
      });

      const emojis = "🚀🔥✨🎉✅🔧";
      const emojiRes = collapseDelegationPreview(emojis, 3);
      expect(emojiRes).toEqual({
        preview: "🚀🔥✨…",
        truncated: true,
      });
    });
  });

  describe("status, duration, and turn coalescing helpers", () => {
    it("classifies active status and status tones accurately", () => {
      expect(isDelegationActive("working")).toBe(true);
      expect(isDelegationActive("blocked")).toBe(true);
      expect(isDelegationActive("idle")).toBe(false);
      expect(isDelegationActive("error")).toBe(false);

      expect(resolveDelegationStatusTone("working")).toBe("working");
      expect(resolveDelegationStatusTone("blocked")).toBe("blocked");
      expect(resolveDelegationStatusTone("idle")).toBe("done");
      expect(resolveDelegationStatusTone("done")).toBe("done");
      expect(resolveDelegationStatusTone("error")).toBe("error");
      expect(resolveDelegationStatusTone("quota_exhausted")).toBe("error");
    });

    it("keeps late, failed and unknown attempts out of a newer child's result", () => {
      const stream = [
        {childTurn:1, status:"failed", error:"old error"},
        {childTurn:2, status:"working"},
        {childTurn:1, status:"idle", assistantText:"late result"},
      ].map((attempt, i) => ({
        id: "ev" + i, turn: 1, kind: "delegation",
        payload: {threadId:"child", provider:"api", ...attempt},
      }));
      const [row] = buildDelegationRenderMap(stream).batches.get("ev0")!;
      expect(row.status).toBe("working");
      expect(row.error).toBeUndefined();
      expect(row.assistantText).toBeUndefined();
      expect(resolveDelegationStatusTone("disconnected")).toBe("unknown");
    });

    it("formats duration labels cleanly", () => {
      expect(formatDelegationDuration(0)).toBe("");
      expect(formatDelegationDuration(-10)).toBe("");
      expect(formatDelegationDuration(420)).toBe("420ms");
      expect(formatDelegationDuration(12_400)).toBe("12s");
      expect(formatDelegationDuration(65_000)).toBe("1m 5s");
    });

    it("coalesces duplicate turn updates for the same child thread while preserving distinct delegations", () => {
      const map = buildDelegationRenderMap([
        {
          id: "ev_1",
          turn: 1,
          kind: "delegation",
          payload: {
            delegation: {
              threadId: "th_child_a",
              parentProvider: "codex",
              provider: "claude_code",
              mode: "consult",
              policy: "request_review",
              depth: 1,
              status: "working",
              inputTokens: 0,
              outputTokens: 0,
              durationMs: 10,
            },
          },
        },
        {
          id: "ev_2",
          turn: 1,
          kind: "delegation",
          payload: {
            delegation: {
              threadId: "th_child_a",
              provider: "claude_code",
              mode: "consult",
              policy: "request_review",
              depth: 1,
              status: "idle",
              assistantText: "Looks safe to ship.",
              inputTokens: 1_200,
              outputTokens: 320,
              durationMs: 3_400,
            },
          },
        },
        {
          id: "ev_3",
          turn: 1,
          kind: "delegation",
          payload: {
            delegation: {
              threadId: "th_child_b",
              provider: "gemini_cli",
              mode: "delegate",
              policy: "auto",
              depth: 1,
              status: "working",
              branch: "wt/sub-ui-abc",
              inputTokens: 0,
              outputTokens: 0,
              durationMs: 25,
            },
          },
        },
        {
          id: "ev_bad",
          turn: 1,
          kind: "delegation",
          payload: { broken: true },
        },
      ]);

      expect(map.suppressedEventIds.has("ev_2")).toBe(true);
      expect(map.suppressedEventIds.has("ev_bad")).toBe(true);
      expect(map.suppressedEventIds.has("ev_1")).toBe(false);
      expect(map.suppressedEventIds.has("ev_3")).toBe(false);

      expect(map.batches.size).toBe(1);
      expect(map.batches.get("ev_1")).toHaveLength(2);
      const mergedA = map.primaryByEventId.get("ev_1");
      expect(mergedA?.status).toBe("idle");
      expect(mergedA?.parentProvider).toBe("codex");
      expect(mergedA?.assistantText).toBe("Looks safe to ship.");
      expect(mergedA?.inputTokens).toBe(1_200);
      expect(mergedA?.durationMs).toBe(3_400);

      expect(map.primaryByEventId.get("ev_3")?.branch).toBe("wt/sub-ui-abc");
    });

    it("keeps separate delegation cards when the same child thread is messaged in later turns", () => {
      const map = buildDelegationRenderMap([
        {
          id: "ev_t1",
          turn: 1,
          kind: "delegation",
          payload: {
            delegation: {
              threadId: "th_child_same",
              provider: "codex",
              mode: "consult",
              status: "idle",
              assistantText: "Turn 1 answer",
              inputTokens: 300,
              outputTokens: 80,
              durationMs: 900,
            },
          },
        },
        {
          id: "ev_t2",
          turn: 2,
          kind: "delegation",
          payload: {
            delegation: {
              threadId: "th_child_same",
              provider: "codex",
              mode: "consult",
              status: "idle",
              assistantText: "Turn 2 follow-up",
              inputTokens: 600,
              outputTokens: 160,
              durationMs: 1_100,
            },
          },
        },
      ]);

      expect(map.suppressedEventIds.size).toBe(0);
      expect(map.primaryByEventId.get("ev_t1")?.assistantText).toBe("Turn 1 answer");
      expect(map.primaryByEventId.get("ev_t2")?.assistantText).toBe("Turn 2 follow-up");
    });
  });
});
