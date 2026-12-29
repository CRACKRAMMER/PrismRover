import { test, expect } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import { prepareFakeBinary } from "../fixtures/webServer";

test("38 · an old snapshot never blanks the current stream or its stop button", async ({
  page,
}) => {
  let target = "",
    deliver: (() => void) | undefined,
    delivered = false,
    lagging = false;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const host = client.connectToServer();
    let delayedId: unknown;
    client.onMessage((raw) => {
      const req = JSON.parse(raw.toString());
      if (
        target &&
        !lagging &&
        req.method === "thread.get" &&
        req.params.threadId === target
      ) {
        delayedId = req.id;
        lagging = true;
      }
      host.send(raw);
    });
    host.onMessage((raw) => {
      const msg = JSON.parse(raw.toString());
      if (delayedId !== undefined && msg.id === delayedId) {
        delayedId = undefined;
        deliver = () => {
          client.send(raw);
          delivered = true;
        };
        return;
      }
      client.send(raw);
    });
  });
  await withChat(page, async ({ host, create }) => {
    const path = await prepareFakeBinary(host.home, "fakeCodexServer.mjs");
    await host.rpcCall("agent.setCliOverride", { providerId: "codex", path });
    target = await create("Late snapshot", {
      provider: "codex",
      profileId: "",
      policy: "auto",
    });
    await page
      .locator(".session-row")
      .getByText("Late snapshot", { exact: true })
      .click();
    await expect.poll(() => !!deliver).toBe(true);
    await host.rpcCall("thread.prompt", {
      threadId: target,
      text: "STEERING_TEST hold",
    });
    const stream = page.locator(".streaming-reply");
    await expect(stream).toContainText("Ready for a correction");
    deliver!();
    expect(delivered).toBe(true);
    // Follow a newer, authoritative round trip with another host event.
    const { thread } = await host.rpcCall<{ thread: { turnCount: number } }>(
      "thread.get",
      { threadId: target },
    );
    expect(thread.turnCount).toBe(1);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await expect(stream).toContainText("Ready for a correction", {
      timeout: 1800,
    });
    await page.locator(".stop-turn").click();
    await expect(stream).toHaveCount(0);
  });
});

test("38 · reselect restores a missed approval from thread.get and retires it on decision", async ({
  page,
}) => {
  let missed = false;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const host = client.connectToServer();
    host.onMessage((raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === "permission.requested") {
        missed = true;
        return;
      }
      client.send(raw);
    });
  });
  await withChat(page, async ({ host, create, api }) => {
    const threadId = await create("Missing approval", {
      policy: "request_review",
    });
    api.enqueue(
      {
        kind: "sse_tool_call",
        id: "test-recover",
        name: "edit_file",
        args: {
          path: "src/app.ts",
          oldText: "export const VERSION = '1.0.0';",
          newText: "export const VERSION = '1.0.1';",
        },
      },
      { kind: "sse_text", chunks: ["Reviewed after reconnect"] },
    );
    await host.rpcCall("thread.prompt", { threadId, text: "Bump version" });
    await expect.poll(() => missed).toBe(true);
    await page
      .locator(".session-row")
      .getByText("Missing approval", { exact: true })
      .click();
    const approval = page.getByRole("region", { name: "Approval Required" });
    await expect(approval).toBeVisible({ timeout: 2200 });
    await approval.getByRole("button", { name: /Allow once/i }).click();
    await expect(approval).toHaveCount(0);
    await expect(
      page.getByText("Reviewed after reconnect", { exact: true }),
    ).toBeVisible();
  });
});

test("38 · byte-limited pages keep the newest turn after reconnecting to a large conversation", async ({
  page,
}) => {
  const seen: number[] = [];
  page.on("websocket", (ws) =>
    ws.on("framesent", ({ payload }) => {
      const request = JSON.parse(payload.toString());
      if (request.method === "thread.events")
        seen.push(request.params.afterEventId);
    }),
  );
  await withChat(page, async ({ host }) => {
    const {
      worktrees: [wt],
    } = await host.rpcCall<{ worktrees: { id: string; repoId: string }[] }>(
      "worktree.list",
    );
    const messages = Array.from({ length: 18 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      text: i === 17 ? "PAGE_TAIL_38" : "    " + '"a" '.repeat(5600),
    }));
    const { thread } = await host.rpcCall<{ thread: { id: string } }>(
      "thread.import",
      {
        worktreeId: wt.id,
        repoId: wt.repoId,
        title: "Large conversation",
        provider: "api",
        messages,
      },
    );
    const params = { threadId: thread.id };
    const { events, hasMore } = await host.rpcCall<{
      events: { eventId: number }[];
      hasMore?: boolean;
    }>("thread.get", params);
    expect(hasMore).toBe(true);
    expect(events.length).toBeLessThan(messages.length);
    await page.reload();
    await page
      .locator(".session-row")
      .getByText("Large conversation", { exact: true })
      .click();
    await expect.poll(() => seen).toContain(events.at(-1)!.eventId);
    await expect(page.getByText("PAGE_TAIL_38", { exact: true })).toBeVisible();
  });
});

test("38 · a late desk refresh cannot remove a chat or delete the draft created after its request", async ({
  page,
}) => {
  let trigger: (() => void) | undefined;
  let deliver: (() => void) | undefined;
  let armed = false;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const host = client.connectToServer();
    let heldId: unknown;
    client.onMessage((raw) => {
      const req = JSON.parse(raw.toString());
      if (req.method === "thread.list") {
        trigger = () =>
          client.send(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "desk.changed",
              params: { version: 0 },
            }),
          );
        if (armed) {
          heldId = req.id;
          armed = false;
        }
      }
      host.send(raw);
    });
    host.onMessage((raw) => {
      const event = JSON.parse(raw.toString());
      if (heldId !== undefined && heldId === event.id) {
        heldId = undefined;
        deliver = () => client.send(raw);
      } else client.send(raw);
    });
  });
  await withChat(page, async ({ create, api }) => {
    const title = "Created after request";
    const row = page.locator(".session-row").getByText(title, { exact: true });
    armed = true;
    trigger!();
    await expect.poll(() => !!deliver).toBe(true);
    await create(title);
    await row.click();
    const editor = page.locator(".prompt-box [contenteditable=true]");
    await editor.fill("New work kept locally");
    await expect
      .poll(() =>
        page.evaluate(() =>
          Object.keys(localStorage).some(
            (k) =>
              k.startsWith("prism.rover.v1.messages.") &&
              localStorage.getItem(k)?.includes("New work kept locally"),
          ),
        ),
      )
      .toBe(true);
    deliver!();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await expect(row).toBeVisible({ timeout: 1200 });
    await page.reload();
    await row.click();
    await expect(editor).toHaveText("New work kept locally", { timeout: 1500 });
    expect(api.requests).toHaveLength(0);
  });
});
