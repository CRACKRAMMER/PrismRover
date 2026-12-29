import { test, expect } from "@playwright/test";
import type { Desk, Thread } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";
import { receiverOf } from "../../apps/web/src/store/sideChat.logic";

type Scope = Parameters<Parameters<typeof withChat>[1]>[0];

async function busy({ host, api, threadId }: Scope) {
  let release!: () => void;
  const waitBeforeFinish = new Promise<void>((done) => {
    release = done;
  });
  api.enqueue({
    kind: "sse_text",
    chunks: ["Working on first request"],
    waitBeforeFinish,
  });
  api.enqueue({ kind: "sse_text", chunks: ["Accepted once"] });
  await host.rpcCall("thread.prompt", { threadId, text: "First request" });
  await expect.poll(() => api.requests.length).toBe(1);
  const { receiptScope } = await host.rpcCall<{ receiptScope: string }>(
    "device.access",
  );
  const read = async () =>
    (await host.rpcCall<{ thread: Thread }>("thread.get", { threadId })).thread;
  const queue = async () =>
    (await host.rpcCall<{ desk: Desk }>("thread.list")).desk.sessions[threadId]
      ?.queue ?? [];
  const expectedReceiver = receiverOf(await read());
  const prompt = {
    threadId,
    text: "Only the intended recipient",
    mode: "execute",
    expectedReceiver,
    expectedReceiptScope: receiptScope,
  };
  return { release, read, queue, prompt };
}

for (const action of ["queue", "steer", "interrupt", "update_queue"]) {
  test(
    "96 · the host rejects a changed recipient or pairing before " + action,
    async ({ page }) => {
      await withChat(page, async (scope) => {
        const { host, threadId, api } = scope;
        const { release, read, queue, prompt } = await busy(scope);
        try {
          const updating = action === "update_queue";
          if (updating)
            await host.rpcCall("desk.edit", {
              action: "queue",
              id: "entry",
              commandId: "original",
              threadId,
              prompt: { ...prompt, text: "Original queued text" },
            });
          const before = await queue();
          const edit = {
            id: "entry",
            commandId: "follow-up",
            action,
            threadId,
            expectedTurn: 1,
            expectedRevision: before[0]?.revision,
          };
          const rejected = async (patch: object) => {
            await expect(
              host.rpcCall("desk.edit", {
                ...edit,
                prompt: { ...prompt, ...patch },
              }),
            ).rejects.toThrow();
            expect(await queue()).toEqual(before);
            expect(await read()).toMatchObject({
              turnCount: 1,
              status: "working",
            });
            expect(api.requests).toHaveLength(1);
          };
          await rejected({
            expectedReceiver: {
              ...prompt.expectedReceiver,
              model: "stale-model",
            },
          });
          await rejected({ expectedReceiptScope: "previous-device" });
          await rejected({ expectedReceiver: null });
          const ok = { ...edit, prompt };
          await host.rpcCall("desk.edit", ok);
          await host.rpcCall("desk.edit", ok);
          if (action === "interrupt") {
            expect((await read()).turnCount).toBe(2);
          } else {
            expect(await queue()).toHaveLength(1);
            expect(JSON.stringify(await queue())).toContain(prompt.text);
            expect(JSON.stringify(await queue())).not.toContain(
              "expectedReceiptScope",
            );
          }
          release();
          await expect
            .poll(
              async () => {
                const t = await read();
                return [t.status, t.turnCount];
              },
              { timeout: 15000 },
            )
            .toEqual(["idle", 2]);
          expect(api.requests).toHaveLength(2);
        } finally {
          release();
        }
      });
    },
  );
}

test("96 · the composer binds queued, edited and interrupting messages to the visible recipient and host", async ({
  page,
}) => {
  const edits: Record<string, unknown> = {};
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const server = client.connectToServer();
    client.onMessage((raw) => {
      const request = JSON.parse(raw.toString());
      if (request.method === "desk.edit" && request.params.prompt)
        edits[request.params.action] = request.params.prompt;
      server.send(raw);
    });
  });
  await withChat(page, async (scope) => {
    const { release, prompt } = await busy(scope);
    try {
      const input = page.locator(".prompt-box [role=textbox][contenteditable=true]").first();
      await input.fill("Queued message");
      await page.getByRole("button", { name: "Queue", exact: true }).click();
      const row = page.locator(".queue-row").first();
      await expect(row).toContainText("Queued message");
      await row.getByRole("button", { name: /edit/i }).click();
      await input.fill("Updated message");
      await input.press("Enter");
      await expect(row).toContainText("Updated message");
      await input.fill("Replace now");
      await page.getByRole("button", { name: "Interrupt and send" }).click();
      await expect
        .poll(() => Object.keys(edits))
        .toEqual(["queue", "update_queue", "interrupt"]);
      for (const entry of Object.values(edits))
        expect(entry).toMatchObject({
          expectedReceiver: prompt.expectedReceiver,
          expectedReceiptScope: expect.any(String),
        });
    } finally {
      release();
    }
  });
});

test("96 · a replacement that cannot enforce plan mode leaves the original CLI running", async ({
  page,
}) => {
  await withChat(page, async ({ host, create }) => {
    await host.rpcCall("agent.saveProvider", {
      id: "slowcli",
      label: "Slow CLI",
      protocol: "cli",
      command: process.execPath,
      args: [
        "-e",
        "process.stdin.resume();setTimeout(()=>console.log('finished'),30000)",
      ],
      modelFlag: "",
      models: [],
    });
    const threadId = await create("Hold the current request", {
      provider: "slowcli",
      profileId: "",
    });
    await host.rpcCall("thread.prompt", {
      threadId,
      text: "Keep going",
      mode: "execute",
    });
    try {
      await expect(
        host.rpcCall("desk.edit", {
          threadId,
          action: "interrupt",
          id: "reject-plan",
          expectedTurn: 1,
          prompt: { threadId, text: "Switch to plan", mode: "plan" },
        }),
      ).rejects.toThrow(/read-only/);
      const { thread } = await host.rpcCall<{ thread: Thread }>("thread.get", {
        threadId,
      });
      expect(thread).toMatchObject({ status: "working", turnCount: 1 });
    } finally {
      await host.rpcCall("thread.cancel", { threadId, expectedTurn: 1 });
    }
  });
});
