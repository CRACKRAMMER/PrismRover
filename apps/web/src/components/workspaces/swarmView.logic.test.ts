import { describe, expect, it } from "vitest";
import type { SwarmBoardPost, SwarmMember } from "@prism-rover/protocol";
import {
  appendOrMergeBoardPost,
  mergeBoardPosts,
  canConfirmMerge,
  computeSwarmBudget,
  extractBoardMentions,
  formatCompactTokens,
  formatSwarmProviderLabel,
  formatSwarmTimestamp,
  insertMentionToken,
  isValidSwarmMemberName,
  partitionMergeQueue,
  segmentBoardTextWithMentions,
  summarizeMemberStates,
  validateCreateSwarmDraft,
  type CreateSwarmDraft,
} from "./swarmView.logic";

function makeMember(overrides: Partial<SwarmMember> = {}): SwarmMember {
  return {
    id: overrides.id ?? "mem_1",
    swarmId: overrides.swarmId ?? "sw_1",
    name: overrides.name ?? "coder",
    role: overrides.role ?? "Implementer",
    provider: overrides.provider ?? "codex",
    threadId: overrides.threadId ?? "th_1",
    worktreeId: overrides.worktreeId ?? "wt_1",
    workspaceMode: overrides.workspaceMode ?? "worktree",
    policy: overrides.policy ?? "auto",
    state: overrides.state ?? "waiting",
    lastSeenSeq: overrides.lastSeenSeq ?? 0,
    turnCount: overrides.turnCount ?? 0,
    tokenCount: overrides.tokenCount ?? 0,
    mergeStatus: overrides.mergeStatus,
    createdAt: overrides.createdAt ?? "2026-12-24T10:00:00Z",
    updatedAt: overrides.updatedAt ?? "2026-12-24T10:00:00Z",
  };
}

it("keeps only the newest 500 unique posts after a snapshot and live delivery", () => {
  const existing=Array.from({length:500},(_,i)=>makePost({seq:i+1}));
  const board=mergeBoardPosts([makePost({seq:504}),makePost({seq:504}),makePost({seq:503})],existing);
  expect(board).toHaveLength(500);
  expect(board[0]?.seq).toBe(3);
  expect(board.at(-1)?.seq).toBe(504);
});

function makePost(overrides: Partial<SwarmBoardPost> = {}): SwarmBoardPost {
  return {
    seq: overrides.seq ?? 1,
    swarmId: overrides.swarmId ?? "sw_1",
    fromMember: overrides.fromMember ?? "coordinator",
    mentions: overrides.mentions ?? [],
    kind: overrides.kind ?? "post",
    text: overrides.text ?? "hello",
    attachments: overrides.attachments,
    createdAt: overrides.createdAt ?? "2026-12-24T10:00:00Z",
  };
}

describe("swarmView.logic", () => {
  describe("computeSwarmBudget", () => {
    it("computes percentages, compact labels, and non-exhausted status", () => {
      const budget = computeSwarmBudget({
        usedTurns: 12,
        maxTurns: 40,
        usedTokens: 45_200,
        maxTokens: 200_000,
      });

      expect(budget).toEqual({
        turnsPct: 30,
        tokensPct: 23,
        turnsLabel: "12/40",
        tokensLabel: "45.2k/200k",
        budgetExhausted: false,
      });
    });

    it("marks budgetExhausted when turns reach or exceed maxTurns", () => {
      const exact = computeSwarmBudget({
        usedTurns: 20,
        maxTurns: 20,
        usedTokens: 10_000,
        maxTokens: 100_000,
      });
      expect(exact.turnsPct).toBe(100);
      expect(exact.budgetExhausted).toBe(true);

      const over = computeSwarmBudget({
        usedTurns: 25,
        maxTurns: 20,
        usedTokens: 500,
        maxTokens: 1_000,
      });
      expect(over.turnsPct).toBe(100);
      expect(over.turnsLabel).toBe("25/20");
      expect(over.budgetExhausted).toBe(true);
    });

    it("marks budgetExhausted when tokens reach or exceed maxTokens", () => {
      const res = computeSwarmBudget({
        usedTurns: 2,
        maxTurns: 50,
        usedTokens: 1_500_000,
        maxTokens: 1_000_000,
      });
      expect(res.tokensPct).toBe(100);
      expect(res.tokensLabel).toBe("1.5M/1M");
      expect(res.budgetExhausted).toBe(true);
    });

    it("handles zero, negative, and NaN budgets safely without dividing by zero", () => {
      const res = computeSwarmBudget({
        usedTurns: -3,
        maxTurns: 0,
        usedTokens: Number.NaN,
        maxTokens: -10,
      });
      expect(res).toEqual({
        turnsPct: 0,
        tokensPct: 0,
        turnsLabel: "0/∞",
        tokensLabel: "0/∞",
        budgetExhausted: false,
      });
    });
  });

  describe("extractBoardMentions", () => {
    it("extracts @name and @all mentions lowercase and deduplicated in order", () => {
      const text =
        "@Coder please review with @Architect_1 and @coder; cc @ALL, @qa-bot!";
      expect(extractBoardMentions(text)).toEqual([
        "coder",
        "architect_1",
        "all",
        "qa-bot",
      ]);
    });

    it("supports CJK text adjacent to mentions and ignores email addresses", () => {
      const text =
        "请@architect确认，联系 dev@example.com 或 @frontend-1，不要通知 test_user@foo-bar.io。";
      expect(extractBoardMentions(text)).toEqual(["architect", "frontend-1"]);
    });

    it("ignores handles longer than 24 characters or empty input", () => {
      const tooLong = "@" + "a".repeat(25);
      expect(extractBoardMentions(`${tooLong} @ok_24_${"x".repeat(18)}`)).toEqual([
        `ok_24_${"x".repeat(18)}`,
      ]);
      expect(extractBoardMentions("")).toEqual([]);
    });
  });

  describe("validateCreateSwarmDraft", () => {
    const validDraft: CreateSwarmDraft = {
      title: "Cross-Framework Auth Migration",
      goal: "Implement OAuth refresh in Codex and audit with Claude Code",
      baseWorktreeId: "wt_main",
      maxTurns: 30,
      maxTokens: 200_000,
      coordinator: {
        name: "architect",
        role: "Architect",
        provider: "claude_code",
      },
      members: [
        {
          name: "coder",
          role: "Implementer",
          provider: "codex",
          workspaceMode: "worktree",
        },
        {
          name: "reviewer-1",
          role: "Security Reviewer",
          provider: "gemini_cli",
          workspaceMode: "inherit",
        },
      ],
    };

    it("accepts a valid heterogeneous swarm draft", () => {
      const res = validateCreateSwarmDraft(validDraft, false);
      expect(res.valid).toBe(true);
      expect(res.errors).toEqual([]);
      expect(res.fieldErrors).toEqual({});
    });

    it("flags missing title, goal, baseWorktreeId, and empty members", () => {
      const res = validateCreateSwarmDraft(
        {
          title: "   ",
          goal: "",
          baseWorktreeId: "",
          members: [],
        },
        false,
      );
      expect(res.valid).toBe(false);
      expect(res.fieldErrors.title).toBeDefined();
      expect(res.fieldErrors.goal).toBeDefined();
      expect(res.fieldErrors.baseWorktreeId).toBeDefined();
      expect(res.fieldErrors.members).toBeDefined();
    });

    it("rejects invalid member names (uppercase, leading dash, >24 chars, reserved 'all')", () => {
      const res = validateCreateSwarmDraft(
        {
          ...validDraft,
          members: [
            { name: "UpperName", role: "Dev", provider: "codex" },
            { name: "-badstart", role: "Dev", provider: "codex" },
            { name: "a".repeat(25), role: "Dev", provider: "codex" },
            { name: "all", role: "Dev", provider: "codex" },
          ],
        },
        false,
      );
      expect(res.valid).toBe(false);
      expect(res.fieldErrors["member.0.name"]).toBeDefined();
      expect(res.fieldErrors["member.1.name"]).toBeDefined();
      expect(res.fieldErrors["member.2.name"]).toBeDefined();
      expect(res.fieldErrors["member.3.name"]).toBeDefined();
    });

    it("rejects duplicate member names across workers and coordinator", () => {
      const res = validateCreateSwarmDraft(
        {
          ...validDraft,
          members: [
            { name: "architect", role: "Dup Coord", provider: "codex" },
            { name: "coder", role: "Worker 1", provider: "codex" },
            { name: "coder", role: "Worker 2", provider: "api" },
          ],
        },
        true,
      );
      expect(res.valid).toBe(false);
      expect(res.fieldErrors["member.0.name"]).toContain("重复");
      expect(res.fieldErrors["member.2.name"]).toContain("重复");
    });

    it("rejects empty provider and non-positive budgets in zh mode", () => {
      const res = validateCreateSwarmDraft(
        {
          ...validDraft,
          maxTurns: 0,
          maxTokens: -50,
          coordinator: { name: "lead", role: "Lead", provider: "  " },
          members: [{ name: "coder", role: "Dev", provider: "" }],
        },
        true,
      );
      expect(res.valid).toBe(false);
      expect(res.fieldErrors.maxTurns).toContain("正整数");
      expect(res.fieldErrors.maxTokens).toContain("正整数");
      expect(res.fieldErrors.coordinatorProvider).toContain("引擎");
      expect(res.fieldErrors["member.0.provider"]).toContain("引擎");
    });
  });

  describe("partitionMergeQueue", () => {
    it("excludes inherit members and partitions worktree members into readyToMerge, merged, and activeWorktrees", () => {
      const members: SwarmMember[] = [
        makeMember({
          id: "m_coord",
          name: "architect",
          workspaceMode: "inherit",
          state: "done",
          mergeStatus: "ready",
        }),
        makeMember({
          id: "m_ready",
          name: "coder_a",
          workspaceMode: "worktree",
          state: "waiting",
          mergeStatus: "ready",
        }),
        makeMember({
          id: "m_conflict",
          name: "coder_b",
          workspaceMode: "worktree",
          state: "blocked",
          mergeStatus: "conflict",
        }),
        makeMember({
          id: "m_done",
          name: "coder_c",
          workspaceMode: "worktree",
          state: "done",
          mergeStatus: "",
        }),
        makeMember({
          id: "m_merged",
          name: "coder_d",
          workspaceMode: "worktree",
          state: "done",
          mergeStatus: "merged",
        }),
        makeMember({
          id: "m_active",
          name: "coder_e",
          workspaceMode: "worktree",
          state: "working",
          mergeStatus: "",
        }),
      ];

      const result = partitionMergeQueue(members);
      expect(result.readyToMerge.map((m) => m.name)).toEqual([
        "coder_a",
        "coder_b",
        "coder_c",
      ]);
      expect(result.merged.map((m) => m.name)).toEqual(["coder_d"]);
      expect(result.activeWorktrees.map((m) => m.name)).toEqual(["coder_e"]);
    });
  });

  describe("summarizeMemberStates", () => {
    it("counts every lifecycle state accurately and zeroes missing states", () => {
      expect(summarizeMemberStates([])).toEqual({
        working: 0,
        waiting: 0,
        blocked: 0,
        done: 0,
        killed: 0,
      });

      const counts = summarizeMemberStates([
        makeMember({ id: "1", state: "working" }),
        makeMember({ id: "2", state: "working" }),
        makeMember({ id: "3", state: "waiting" }),
        makeMember({ id: "4", state: "blocked" }),
        makeMember({ id: "5", state: "done" }),
        makeMember({ id: "6", state: "killed" }),
      ]);
      expect(counts).toEqual({
        working: 2,
        waiting: 1,
        blocked: 1,
        done: 1,
        killed: 1,
      });
    });
  });

  describe("appendOrMergeBoardPost", () => {
    it("appends out-of-order posts sorted ascending by seq without mutating input", () => {
      const initial = [makePost({ seq: 3, text: "third" }), makePost({ seq: 1, text: "first" })];
      const snapshotCopy = [...initial];
      const next = appendOrMergeBoardPost(initial, makePost({ seq: 2, text: "second" }));

      expect(initial).toEqual(snapshotCopy);
      expect(next.map((p) => p.seq)).toEqual([1, 2, 3]);
      expect(next.map((p) => p.text)).toEqual(["first", "second", "third"]);
    });

    it("deduplicates by seq and replaces with the newer post", () => {
      const initial = [
        makePost({ seq: 1, text: "v1" }),
        makePost({ seq: 2, text: "second" }),
      ];
      const next = appendOrMergeBoardPost(
        initial,
        makePost({ seq: 1, text: "v2 updated" }),
      );
      expect(next).toHaveLength(2);
      expect(next[0].text).toBe("v2 updated");
      expect(next[1].seq).toBe(2);
    });
  });

  describe("helper utilities", () => {
    it("segments board text into plain text and @mention spans safely", () => {
      expect(segmentBoardTextWithMentions("Hi @coder and @all, mail a@b.co!")).toEqual([
        { type: "text", value: "Hi " },
        { type: "mention", value: "@coder" },
        { type: "text", value: " and " },
        { type: "mention", value: "@all" },
        { type: "text", value: ", mail a@b.co!" },
      ]);
    });

    it("inserts mention tokens cleanly into composer drafts", () => {
      expect(insertMentionToken("", "coder")).toBe("@coder ");
      expect(insertMentionToken("Please check", "Reviewer")).toBe(
        "Please check @reviewer ",
      );
      expect(insertMentionToken("Please check @coder ", "coder")).toBe(
        "Please check @coder ",
      );
    });

    it("formats provider badges, compact token counts, names, and timestamps", () => {
      expect(formatSwarmProviderLabel("claude_code")).toBe("Claude Code");
      expect(formatSwarmProviderLabel("gemini_cli")).toBe("Gemini CLI");
      expect(formatSwarmProviderLabel("custom_runner")).toBe("Custom Runner");
      expect(formatCompactTokens(950)).toBe("950");
      expect(formatCompactTokens(12_400)).toBe("12.4k");
      expect(formatCompactTokens(250_000)).toBe("250k");
      expect(isValidSwarmMemberName("coder-1_a")).toBe(true);
      expect(isValidSwarmMemberName("all")).toBe(false);
      expect(formatSwarmTimestamp("2026-12-24T14:52:28Z")).toBe("14:52:28");
    });
  });
});

it("only authorizes a current ready merge preview, never a legacy green check", () => {
  const preview = {
    memberId: "a", memberName: "Ada", sourceBranch: "one", targetBranch: "main",
    merged: false, dryRun: true, verificationOk: true,
  };
  const ready = { ...preview, previewRevision: "a".repeat(64), preflight: "ready" as const };
  expect(canConfirmMerge(ready)).toBe(true);
  expect(canConfirmMerge(preview)).toBe(false);
  expect(canConfirmMerge({ ...ready, merged: true })).toBe(false);
  expect(canConfirmMerge({ ...ready, conflictFiles: ["src/lib.rs"] })).toBe(false);
  expect(canConfirmMerge({ ...ready, previewRevision: "" })).toBe(false);
  expect(canConfirmMerge({ ...ready, preflight: "manualReview" })).toBe(false);
});

