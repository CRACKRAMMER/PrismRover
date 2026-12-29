import { describe, expect, it } from "vitest";
import {
  filterAndGroupPaletteItems,
  formatProviderLabel,
  type PaletteEntry,
} from "./commandPalette.logic";

const SAMPLE: PaletteEntry[] = [
  {
    id: "th-1",
    group: "thread",
    groupLabel: "Threads",
    title: "Fix macOS sidebar",
    subtitle: "codex · gpt-5",
  },
  {
    id: "act-wt",
    group: "action",
    groupLabel: "Actions",
    title: "New Worktree",
    subtitle: "Create isolated Git branch",
    keywords: ["git", "branch"],
  },
  {
    id: "act-vault",
    group: "action",
    groupLabel: "Actions",
    title: "AI Vault Full-Text Search (FTS5)",
    subtitle: "Search threads and memories",
    keywords: ["vault", "fts5"],
  },
  {
    id: "wt-1",
    group: "worktree",
    groupLabel: "Worktrees",
    title: "main",
    subtitle: "/repo/prismrover",
  },
];

describe("commandPalette.logic", () => {
  it("groups items in canonical order when query is empty", () => {
    const { groups, flat } = filterAndGroupPaletteItems(SAMPLE, "");
    expect(groups.map((g) => g.id)).toEqual(["action", "thread", "worktree"]);
    expect(flat.map((i) => i.id)).toEqual(["act-wt", "act-vault", "th-1", "wt-1"]);
  });

  it("matches multi-token queries across title, subtitle, and keywords", () => {
    const { flat } = filterAndGroupPaletteItems(SAMPLE, "fts5 memories");
    expect(flat.map((i) => i.id)).toEqual(["act-vault"]);

    const { flat: threadHit } = filterAndGroupPaletteItems(SAMPLE, "codex sidebar");
    expect(threadHit.map((i) => i.id)).toEqual(["th-1"]);
  });

  it("returns empty arrays when nothing matches", () => {
    const { groups, flat } = filterAndGroupPaletteItems(SAMPLE, "nonexistent-xyz");
    expect(groups).toEqual([]);
    expect(flat).toEqual([]);
  });

  it("formats raw provider IDs into human-readable labels with custom agent fallback", () => {
    expect(formatProviderLabel("claude_code")).toBe("Claude Code");
    expect(formatProviderLabel("codex")).toBe("Codex");
    expect(formatProviderLabel("api")).toBe("Native API");
    expect(formatProviderLabel("opencode")).toBe("OpenCode");
    expect(formatProviderLabel("gemini_cli")).toBe("Gemini CLI");
    expect(
      formatProviderLabel("custom_acp", [{ id: "custom_acp", label: "My Custom ACP" }]),
    ).toBe("My Custom ACP");
    expect(formatProviderLabel("unknown_provider")).toBe("unknown_provider");
    expect(formatProviderLabel("   ")).toBe("");
  });
});
