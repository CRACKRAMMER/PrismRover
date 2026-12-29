import { test, expect, type Page } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import type { RpcResult } from "../../packages/protocol/schema";

// Throw away only a genuine daemon success. A mock returning a timeout before
// SQLite commits would not cover duplicate sends or billing after reconnect.
async function loseReceipt(
  page: Page,
  operation:
    | "thread.create"
    | "thread.prompt"
    | "queue"
    | "interrupt"
    | "update_queue",
) {
  const trace = {
    edits: [] as string[],
    creates: [] as string[],
    prompts: [] as string[],
    lookups: [] as string[],
    dropped: false,
  };
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const server = client.connectToServer();
    let drop: unknown;
    client.onMessage((raw) => {
      const req = JSON.parse(raw.toString());
      if (req.method === "thread.create")
        trace.creates.push(req.params.commandId);
      if (req.method === "thread.prompt")
        trace.prompts.push(req.params.requestId);
      if (req.method === "command.lookup")
        trace.lookups.push(req.params.commandId);
      if (req.method === "desk.edit" && req.params.action === operation)
        trace.edits.push(req.params.commandId);
      if (
        !trace.dropped &&
        (req.method === operation ||
          (req.method === "desk.edit" && req.params.action === operation))
      )
        drop = req.id;
      server.send(raw);
    });
    server.onMessage((raw) => {
      const reply = JSON.parse(raw.toString());
      if (
        drop !== undefined &&
        reply.id === drop &&
        reply.result &&
        !trace.dropped
      ) {
        trace.dropped = true;
        drop = undefined;
        return;
      }
      client.send(raw);
    });
  });
  return trace;
}

async function openBlank(page: Page) {
  const start = page.locator(".starter [role=textbox]");
  if (!(await start.isVisible())) {
    await page
      .locator(".session-row")
      .getByText("Interaction tests", { exact: true })
      .click();
    await page.locator("header.thread-head h2").click();
    await page.keyboard.press("Control+n");
  }
  await expect(start).toBeVisible();
  return start;
}

for (const operation of ["thread.create", "thread.prompt"] as const) {
  test(
    "73 · first message survives a lost " +
      operation +
      " receipt and reload without a second conversation",
    async ({ page }) => {
      const trace = await loseReceipt(page, operation);
      await withChat(page, async ({ host, threadId, api }) => {
        const others = async () =>
          (
            await host.rpcCall<RpcResult<"thread.list">>("thread.list")
          ).threads.filter((t) => t.id !== threadId);
        const first = await openBlank(page);
        await first.fill("Is the report ready?");
        await first.press("Enter");
        await expect.poll(() => trace.dropped).toBe(true);
        await page.reload();
        const restored = await openBlank(page);
        await expect.poll(() => trace.lookups.length).toBeGreaterThan(0);
        if (operation === "thread.create") {
          await expect(restored).toContainText("Is the report ready?");
          expect(api.requests).toHaveLength(0);
          await restored.press("Enter");
          await expect.poll(() => trace.creates.length).toBe(2);
        } else await expect(restored).toBeEmpty();
        await expect
          .poll(async () => (await others()).map((t) => t.turnCount))
          .toEqual([1]);
        expect(new Set(trace.creates).size).toBe(1);
        expect(trace.creates[0]).toMatch(/^thr_[a-f0-9]{32}$/);
        expect(trace.prompts).toEqual([
          trace.creates[0].replace(/^thr_/, "send_"),
        ]);
        expect(trace.lookups).toContain(trace.prompts[0]);
        await expect
          .poll(() => api.requests.filter((r) => r.method === "POST").length)
          .toBe(1);
      });
    },
  );
}

test("73 · lost prompt receipt reconciles the right shelf item and never clears the next draft", async ({
  page,
}) => {
  const trace = await loseReceipt(page, "thread.prompt");
  await withChat(page, async ({ host, threadId }) => {
    const count = async () =>
      (await host.rpcCall<RpcResult<"thread.get">>("thread.get", { threadId }))
        .thread.turnCount;
    const input = page.locator(".compose-wrap [contenteditable=true]").first();
    await input.fill("Keep this on the shelf");
    await input.press("Control+Shift+s");
    await input.fill("First submitted message");
    await input.press("Enter");
    await expect.poll(() => trace.dropped).toBe(true);
    await input.fill("New unsubmitted draft");
    await expect(input).toContainText("New unsubmitted draft");
    await page.reload();
    await page
      .locator(".session-row")
      .getByText("Interaction tests", { exact: true })
      .click();
    await expect(input).toContainText("New unsubmitted draft");
    const shelf = page.getByRole("button", { name: "Open prompt stash" });
    await expect.poll(() => trace.lookups).toContain(trace.prompts[0]);
    await expect(shelf).toHaveText("1");
    await shelf.click();
    await expect(
      page.getByRole("button", { name: /Keep this on the shelf/ }),
    ).toBeVisible();
    await shelf.click();
    await expect.poll(count).toBe(1);
    expect(trace.prompts).toHaveLength(1);
    await input.fill("First submitted message");
    await input.press("Enter");
    await expect.poll(count).toBe(2);
    expect(new Set(trace.prompts).size).toBe(2);
  });
});

for (const operation of ["update_queue", "queue", "interrupt"] as const) {
  test(
    "73 · reload after " +
      operation +
      " acknowledgement loss reconciles the frozen recipient",
    async ({ page }) => {
      const trace = await loseReceipt(page, operation);
      await withChat(page, async ({ host, threadId, api }) => {
        let finish!: () => void;
        const waitBeforeFinish = new Promise<void>((resolve) => {
          finish = resolve;
        });
        api.enqueue({
          kind: "sse_text",
          chunks: ["Work in progress"],
          waitBeforeFinish,
        });
        const input = page
          .locator(".compose-wrap [contenteditable=true]")
          .first();
        const queue = page.locator(".queue-row");
        const reopen = async () => {
          await page.reload();
          await page
            .locator(".session-row")
            .getByText("Interaction tests", { exact: true })
            .click();
        };
        try {
          await host.rpcCall("thread.prompt", {
            threadId,
            text: "Wait for me",
            requestId: "working",
          });
          await expect.poll(() => api.requests.length).toBe(1);
          if (operation === "update_queue") {
            await input.fill("Return to original draft");
            await host.rpcCall("desk.edit", {
              action: "queue",
              threadId,
              text: "Before",
              id: "editable",
            });
            await queue.getByTitle("Edit in place").click();
            await input.fill("After");
            await reopen();
            await expect(input).toHaveText("After");
            await expect(
              page.getByRole("button", { name: "Cancel edit" }),
            ).toBeVisible();
            await input.press("Enter");
          } else {
            await input.fill("Only once");
            await page
              .getByRole("button", {
                name: operation === "queue" ? "Queue" : "Interrupt and send",
                exact: true,
              })
              .click();
          }
          await expect.poll(() => trace.dropped).toBe(true);
          await reopen();
          await expect.poll(() => trace.lookups).toContain(trace.edits[0]);
          await expect(
            page.getByRole("button", { name: "Open prompt stash" }),
          ).toHaveCount(0);
          if (operation === "update_queue") {
            await expect(input).toHaveText("Return to original draft");
            await expect(queue).toHaveText(/After/);
            await expect(
              page.getByRole("button", { name: "Cancel edit" }),
            ).toHaveCount(0);
          } else await expect(input).toBeEmpty();
          await expect(queue).toHaveCount(operation === "interrupt" ? 0 : 1);
          expect(trace.edits).toHaveLength(1);
          finish();
          await expect.poll(() => api.requests.length).toBe(2);
          await expect(queue).toHaveCount(0);
          expect(
            JSON.stringify((api.requests[1].body.messages as unknown[]).at(-1)),
          ).toContain(operation === "update_queue" ? "After" : "Only once");
        } finally {
          finish();
        }
      });
    },
  );
}
