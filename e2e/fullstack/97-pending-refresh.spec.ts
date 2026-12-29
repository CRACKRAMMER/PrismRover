import { test, expect } from "@playwright/test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PermissionRequest } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";

test("97 · unavailable approval storage keeps the workbench visible, marks it stale and recovers the original request once", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId, api }) => {
    await host.rpcCall("thread.setPolicy", {
      threadId,
      policy: "request_review",
    });
    api.enqueue(
      {
        kind: "sse_tool_call",
        id: "pending-1",
        name: "edit_file",
        args: {
          path: "src/app.ts",
          oldText: "export const VERSION = '1.0.0';",
          newText: "export const VERSION = '1.0.2';",
        },
      },
      { kind: "sse_text", chunks: ["Decision acknowledged once"] },
    );
    const read = async () =>
      (
        await host.rpcCall<{ permissions: PermissionRequest[] }>(
          "permission.list",
          { threadId, status: "all" },
        )
      ).permissions;
    const card = page.getByRole("region", { name: "Approval Required" });
    await host.rpcCall("thread.prompt", { threadId, text: "Bump version" });
    await expect(card).toBeVisible();
    const before = await read();
    expect(before).toHaveLength(1);
    const db = new DatabaseSync(join(host.dataDir, "proverd.db"));
    const retry = page.getByRole("button", {
      name: /Pending items may be out of date.*Retry/i,
    });
    try {
      db.exec("PRAGMA busy_timeout=5000");
      db.exec(
        "ALTER TABLE permissions RENAME TO permissions_temporarily_unavailable",
      );
      try {
        await expect(
          host.rpcCall("permission.list", { status: "all" }),
        ).rejects.toThrow();
        expect(await host.rpcCall("needsYou.list")).toMatchObject({
          stale: true,
          items: [],
        });
        await expect(host.rpcCall("thread.get", { threadId })).rejects.toThrow(
          /approvals unavailable/,
        );
        await expect(
          host.rpcCall("thread.get", { threadId, allowPartialDecisions: 1 }),
        ).rejects.toThrow(/approvals unavailable/);
        expect(
          await host.rpcCall("thread.get", {
            threadId,
            allowPartialDecisions: true,
          }),
        ).toMatchObject({
          thread: { id: threadId },
          pendingPermissions: null,
        });
        await page.reload();
        await expect(retry).toBeVisible({ timeout: 4500 });
        await expect(
          page.locator(".session-row").filter({ hasText: "Interaction tests" }),
        ).toBeVisible();
        await expect(page.locator("body")).not.toContainText(
          /429|rate limited|no such table/i,
        );
        await page.setViewportSize({ width: 390, height: 760 });
        await expect(retry).toBeVisible();
        await retry.click();
        await expect(retry).toBeEnabled();
        expect(api.requests).toHaveLength(1);
      } finally {
        db.exec(
          "ALTER TABLE permissions_temporarily_unavailable RENAME TO permissions",
        );
      }
    } finally {
      db.close();
    }
    await retry.click();
    await expect(retry).toHaveCount(0);
    await page.setViewportSize({ width: 1366, height: 860 });
    await page
      .locator(".session-row")
      .getByText("Interaction tests", { exact: true })
      .click();
    await expect(card).toHaveCount(1);
    expect(await read()).toEqual(before);
    await card.getByRole("button", { name: /Allow once/i }).click();
    await expect(card).toHaveCount(0);
    await expect(
      page.getByText("Decision acknowledged once", { exact: true }),
    ).toBeVisible();
    expect(api.requests).toHaveLength(2);
    expect((await read()).map((p) => p.id)).toEqual([before[0].id]);
  });
});

test("97 · a missing question list is not a successful refresh even when the alert summary is current", async ({
  page,
}) => {
  let failing = true;
  let dropped = 0;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const server = client.connectToServer();
    client.onMessage((raw) => {
      const request = JSON.parse(raw.toString());
      if (failing && request.method === "question.list") {
        dropped++;
        client.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            error: { code: -32603, message: "Questions unavailable" },
          }),
        );
        return;
      }
      server.send(raw);
    });
  });
  await withChat(page, async () => {
    const input = page
      .locator(".prompt-box [role=textbox][contenteditable=true]")
      .first();
    await input.fill("Original draft survives partial refresh");
    const retry = page.getByRole("button", {
      name: /Pending items may be out of date.*Retry/i,
    });
    await expect(retry).toBeVisible();
    expect(dropped).toBeGreaterThan(0);
    failing = false;
    await retry.click();
    await expect(retry).toHaveCount(0);
    await expect(input).toHaveText("Original draft survives partial refresh");
  });
});
