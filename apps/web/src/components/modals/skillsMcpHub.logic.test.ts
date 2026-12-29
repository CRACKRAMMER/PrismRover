import { describe, expect, it } from "vitest";
import type { ManagedSkill } from "@prism-rover/protocol";
import {
  buildInstallSkillInput,
  buildUpsertMcpServerInput,
  filterSkills,
  formatArgsLine,
  formatKeyValueLines,
  parseArgsLine,
  parseKeyValueLines,
  slugifyId,
  summarizeSkillDigest,
  validateMcpServerDraft,
  validateSkillInstallDraft,
} from "./skillsMcpHub.logic";

const SAMPLE_SKILLS: ManagedSkill[] = [
  {
    id: "rust-audit",
    name: "Rust Security Audit",
    description: "Audits unsafe blocks and clippy invariants",
    scope: "global",
    enabled: true,
    sourceKind: "inline",
    filesSha256: {
      "SKILL.md": "abcdef1234567890fedcba",
      "checklist.md": "111122223333444455556666",
    },
    installedAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    path: "/home/user/.prismrover/skills/rust-audit",
  },
  {
    id: "ui-polish",
    name: "UI Polish Checklist",
    description: "Verifies responsive layouts and dark mode tokens",
    scope: "repo",
    repoId: "repo_prism",
    enabled: false,
    sourceKind: "git",
    sourceRef: "https://github.com/example/skills.git#ui-polish",
    filesSha256: {
      "notes.md": "9999888877776666",
      "SKILL.md": "0123456789abcdef0123",
    },
    installedAt: "2026-01-02T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
    path: "/repo/.prismrover/skills/ui-polish",
  },
  {
    id: "claude-imported",
    name: "Legacy Release Flow",
    description: "Imported from host ~/.claude",
    scope: "global",
    enabled: true,
    sourceKind: "imported",
    sourceRef: "/home/user/.claude/skills/release",
    filesSha256: {},
    installedAt: "2026-01-03T00:00:00Z",
    updatedAt: "2026-01-03T00:00:00Z",
    path: "/home/user/.prismrover/skills/claude-imported",
  },
];

describe("skillsMcpHub.logic", () => {
  describe("parseKeyValueLines & formatKeyValueLines", () => {
    it("parses KEY=VALUE pairs while ignoring blanks, comments, and malformed lines", () => {
      const raw = [
        "",
        "  # top comment",
        "API_BASE=https://api.example.com/v1?a=1&b=2",
        "  EMPTY_VAL =   ",
        "QUOTED_DOUBLE=\"hello world\"",
        "QUOTED_SINGLE='foo=bar baz'",
        "NO_EQUALS_LINE",
        "=MISSING_KEY",
        "API_BASE=https://override.example.com",
      ].join("\r\n");

      expect(parseKeyValueLines(raw)).toEqual({
        API_BASE: "https://override.example.com",
        EMPTY_VAL: "",
        QUOTED_DOUBLE: "hello world",
        QUOTED_SINGLE: "foo=bar baz",
      });
    });

    it("returns empty object for empty or comment-only input", () => {
      expect(parseKeyValueLines("")).toEqual({});
      expect(parseKeyValueLines("   \n# only comment\n\t")).toEqual({});
    });

    it("formats records back into sorted KEY=VALUE lines", () => {
      expect(formatKeyValueLines(undefined)).toBe("");
      expect(formatKeyValueLines({ Z_KEY: "last", A_KEY: "first" })).toBe(
        "A_KEY=first\nZ_KEY=last",
      );
    });
  });

  describe("parseArgsLine & formatArgsLine", () => {
    it("splits whitespace-delimited CLI args and respects single/double quotes and escapes", () => {
      expect(
        parseArgsLine("-y @modelcontextprotocol/server-filesystem /tmp"),
      ).toEqual(["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]);

      expect(
        parseArgsLine(
          '--dir "/path/with spaces" \'single quoted "inner"\' --tag="foo bar" escaped\\ arg',
        ),
      ).toEqual([
        "--dir",
        "/path/with spaces",
        'single quoted "inner"',
        "--tag=foo bar",
        "escaped arg",
      ]);
    });

    it("handles escaped quotes inside double quotes, empty quotes, and whitespace-only strings", () => {
      expect(parseArgsLine('--msg "say \\"hi\\" \\\\ ok"')).toEqual([
        "--msg",
        'say "hi" \\ ok',
      ]);
      expect(parseArgsLine('"" \'\'')).toEqual(["", ""]);
      expect(parseArgsLine("   \t \n  ")).toEqual([]);
    });

    it("round-trips args cleanly via formatArgsLine -> parseArgsLine", () => {
      const original = [
        "-y",
        "@scope/mcp-server",
        "/my folder/data",
        'quote"here',
        "",
      ];
      const formatted = formatArgsLine(original);
      expect(parseArgsLine(formatted)).toEqual(original);
      expect(formatArgsLine([])).toBe("");
    });
  });

  describe("filterSkills", () => {
    it("filters by scope without mutating input", () => {
      expect(filterSkills(SAMPLE_SKILLS, "", "all").map((s) => s.id)).toEqual([
        "rust-audit",
        "ui-polish",
        "claude-imported",
      ]);
      expect(
        filterSkills(SAMPLE_SKILLS, "", "global").map((s) => s.id),
      ).toEqual(["rust-audit", "claude-imported"]);
      expect(filterSkills(SAMPLE_SKILLS, "", "repo").map((s) => s.id)).toEqual([
        "ui-polish",
      ]);
    });

    it("matches multi-token case-insensitive queries across name, description, source, and repo", () => {
      expect(
        filterSkills(SAMPLE_SKILLS, "RUST clippy", "all").map((s) => s.id),
      ).toEqual(["rust-audit"]);

      expect(
        filterSkills(SAMPLE_SKILLS, "github dark", "repo").map((s) => s.id),
      ).toEqual(["ui-polish"]);

      expect(
        filterSkills(SAMPLE_SKILLS, "github dark", "global"),
      ).toEqual([]);
    });
  });

  describe("summarizeSkillDigest", () => {
    it("prefers SKILL.md hash and truncates to 12 characters", () => {
      expect(
        summarizeSkillDigest({
          "a.txt": "9999999999999999",
          "SKILL.md": "abcdef1234567890fedcba",
          "z.txt": "0000000000000000",
        }),
      ).toEqual({ fileCount: 3, primaryHash: "abcdef123456" });
    });

    it("supports nested or lowercase skill.md and deterministic fallback when absent", () => {
      expect(
        summarizeSkillDigest({
          "docs/skill.md": "fedcba9876543210",
          "README.md": "1111111111111111",
        }),
      ).toEqual({ fileCount: 2, primaryHash: "fedcba987654" });

      expect(
        summarizeSkillDigest({
          "z.md": "zzzzzzzzzzzzzzzz",
          "a.md": "1234567890abcdef",
        }),
      ).toEqual({ fileCount: 2, primaryHash: "1234567890ab" });
    });

    it("returns zero count and empty hash for empty manifest", () => {
      expect(summarizeSkillDigest({})).toEqual({
        fileCount: 0,
        primaryHash: "",
      });
    });
  });

  describe("validateSkillInstallDraft", () => {
    it("validates inline skill drafts", () => {
      expect(
        validateSkillInstallDraft({
          sourceKind: "inline",
          id: "my-skill",
          name: "My Skill",
          content: "# Instructions\nFollow these steps.",
          scope: "global",
        }),
      ).toEqual({ ok: true });

      expect(
        validateSkillInstallDraft({
          sourceKind: "inline",
          content: "# Missing name and id",
          scope: "global",
        }).ok,
      ).toBe(false);

      expect(
        validateSkillInstallDraft({
          sourceKind: "inline",
          id: "my-skill",
          content: "   ",
          scope: "global",
        }).ok,
      ).toBe(false);
    });

    it("validates local and git skill drafts and blocks traversal/invalid IDs", () => {
      expect(
        validateSkillInstallDraft({
          sourceKind: "local",
          localPath: "/home/user/skills/review",
          scope: "global",
        }),
      ).toEqual({ ok: true });

      expect(
        validateSkillInstallDraft({
          sourceKind: "local",
          localPath: "   ",
          scope: "global",
        }).ok,
      ).toBe(false);

      expect(
        validateSkillInstallDraft({
          sourceKind: "git",
          gitUrl: "https://github.com/org/skills.git",
          gitSubpath: "skills/rust-review",
          scope: "repo",
          repoId: "repo_1",
        }),
      ).toEqual({ ok: true });

      expect(
        validateSkillInstallDraft({
          sourceKind: "git",
          gitUrl: "git@github.com:org/skills.git",
          scope: "global",
        }),
      ).toEqual({ ok: true });

      expect(
        validateSkillInstallDraft({
          sourceKind: "git",
          gitUrl: "--upload-pack=evil",
          scope: "global",
        }).ok,
      ).toBe(false);

      expect(
        validateSkillInstallDraft({
          sourceKind: "git",
          gitUrl: "https://github.com/org/skills.git",
          gitSubpath: "../escape",
          scope: "global",
        }).ok,
      ).toBe(false);

      expect(
        validateSkillInstallDraft({
          sourceKind: "inline",
          id: "../bad",
          content: "hello",
          scope: "global",
        }).ok,
      ).toBe(false);

      expect(
        validateSkillInstallDraft({
          sourceKind: "local",
          localPath: "/tmp/skill",
          scope: "repo",
        }).ok,
      ).toBe(false);
    });
  });

  describe("validateMcpServerDraft", () => {
    it("validates stdio and http drafts accurately", () => {
      expect(
        validateMcpServerDraft({
          id: "github-mcp",
          name: "GitHub MCP",
          transport: "stdio",
          command: "npx",
          argsLine: "-y @modelcontextprotocol/server-github",
          scope: "global",
        }),
      ).toEqual({ ok: true });

      expect(
        validateMcpServerDraft({
          id: "docs-http",
          name: "Docs HTTP",
          transport: "http",
          url: "https://mcp.example.com/v1",
          scope: "repo",
          repoId: "repo_1",
        }),
      ).toEqual({ ok: true });

      expect(
        validateMcpServerDraft({
          id: "",
          name: "No ID",
          transport: "stdio",
          command: "npx",
          scope: "global",
        }).ok,
      ).toBe(false);

      expect(
        validateMcpServerDraft({
          id: "bad/id",
          name: "Slash ID",
          transport: "stdio",
          command: "npx",
          scope: "global",
        }).ok,
      ).toBe(false);

      expect(
        validateMcpServerDraft({
          id: "missing-cmd",
          name: "Missing Command",
          transport: "stdio",
          command: "  ",
          scope: "global",
        }).ok,
      ).toBe(false);

      expect(
        validateMcpServerDraft({
          id: "bad-url",
          name: "Bad URL",
          transport: "http",
          url: "ftp://example.com/mcp",
          scope: "global",
        }).ok,
      ).toBe(false);

      expect(
        validateMcpServerDraft({
          id: "repo-missing",
          name: "Repo Missing",
          transport: "http",
          url: "https://mcp.example.com",
          scope: "repo",
        }).ok,
      ).toBe(false);
    });
  });

  describe("slugifyId & payload builders", () => {
    it("slugifies display names cleanly", () => {
      expect(slugifyId("  GitHub PR Helper!  ")).toBe("github-pr-helper");
      expect(slugifyId("---My_Tool.v2---")).toBe("my_tool.v2");
    });

    it("builds trimmed InstallSkillInput and UpsertManagedMcpServerInput payloads", () => {
      expect(
        buildInstallSkillInput({
          sourceKind: "git",
          id: " review-bot ",
          gitUrl: " https://github.com/org/repo.git ",
          gitSubpath: " skills/review ",
          scope: "repo",
          repoId: "repo_1",
        }),
      ).toEqual({
        sourceKind: "git",
        id: "review-bot",
        name: undefined,
        description: undefined,
        gitUrl: "https://github.com/org/repo.git",
        gitSubpath: "skills/review",
        scope: "repo",
        repoId: "repo_1",
        enabled: true,
      });

      expect(
        buildUpsertMcpServerInput(
          {
            id: " fs ",
            name: " Filesystem ",
            transport: "stdio",
            command: " npx ",
            argsLine: '-y @mcp/fs "/my docs"',
            envText: "LOG_LEVEL=info\n# ignore",
            secretEnvText: "API_TOKEN=shh",
            scope: "global",
          },
          { enabled: true, removeSecretKeys: ["OLD_TOKEN"] },
        ),
      ).toEqual({
        id: "fs",
        name: "Filesystem",
        description: undefined,
        transport: "stdio",
        command: "npx",
        args: ["-y", "@mcp/fs", "/my docs"],
        env: { LOG_LEVEL: "info" },
        secretEnv: { API_TOKEN: "shh" },
        removeSecretKeys: ["OLD_TOKEN"],
        enabled: true,
        scope: "global",
        repoId: undefined,
      });

      expect(
        buildUpsertMcpServerInput({
          id: "docs-http",
          name: "Docs HTTP",
          transport: "http",
          url: "https://mcp.example.com/mcp",
          headersText: "X-Org=prism\n# comment",
          secretEnvText: "Authorization=Bearer secret-tok",
          scope: "repo",
          repoId: "repo_1",
        }),
      ).toEqual({
        id: "docs-http",
        name: "Docs HTTP",
        description: undefined,
        transport: "http",
        url: "https://mcp.example.com/mcp",
        headers: { "X-Org": "prism" },
        secretEnv: { Authorization: "Bearer secret-tok" },
        enabled: true,
        scope: "repo",
        repoId: "repo_1",
      });
    });

    it("returns localized Chinese validation messages when zh=true", () => {
      const skillRes = validateSkillInstallDraft(
        { sourceKind: "inline", scope: "global", content: "" },
        true,
      );
      expect(skillRes.ok).toBe(false);
      if (!skillRes.ok) {
        expect(skillRes.error).toContain("Skill");
      }

      const mcpRes = validateMcpServerDraft(
        { id: "", name: "", transport: "stdio", scope: "global" },
        true,
      );
      expect(mcpRes.ok).toBe(false);
      if (!mcpRes.ok) {
        expect(mcpRes.error).toContain("MCP");
      }
    });
  });
});

describe("MCP variable editor",()=>{
  const form={id:"editor",name:"Editor",scope:"global",transport:"stdio",command:"node"} as const;
  it("round trips whitespace, equals signs and literal quotes in row values",()=>{
    expect(buildUpsertMcpServerInput({
      ...form,fields:[{key:"LOG",value:"  one=two  "}],secrets:[{key:"SPECIAL",value:"'x=y'"}]
    })).toMatchObject({env:{LOG:"  one=two  "},secretEnv:{SPECIAL:"'x=y'"}});
  });
  it("rejects duplicate entries, incomplete secrets, and credentials in ordinary fields",()=>{
    for(const invalid of [
      {fields:[{key:"LOG",value:"ok"}],secrets:[{key:"log",value:"other"}]},
      {fields:[{key:"API_TOKEN",value:"example"}]},
      {secrets:[{key:"PASS",value:""}]},
    ]) expect(validateMcpServerDraft({...form,...invalid},false).ok).toBe(false);
    const http={...form,transport:"http",url:"https://invalid.example/mcp"} as const;
    expect(validateMcpServerDraft({...http,url:http.url+"?x=1"},false).ok).toBe(false);
    const secrets=[{key:"REMOTE",value:"value"}];
    expect(validateMcpServerDraft({...http,secrets},false).ok).toBe(false);
    expect(validateMcpServerDraft({...http,secrets,fields:[{key:"Authorization",value:"Bearer ${REMOTE}"}]},false).ok).toBe(true);
  });
});
