import { test, expect } from "@playwright/test";
import { mcpCli } from "../fixtures/mcpCli";
import { getFreePort } from "../fixtures/proverd";
import { withChat } from "../fixtures/chat";
import { prepareFakeBinary } from "../fixtures/webServer";

test("39 · native requests have typed, single-use approvals and reject stale or unknown commands", async ({
  page,
}) => {
  await withChat(page, async ({ host, create }) => {
    const path = await prepareFakeBinary(host.home, "fakeCodexServer.mjs");
    await host.rpcCall("agent.setCliOverride", { providerId: "codex", path });
    const threadId = await create("Native requests", {
      provider: "codex",
      profileId: "",
      policy: "auto",
    });
    await page
      .locator(".session-row")
      .getByText("Native requests", { exact: true })
      .click();
    await host.rpcCall("thread.prompt", {
      threadId,
      text: "STEERING_TEST approvals",
    });
    const approval = page.getByRole("region", { name: "Approval Required" });
    await expect(approval).toContainText("printf fixture-only", {
      timeout: 4000,
    });
    await expect(
      approval.getByRole("button", { name: /always|in this chat/i }),
    ).toHaveCount(0);
    const {
      permissions: [permission],
    } = await host.rpcCall<{ permissions: { id: string; single: boolean }[] }>(
      "permission.list",
      { threadId },
    );
    expect(permission.single).toBe(true);
    await expect(
      host.rpcCall("permission.resolve", {
        permissionId: permission.id,
        decision: "allow_always",
      }),
    ).rejects.toThrow();
    await approval.getByRole("button", { name: "Deny", exact: true }).click();
    await approval.locator(".decision-negative").click();
    await expect(approval).toContainText("Confirm this inspection");
    await expect(approval).toContainText("fixture/inspect");
    await expect(
      approval.getByRole("button", { name: /always|in this chat/i }),
    ).toHaveCount(0);
    await approval.getByRole("button", { name: "Allow Once" }).click();
    await expect(page.locator(".thread-events")).toContainText(
      "Only the reviewed tool was allowed once",
    );
    await expect(approval).toHaveCount(0);
  });
});

test("39 · bound MCP preview and checkpoint tools respect session policy and scope", async ({
  page,
}) => {
  await withChat(page, async ({ host, create, threadId, api }) => {
    const {
      worktrees: [{ id: worktreeId }],
    } = await host.rpcCall<{ worktrees: { id: string }[] }>("worktree.list");
    const auto = await create("Preview permission", { policy: "auto" });
    const port = await getFreePort();
    const ask = mcpCli(host, auto, worktreeId, "open_preview", { port });
    const pending = () =>
      host
        .rpcCall<{
          permissions: { id: string; single: boolean }[];
        }>("permission.list", { threadId: auto })
        .then((r) => r.permissions);
    await expect.poll(async () => (await pending()).length).toBe(1);
    const [perm] = await pending();
    expect(perm.single).toBe(true);
    await host.rpcCall("permission.resolve", {
      permissionId: perm.id,
      decision: "deny",
    });
    expect((await ask).isError).toBe(true);
    const ports = () =>
      host
        .rpcCall<{
          forwards: { remotePort: number }[];
        }>("port.list", { worktreeId })
        .then((r) => r.forwards);
    expect(await ports()).toHaveLength(0);
    for (const args of [
      { port: host.port },
      { port, shareWithDevices: true },
    ]) {
      expect(
        (await mcpCli(host, threadId, worktreeId, "open_preview", args))
          .isError,
      ).toBe(true);
    }
    expect(
      (await mcpCli(host, threadId, worktreeId, "open_preview", { port }, true))
        .isError,
    ).toBe(true);
    expect(await ports()).toHaveLength(0);
    expect(
      (await mcpCli(host, threadId, worktreeId, "open_preview", { port }))
        .isError,
    ).toBe(false);
    expect(await ports()).toMatchObject([{ remotePort: port }]);
    expect(
      (
        await mcpCli(host, threadId, worktreeId, "create_checkpoint", {
          summary: "MCP manual snapshot",
        })
      ).isError,
    ).toBe(false);
    await expect(
      host.rpcCall("checkpoint.create", { threadId, worktreeId: "different" }),
    ).rejects.toThrow();
    await expect(
      host.rpcCall("checkpoint.create", { threadId, worktreeId, turn: 1 }),
    ).rejects.toThrow();
    const { checkpoints } = await host.rpcCall<{
      checkpoints: { summary: string; turn: number }[];
    }>("thread.get", { threadId });
    expect(checkpoints).toMatchObject([
      { turn: 0, summary: "MCP manual snapshot" },
    ]);
    api.enqueue(
      {
        kind: "sse_tool_call",
        name: "read_diff_comments",
        args: { threadId: auto },
      },
      { kind: "sse_text", chunks: ["Scoped review check complete"] },
    );
    await host.rpcCall("thread.prompt", {
      threadId,
      text: "Inspect inline comments",
    });
    await expect(page.locator(".thread-events")).toContainText(
      "Scoped review check complete",
    );
    expect(JSON.stringify(api.requests.at(-1)?.body.messages)).toContain(
      "scoped to the active conversation",
    );
  });
});
