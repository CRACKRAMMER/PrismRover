import { test, expect } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import type { RpcResult } from "../../packages/protocol/schema";

test("128 · settings scan host folders on request and support source, scope and transport filters", async ({
  page,
}) => {
  const scans: boolean[] = [];
  page.on("websocket", (ws) =>
    ws.on("framesent", ({ payload }) => {
      const req = JSON.parse(payload.toString());
      if (req.method === "skill.list") scans.push(req.params?.includeExternal === true);
    }),
  );
  await withChat(page, async ({ host }) => {
    const server = { transport: "stdio", command: "node", enabled: false };
    const {
      worktrees: [{ repoId }],
    } = await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
    await host.rpcCall("mcp.registryUpsert", {
      server: { ...server, id: "common", name: "Shared", scope: "global" },
    });
    await host.rpcCall("mcp.registryUpsert", {
      server: { ...server, id: "private", name: "Project tools", scope: "repo", repoId },
    });
    await host.rpcCall("skill.install", {
      id: "local-skill",
      scope: "global",
      sourceKind: "inline",
      name: "Local skill",
      content: "Documentation",
    });
    await page.keyboard.press("Control+,");
    await page.getByTestId("settings-group-skills").click();
    const hub = page.getByTestId("skills-mcp-hub");
    await expect(hub.getByTestId("skill-row-local-skill")).toBeVisible();
    await hub.locator(".rover-choice").first().click();
    await page.getByText("Git", { exact: true }).last().click();
    await expect(hub.getByTestId("skill-row-local-skill")).toHaveCount(0);
    expect(scans).not.toContain(true);
    await hub.getByTestId("external-skills-toggle").click();
    await expect.poll(() => scans.includes(true)).toBe(true);
    await hub.getByRole("tab", { name: /Skills/ }).press("ArrowRight");
    await expect(hub.getByTestId("hub-tab-mcp")).toBeFocused();
    await expect(hub.getByTestId("mcp-row-common")).toBeVisible();
    await hub.getByTestId("mcp-scope-filter-repo").click();
    await expect(hub.getByTestId("mcp-row-common")).toHaveCount(0);
    await expect(hub.getByTestId("mcp-row-private")).toBeVisible();
    await hub.getByTestId("mcp-search-input").fill("Shared");
    await expect(hub.getByText("No matching MCP servers.")).toBeVisible();
    await hub.getByTestId("mcp-scope-filter-all").click();
    await expect(hub.getByTestId("mcp-row-common")).toBeVisible();
    await hub.locator(".rover-choice").first().click();
    await page.getByText("HTTP", { exact: true }).last().click();
    await expect(hub.getByTestId("mcp-row-common")).toHaveCount(0);
    await hub.getByTestId("hub-tab-mcp").press("End");
    await expect(hub.getByTestId("hub-tab-contributions")).toBeFocused();
    await hub.getByRole("button", { name: "Manage plugins" }).click();
    await expect(page.getByTestId("plugin-settings")).toBeVisible();
  });
});

test("128 · MCP rows round-trip values, guard changes, hide secrets, prevent credential mixups and leave no secret on reopen", async ({
  page,
}) => {
  await withChat(page, async ({ host }) => {
    await page.keyboard.press("Control+,");
    await page.getByTestId("settings-group-skills").click();
    const hub = page.getByTestId("skills-mcp-hub");
    await hub.getByTestId("hub-tab-mcp").click();
    await hub.getByTestId("mcp-add-toggle").click();
    await hub.getByTestId("mcp-input-name").fill("Row values");
    await hub.getByTestId("mcp-input-id").fill("values");
    await hub.getByTestId("mcp-input-command").fill("node");
    await hub.getByTestId("mcp-add-env").click();
    await hub.getByTestId("mcp-env-name-0").fill("API_TOKEN");
    await hub.getByTestId("mcp-env-value-0").fill(" x=y ");
    await hub.getByTestId("mcp-upsert-submit").click();
    await expect(hub.getByTestId("mcp-upsert-error")).toContainText("write-only");
    await hub.getByTestId("mcp-env-name-0").fill("OPTION");
    await hub.getByTestId("mcp-add-secret").click();
    await hub.getByTestId("mcp-secret-name-0").fill("API_TOKEN");
    const secret = hub.getByTestId("mcp-secret-value-0");
    await expect(secret).toHaveAttribute("type", "password");
    await secret.fill("offline-private-value");
    await hub.getByTestId("mcp-transport-http").click();
    await expect(hub.getByTestId("mcp-upsert-error")).toContainText("before changing transport");
    await hub.getByTestId("hub-tab-skills").click();
    await page.getByRole("button", { name: "Keep editing" }).click();
    await expect(secret).toHaveValue("offline-private-value");
    await hub.getByTestId("mcp-upsert-submit").click();
    await expect(hub.getByTestId("mcp-row-values")).toBeVisible();
    const list = await host.rpcCall<RpcResult<"mcp.registryList">>("mcp.registryList", {});
    expect(list.servers[0]).toMatchObject({ secretKeys: ["API_TOKEN"], env: { OPTION: " x=y " } });
    expect(JSON.stringify(list)).not.toContain("offline-private-value");
    await hub.getByTestId("mcp-edit-values").click();
    await expect(secret).toHaveCount(0);
    await expect(hub.getByTestId("mcp-env-value-0")).toHaveValue(" x=y ");
    await hub.getByTestId("mcp-add-secret").click();
    await expect(secret).toHaveValue("");
    await secret.fill("unsaved");
    await hub.getByTestId("hub-tab-skills").click();
    await page.getByRole("button", { name: "Discard changes" }).click();
    await hub.getByTestId("hub-tab-mcp").click();
    await expect(secret).toHaveCount(0);
  });
});
