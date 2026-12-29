import { expect, test, type Page } from "@playwright/test";
import type { RpcResult } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";
import { pairDevice } from "../fixtures/proverd";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const id = "local-summary";
const input = {
  scope: "global",
  sourceKind: "inline",
  id,
  name: "Summary",
  content: "Use the monthly totals.",
};
async function hub(page: Page) {
  await page.getByRole("button", { name: /^Settings$/i }).click();
  await page.getByRole("button", { name: /^Skills & MCP$/i }).click();
  return page.getByTestId("skills-mcp-hub");
}

test("91 · paired clients and tools can view a managed skill without reading the host discovery index or install paths", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId }) => {
    const localPath = join(host.home, "host-private-origin.md");
    await writeFile(localPath, input.content);
    const { skill } = await host.rpcCall<RpcResult<"skill.install">>(
      "skill.install",
      { ...input, sourceKind: "local", content: "", localPath },
    );
    expect(skill.path).toBeTruthy();
    const peer = await pairDevice(host, "Read only", "view");
    const call = (tool: string) =>
      host.rpcCall<{ output: object }>("hub.agentTool", {
        threadId,
        tool,
        arguments: { id },
      });
    const inventory = await peer.call<RpcResult<"skill.list">>("skill.list", {
      includeExternal: true,
    });
    expect(inventory.externalCandidates).toBeUndefined();
    expect(inventory.skills.map((s) => s.id)).toContain(id);
    const data = await peer.call<RpcResult<"skill.read">>("skill.read", { id });
    expect(data.content).toContain(input.content);
    for (const output of [
      data,
      inventory,
      (await call("rover_skill_list")).output,
      (await call("rover_skill_read")).output,
    ]) {
      expect(JSON.stringify(output).includes(skill.path)).toBe(false);
      expect(JSON.stringify(output).includes(localPath)).toBe(false);
    }
    await host.rpcCall("skill.toggle", { id, enabled: false });
    await expect(call("rover_skill_read")).rejects.toThrow(
      /disabled|unavailable/,
    );
    expect(
      JSON.stringify((await call("rover_skill_list")).output),
    ).not.toContain(id);
    expect(
      (await host.rpcCall<RpcResult<"skill.read">>("skill.read", { id })).skill
        .enabled,
    ).toBe(false);
  });
});

test("91 · invalid skill mutations cannot enable or remove the global fallback", async ({
  page,
}) => {
  await withChat(page, async ({ host }) => {
    await host.rpcCall("skill.install", { ...input, enabled: false });
    for (const properties of [
      {},
      { enabled: "false" },
      { enabled: 1 },
      { enabled: null },
      { enabled: true, scope: false },
      { enabled: true, scope: "repo", repoId: "missing" },
    ]) {
      await expect(
        host.rpcCall("skill.toggle", { id, ...properties }),
      ).rejects.toThrow();
    }
    await expect(
      host.rpcCall("skill.remove", { id, scope: false }),
    ).rejects.toThrow();
    const { skill } = await host.rpcCall<RpcResult<"skill.read">>(
      "skill.read",
      { id },
    );
    expect(skill.enabled).toBe(false);
  });
});

test("91 · a damaged project skill index cannot reactivate a disabled skill or silently resolve its global namesake", async ({
  page,
}) => {
  await withChat(page, async ({ host, repoPath, threadId }) => {
    const { thread } = await host.rpcCall<RpcResult<"thread.get">>(
      "thread.get",
      { threadId },
    );
    const repoId = thread.repoId;
    await host.rpcCall("skill.install", input);
    await host.rpcCall("skill.install", {
      ...input,
      scope: "repo",
      repoId,
      content: "Disabled guidance.",
      enabled: false,
    });
    const panel = await hub(page);
    const row = panel.getByTestId("skill-row-" + id);
    await expect(row).toBeVisible();
    const lock = join(repoPath, ".prover", "skills", "lock.json");
    const saved = await readFile(lock);
    try {
      await writeFile(lock, "{");
      await expect(host.rpcCall("skill.list", { repoId })).rejects.toThrow(
        /index|lock/,
      );
      await expect(
        host.rpcCall("skill.read", { repoId, id }),
      ).rejects.toThrow();
      await expect(
        host.rpcCall("skill.install", { ...input, repoId, scope: "repo" }),
      ).rejects.toThrow();
      await expect(
        host.rpcCall("skill.remove", { id, repoId, scope: "repo" }),
      ).rejects.toThrow();
      expect(await readFile(lock, "utf8")).toBe("{");
      await panel.getByTestId("skills-refresh-btn").click();
      await expect(panel.getByRole("alert")).toContainText(/index|lock/i);
      await expect(row).toHaveCount(0);
    } finally {
      await writeFile(lock, saved);
    }
    await panel.getByTestId("skills-refresh-btn").click();
    await expect(row).toBeVisible();
    await expect(panel.getByRole("alert")).toHaveCount(0);
    const restored = await host.rpcCall<RpcResult<"skill.read">>("skill.read", {
      repoId,
      id,
    });
    expect(restored.skill.enabled).toBe(false);
    expect(restored.content).toContain("Disabled guidance.");
  });
});

test("91 · switching skill previews never renders a late reply under another name", async ({
  page,
}) => {
  let release: (() => void) | undefined;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const server = client.connectToServer();
    let pending: unknown;
    client.onMessage((raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === "skill.read" && msg.params?.id === id)
        pending = msg.id;
      server.send(raw);
    });
    server.onMessage((raw) => {
      const msg = JSON.parse(raw.toString());
      if (pending !== undefined && msg.id === pending && msg.result) {
        pending = undefined;
        release = () => client.send(raw);
      } else client.send(raw);
    });
  });
  await withChat(page, async ({ host }) => {
    await host.rpcCall("skill.install", input);
    await host.rpcCall("skill.install", {
      ...input,
      id: "another",
      name: "Another",
      content: "Only this text.",
    });
    const panel = await hub(page);
    await panel.getByTestId("skill-preview-" + id).click();
    await expect.poll(() => Boolean(release)).toBe(true);
    await panel.getByTestId("skill-preview-another").click();
    const pane = panel.getByTestId("skill-preview-pane-another");
    await expect(pane).toContainText("Only this text.");
    release!();
    // Opening the neighbouring tab gives the delayed RPC a full browser round trip.
    await panel.getByTestId("hub-tab-mcp").click();
    await panel.getByTestId("hub-tab-skills").click();
    await expect(pane).toContainText("Only this text.");
    await expect(pane).not.toContainText(input.content);
  });
});

test("91 · local removal needs a separate confirmation for both managed files and MCP configuration", async ({
  page,
}) => {
  await withChat(page, async ({ host }) => {
    await host.rpcCall("skill.install", input);
    const server = {
      id: "totals",
      name: "Totals",
      transport: "stdio",
      command: process.execPath,
      enabled: false,
    };
    await host.rpcCall("mcp.registryUpsert", { server });
    const panel = await hub(page);
    for (const [tab, key, trigger] of [
      ["skills", id, "skill-remove-"],
      ["mcp", "totals", "mcp-delete-"],
    ]) {
      await panel.getByTestId("hub-tab-" + tab).click();
      const button = panel.getByTestId(trigger + key);
      await button.click();
      await panel.getByTestId("hub-cancel-removal").click({ timeout: 3000 });
      await expect(button).toBeVisible();
      await button.click();
      await panel.getByTestId("hub-confirm-removal").click();
      await expect(button).toHaveCount(0);
    }
    await expect(host.rpcCall("skill.read", { id })).rejects.toThrow();
    const result = await host.rpcCall<RpcResult<"mcp.registryList">>(
      "mcp.registryList",
      {},
    );
    expect(result.servers).toHaveLength(0);
  });
});

test("91 · the Hub preserves edits if a skill changes after a removal prompt or another install uses its id", async ({
  page,
}) => {
  await withChat(page, async ({ host }) => {
    const { skill } = await host.rpcCall<RpcResult<"skill.install">>(
      "skill.install",
      input,
    );
    const panel = await hub(page);
    await panel.getByTestId("skill-remove-" + id).click();
    const asset = join(skill.path, "notes.md");
    await writeFile(asset, "Working draft");
    await panel.getByTestId("hub-confirm-removal").click();
    await expect(
      page.getByText(/files changed|local edits/i).first(),
    ).toBeVisible();
    expect(await readFile(asset, "utf8")).toBe("Working draft");
    await expect(
      host.rpcCall("skill.install", { ...input, content: "new contents" }),
    ).rejects.toThrow();
    await expect(host.rpcCall("skill.remove", { id })).rejects.toThrow();
    expect(await readFile(asset, "utf8")).toBe("Working draft");
  });
});

test("91 · create-only installation and guarded toggles cannot replace or remove a newer skill record", async ({
  page,
}) => {
  await withChat(page, async ({ host }) => {
    const { skill } = await host.rpcCall<RpcResult<"skill.install">>(
      "skill.install",
      input,
    );
    const expectedUpdatedAt = skill.updatedAt;
    await expect(
      host.rpcCall("skill.install", {
        ...input,
        content: "Changed",
        createOnly: true,
      }),
    ).rejects.toThrow();
    const version = await host.rpcCall<RpcResult<"skill.toggle">>(
      "skill.toggle",
      { id, enabled: false, expectedUpdatedAt },
    );
    await expect(
      host.rpcCall("skill.toggle", { id, enabled: true, expectedUpdatedAt }),
    ).rejects.toThrow();
    await expect(
      host.rpcCall("skill.remove", { id, expectedUpdatedAt }),
    ).rejects.toThrow();
    expect(
      (await host.rpcCall<RpcResult<"skill.read">>("skill.read", { id })).skill,
    ).toMatchObject({ enabled: false, updatedAt: version.skill.updatedAt });
    await host.rpcCall("skill.remove", {
      id,
      expectedUpdatedAt: version.skill.updatedAt,
    });
  });
});
