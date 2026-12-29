import { expect, it } from "vitest";
import type {
  ContextHubSnapshot,
  ToolCatalogEntry,
} from "@prism-rover/protocol";
import { toolInventory, filterInventory } from "./toolInventory.logic";

const legacy: ContextHubSnapshot = {
  globalMemories: [],
  repoMemories: [],
  estimatedPinnedTokens: 0,
  discoveredFiles: [],
  skills: [
    { name: "/plan", category: "builtin", provider: "codex", description: "" },
    {
      name: "/demo",
      category: "skill",
      provider: "codex",
      description: "demo",
    },
    {
      name: "/Demo",
      category: "skill",
      provider: "claude_code",
      description: "same",
    },
    {
      name: "/demo",
      category: "skill",
      provider: "api",
      description: "Release",
      repoId: "b",
      repoName: "Beta",
    },
  ],
  mcpTools: ["ask_user_question"],
};
it("never counts builtins as skills or infers a permission for a legacy entry", () => {
  const rows = toolInventory(legacy, false);
  expect(rows).toHaveLength(3);
  expect(filterInventory(rows, "", "readonly")).toEqual([]);
  expect(filterInventory(rows, "", "mcp")[0].mode).toBe("unknown");
  expect(filterInventory(rows, "", "api")).toEqual([]);
  expect(filterInventory(rows, "demo", "skills")).toHaveLength(2);
  expect(filterInventory(rows, "beta DEMO", "all")[0].description).toBe(
    "Release",
  );
  expect(filterInventory(rows, "", "skills")[0].scope).toBe("Unknown scope");
});
it("takes scopes, channels and policy from the wire for both known and new tools", () => {
  const future: ToolCatalogEntry = {
    name: "new_operation",
    scope: "rover",
    description: "Limited",
    channels: ["api", "mcp"],
    allowedInReadOnly: false,
    requiresHostApproval: true,
  };
  const hub = {
    ...legacy,
    toolCatalog: [
      future,
      {
        ...future,
        name: "read_file",
        scope: "session" as const,
        allowedInReadOnly: true,
        requiresHostApproval: false,
        channels: ["api" as const],
      },
    ],
  };
  const items = toolInventory(hub, true);
  expect(filterInventory(items, "审批", "host").map((r) => r.name)).toEqual([
    "new_operation",
  ]);
  expect(filterInventory(items, "Rover limited", "mcp")).toHaveLength(1);
  expect(filterInventory(items, "读取", "readonly")[0].name).toBe("read_file");
  expect(filterInventory(items, "", "api")).toHaveLength(2);
  expect(items.some((i) => i.name === "ask_user_question")).toBe(false);
  expect(toolInventory(null, false)).toEqual([]);
});
