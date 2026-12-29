import { test, expect } from "@playwright/test";
import type { Desk } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";
import { pairDevice } from "../fixtures/proverd";

test("36 · a previous control grant cannot auto-dispatch, stale confirmation is rejected and reviewed queue delivers once", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId, api }) => {
    const peer = await pairDevice(host, "Tablet");
    const state = async () =>
      (await host.rpcCall<{ desk: Desk }>("thread.list")).desk.sessions[
        threadId
      ];
    const draft = page.locator(".prompt-box [role=textbox]").first();
    await draft.fill("Separate draft stays here.");
    let release!: () => void;
    const waitBeforeFinish = new Promise<void>((r) => {
      release = r;
    });
    api.enqueue({
      kind: "sse_text",
      chunks: ["First response"],
      waitBeforeFinish,
    });
    api.enqueue({ kind: "sse_text", chunks: ["Confirmed once"] });
    try {
      await host.rpcCall("thread.prompt", {
        threadId,
        text: "Active original",
        requestId: "round-1",
      });
      await expect.poll(() => api.requests.length).toBe(1);
      const queue = {
        action: "queue",
        threadId,
        id: "from-tablet",
        commandId: "enqueue",
        prompt: {
          threadId,
          text: "A sensitive follow-up",
          mode: "execute",
          _targetSnapshot: { subject: "local" },
        },
      };
      await peer.call("desk.edit", queue);
      await peer.call("desk.edit", queue);
      await expect(page.locator(".queue-row")).toHaveCount(1);
      await host.rpcCall("device.setAccess", { id: peer.id, access: "view" });
      await host.rpcCall("device.setAccess", {
        id: peer.id,
        access: "control",
      });
    } finally {
      release();
    }
    const paused = page.getByRole("group", { name: "Queue paused" });
    await expect(paused).toContainText("Access changed", { timeout: 21000 });
    await expect(
      host.rpcCall("desk.edit", { action: "resume", threadId }),
    ).rejects.toThrow();
    expect(api.requests).toHaveLength(1);
    await paused.getByRole("button", { name: "Review destination" }).click();
    const confirm = paused.getByRole("button", { name: "Confirm and resume" });
    await expect(confirm).toBeVisible();
    await host.rpcCall("thread.setPolicy", { threadId, policy: "manual" });
    await confirm.click();
    await expect(
      paused.getByRole("button", { name: "Review destination" }),
    ).toBeVisible();
    expect((await state()).queue[0].state).toBe("blocked");
    expect(api.requests).toHaveLength(1);
    await paused.getByRole("button", { name: "Review destination" }).click();
    await expect(paused).toContainText("Request Review");
    if (process.env.PRISM_EVIDENCE)
      await page
        .locator(".compose-wrap")
        .first()
        .screenshot({ path: process.env.PRISM_EVIDENCE + "/queue-review.png" });
    await confirm.click();
    await expect(
      page.getByText("Confirmed once", { exact: true }),
    ).toBeVisible();
    await expect(paused).toHaveCount(0);
    expect((await state()).queue).toHaveLength(0);
    expect(api.requests).toHaveLength(2);
    expect(JSON.stringify(api.requests[1].body.messages)).toContain(
      "A sensitive follow-up",
    );
    await expect(draft).toContainText("Separate draft stays here.");
  });
});

test("36 · editing the same pending message on two devices keeps the server revision and the unsaved draft", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId, api }) => {
    const peer = await pairDevice(host, "Tablet");
    let release!: () => void;
    const waitBeforeFinish = new Promise<void>((r) => {
      release = r;
    });
    api.enqueue({ kind: "sse_text", chunks: ["Working"], waitBeforeFinish });
    try {
      await host.rpcCall("thread.prompt", {
        threadId,
        text: "Hold it",
        requestId: "r1",
      });
      await expect.poll(() => api.requests.length).toBe(1);
      await host.rpcCall("desk.edit", {
        action: "queue",
        threadId,
        id: "race",
        text: "Before",
      });
      const row = page.locator(".queue-row");
      await row.getByTitle("Edit in place").click();
      const editor = page.locator(".prompt-box [role=textbox]").first();
      await editor.fill("Unsaved edit");
      await peer.call("desk.edit", {
        action: "update_queue",
        threadId,
        id: "race",
        expectedRevision: 1,
        prompt: { threadId, text: "From tablet" },
      });
      await expect(row).toContainText("From tablet");
      await editor.press("Enter");
      await expect(
        page.getByText(/This session changed/).first(),
      ).toBeVisible();
      await expect(editor).toContainText("Unsaved edit");
      await expect(row).toContainText("From tablet");
      await page.getByRole("button", { name: "Cancel edit" }).click();
      await row.getByTitle("Withdraw").click();
      await expect(row).toHaveCount(0);
      expect(api.requests).toHaveLength(1);
    } finally {
      release();
    }
  });
});

test("36 · interrupt validates first, cannot stop a new turn by replay, then dispatches the replacement before the queue", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, threadId }) => {
    let release!: () => void;
    const waitBeforeFinish = new Promise<void>((r) => {
      release = r;
    });
    for (const msg of ["Initial working", "Still working"]) {
      api.enqueue({ kind: "sse_text", chunks: [msg], waitBeforeFinish });
    }
    api.enqueue({ kind: "sse_text", chunks: ["Replacement complete"] });
    api.enqueue({ kind: "sse_text", chunks: ["Last item complete"] });
    const input = page.locator(".prompt-box [role=textbox]").first();
    const replacement = {
      threadId,
      action: "interrupt",
      id: "replace-live",
      expectedTurn: 1,
      prompt: { threadId, text: "Second live turn" },
    };
    try {
      await input.fill("Initial turn");
      await input.press("Enter");
      await expect.poll(() => api.requests.length).toBe(1);
      await expect(
        host.rpcCall("desk.edit", {
          ...replacement,
          prompt: { threadId, text: "" },
        }),
      ).rejects.toThrow();
      await expect(
        host.rpcCall("desk.edit", { ...replacement, expectedTurn: 0 }),
      ).rejects.toThrow();
      const result = await host.rpcCall("desk.edit", replacement);
      expect(result).toMatchObject({ turn: 2, idempotentReplay: false });
      await expect.poll(() => api.requests.length).toBe(2);
      expect(await host.rpcCall("desk.edit", replacement)).toMatchObject({
        turn: 2,
        idempotentReplay: true,
      });
      expect(
        await host.rpcCall("thread.cancel", { threadId, expectedTurn: 1 }),
      ).toMatchObject({ cancelled: false });
      await expect(
        host.rpcCall("desk.edit", { ...replacement, id: "stale" }),
      ).rejects.toThrow();
      await input.fill("Deliver after replacement");
      await page.getByRole("button", { name: "Queue", exact: true }).click();
      await expect(page.locator(".queue-row")).toContainText(
        "Deliver after replacement",
      );
      await input.fill("Change direction now");
      const button = page.getByRole("button", { name: "Interrupt and send" });
      await expect(button).toBeVisible();
      await page.setViewportSize({ width: 390, height: 760 });
      await expect(button).toBeVisible();
      await expect(input).toContainText("Change direction now");
      if (process.env.PRISM_EVIDENCE)
        await page.screenshot({
          path: process.env.PRISM_EVIDENCE + "/interrupt-mobile.png",
        });
      await button.click();
      await expect(
        page.getByText("Replacement complete", { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText("Last item complete", { exact: true }),
      ).toBeVisible();
      expect(api.requests).toHaveLength(4);
      expect(
        JSON.stringify((api.requests[2].body.messages as unknown[]).at(-1)),
      ).toContain("Change direction now");
      expect(
        JSON.stringify((api.requests[3].body.messages as unknown[]).at(-1)),
      ).toContain("Deliver after replacement");
      await expect(page.locator(".queue-row")).toHaveCount(0);
    } finally {
      release();
    }
  });
});

test("36 · type the next draft across slow dispatch and an explicit rejection without overwriting either message", async ({
  page,
}) => {
  let reject: (() => void) | undefined;
  let accept: (() => void) | undefined;
  let rejected = false;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const host = client.connectToServer();
    let queued: unknown;
    client.onMessage((raw) => {
      const request = JSON.parse(raw.toString());
      if (request.method === "thread.prompt" && !rejected) {
        rejected = true;
        reject = () =>
          client.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              error: {
                code: -32602,
                message: "Draft not accepted by test host",
              },
            }),
          );
        return;
      }
      if (request.method === "desk.edit" && request.params?.action === "queue")
        queued = request.id;
      host.send(raw);
    });
    host.onMessage((raw) => {
      const reply = JSON.parse(raw.toString());
      if (queued !== undefined && reply.id === queued) {
        accept = () => client.send(raw);
        queued = undefined;
        return;
      }
      client.send(raw);
    });
  });
  await withChat(page, async ({ api }) => {
    const input = page.locator(".prompt-box [role=textbox]").first();
    await input.fill("Remember this failed draft");
    await input.press("Enter");
    await expect.poll(() => !!reject).toBe(true);
    await expect(input).toHaveAttribute("contenteditable", "true", {
      timeout: 1800,
    });
    await expect(input).toHaveText("");
    await page.keyboard.insertText("Follow up while waiting");
    await expect(input).toHaveText("Follow up while waiting");
    reject!();
    await expect(
      page.getByText(/Draft not accepted by test host/).first(),
    ).toBeVisible();
    await expect(input).toHaveText("Follow up while waiting");
    expect(api.requests).toHaveLength(0);

    let release!: () => void;
    const waitBeforeFinish = new Promise<void>((r) => {
      release = r;
    });
    api.enqueue({ kind: "sse_text", chunks: ["Working"], waitBeforeFinish });
    api.enqueue({ kind: "sse_text", chunks: ["Queued reply"] });
    try {
      await input.press("Enter");
      await expect.poll(() => api.requests.length).toBe(1);
      await input.fill("Slow receipt");
      await page.getByRole("button", { name: "Queue", exact: true }).click();
      await expect.poll(() => !!accept).toBe(true);
      await input.fill("Newer text");
      // The broadcast of the new row can precede the response to desk.edit.
      await expect(page.locator(".queue-row")).toContainText("Slow receipt");
      await input.press("Alt+ArrowUp");
      await expect(input).toHaveText("Slow receipt",{timeout:1800});
      accept!();
      await page.locator(".compose-wrap").getByRole("button",{name:/Cancel edit|Cancel editing|Restore draft/}).click();
      await expect(input).toHaveText("Newer text");
      await expect(page.locator(".queue-row")).toContainText("Slow receipt");
      release();
      await expect(
        page.getByText("Queued reply", { exact: true }),
      ).toBeVisible();
      await expect(input).toHaveText("Newer text");
      await page
        .getByRole("button", { name: "Open prompt stash" })
        .first()
        .click();
      await page
        .getByText("Remember this failed draft", { exact: true })
        .click();
      await expect(input).toHaveText("Remember this failed draft");
      expect(api.requests).toHaveLength(2);
    } finally {
      release();
    }
  });
});
