import { expect, test, type Page } from "@playwright/test";
import type { RpcResult } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";

const server = {
  id: "totals",
  name: "Original",
  transport: "stdio",
  command: process.execPath,
  enabled: false,
};
async function hub(page: Page) {
  await page.getByRole("button", { name: /^Settings$/i }).click();
  await page.getByRole("button", { name: /^Skills & MCP$/i }).click();
  const panel = page.getByTestId("skills-mcp-hub");
  await panel.getByTestId("hub-tab-mcp").click();
  return panel;
}
test("92 · MCP settings fail closed on private record damage and recover after repair", async ({
  page,
}) => {
  await withChat(page, async ({ host }) => {
    await host.rpcCall("mcp.registryUpsert", {
      server: { ...server, secretEnv: { TEST_BINDING: "fixture-value" } },
    });
    const panel = await hub(page);
    const row = panel.getByTestId("mcp-row-totals");
    await expect(row).toContainText("TEST_BINDING");
    const path = join(host.dataDir, "mcp_secrets.json");
    const bytes = await readFile(path);
    try {
      await writeFile(path, "{");
      await panel.getByTestId("mcp-refresh-btn").click();
      await expect(panel.getByRole("alert")).toContainText("MCP");
      await expect(row).toHaveCount(0);
      await expect(
        host.rpcCall("mcp.registryDelete", { id: "totals" }),
      ).rejects.toThrow(/MCP/);
      await expect(
        host.rpcCall("mcp.registryUpsert", { server }),
      ).rejects.toThrow(/MCP/);
      expect((await readFile(path, "utf8")) === "{").toBe(true);
    } finally {
      await writeFile(path, bytes);
    }
    await panel.getByTestId("mcp-refresh-btn").click();
    await expect(row).toContainText("TEST_BINDING");
    await expect(panel.getByRole("alert")).toHaveCount(0);
    await expect(row).not.toContainText("fixture-value");
  });
});

test("92 · editing an MCP registration in another window cannot undo revocation or recreate a removed server", async ({
  page,
}) => {
  await withChat(page, async ({ host }) => {
    const saved = await host.rpcCall<RpcResult<"mcp.registryUpsert">>(
      "mcp.registryUpsert",
      { server: { ...server, enabled: true } },
    );
    const panel = await hub(page);
    const row = panel.getByTestId("mcp-row-totals");
    await panel.getByTestId("mcp-edit-totals").click();
    await panel.getByTestId("mcp-input-name").fill("Original draft");
    await host.rpcCall("mcp.registryUpsert", {
      server: { ...server, name: "Newer" },
    });
    await expect(row).toContainText("Newer");
    await panel.getByTestId("mcp-upsert-submit").click();
    await expect(panel.getByTestId("mcp-upsert-error")).toContainText(
      /changed|stale|reload/i,
    );
    await expect(panel.getByTestId("mcp-input-name")).toHaveValue(
      "Original draft",
    );
    const expectedUpdatedAt = saved.server.updatedAt;
    await expect(
      host.rpcCall("mcp.registryDelete", { id: server.id, expectedUpdatedAt }),
    ).rejects.toThrow();
    await expect(
      host.rpcCall("mcp.registryUpsert", { server, expectedUpdatedAt }),
    ).rejects.toThrow();
    await expect(
      host.rpcCall("mcp.registryUpsert", { server, expectedUpdatedAt: null }),
    ).rejects.toThrow();
    const data = await host.rpcCall<RpcResult<"mcp.registryList">>(
      "mcp.registryList",
      {},
    );
    expect(data.servers[0]).toMatchObject({ name: "Newer", enabled: false });
    await host.rpcCall("mcp.registryDelete", { id: server.id });
    await expect(row).toHaveCount(0);
    await panel.getByTestId("mcp-upsert-submit").click();
    await expect(panel.getByTestId("mcp-upsert-error")).toBeVisible();
    await expect(
      host.rpcCall("mcp.registryUpsert", { server, expectedUpdatedAt }),
    ).rejects.toThrow();
    expect(
      (
        await host.rpcCall<RpcResult<"mcp.registryList">>(
          "mcp.registryList",
          {},
        )
      ).servers,
    ).toHaveLength(0);
  });
});

test("92 · MCP contention blocks writes, then Refresh restores the committed server without leaking secrets", async ({
  page,
}) => {
  await withChat(page, async ({ host }) => {
    const { server: saved } = await host.rpcCall<RpcResult<"mcp.registryUpsert">>(
      "mcp.registryUpsert",
      { server: { ...server, secretEnv: { TEST_BINDING: "local-only" } } },
    );
    const panel = await hub(page);
    const row = panel.getByTestId("mcp-row-totals");
    const refresh = panel.getByTestId("mcp-refresh-btn");
    await expect(row).toContainText("TEST_BINDING");

    // Exercise a real second owner, limited to the disposable host. Wait
    // for an explicit lock acknowledgement and release it by closing stdin.
    const holder = spawn(
      process.env.PRISM_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3"),
      ["-I", "-B", "-c", `
import os, sys
with open("mcp_registry.lock", "r+b") as lock:
    if os.name == "nt":
        import msvcrt
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    print("ready", flush=True)
    sys.stdin.buffer.read(1)
`],
      {
        cwd: host.dataDir,
        env: {
          HOME: host.home,
          TMPDIR: host.home,
          USERPROFILE: host.home,
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
        },
        timeout: 45_000,
      },
    );
    const stopped = once(holder, "close");
    try {
      const [message] = await Promise.race([
        once(holder.stdout, "data", { signal: AbortSignal.timeout(10_000) }),
        stopped.then(() => {
          throw new Error("MCP lock fixture stopped before acquiring the lock");
        }),
      ]);
      expect(message.toString().trim()).toBe("ready");
      await refresh.click();
      await expect(panel.getByRole("alert")).toContainText("Another MCP update");
      await expect(row).toHaveCount(0);
      await expect(host.rpcCall("mcp.registryUpsert", {
        server: { ...server, name: "Must not replace" },
        expectedUpdatedAt: saved.updatedAt,
      })).rejects.toThrow(/MCP/);
    } finally {
      holder.stdin.end();
      await stopped;
    }
    expect(holder.exitCode).toBe(0);
    await refresh.click();
    await expect(panel.getByRole("alert")).toHaveCount(0);
    await expect(row).toContainText("Original");
    await expect(row).toContainText("TEST_BINDING");
    await expect(panel).not.toContainText("local-only");
    const latest = await host.rpcCall<RpcResult<"mcp.registryList">>("mcp.registryList", {});
    expect(latest.servers).toHaveLength(1);
    expect(latest.servers[0].updatedAt).toBe(saved.updatedAt);
    expect(JSON.stringify(latest).includes("local-only")).toBe(false);
  });
});
