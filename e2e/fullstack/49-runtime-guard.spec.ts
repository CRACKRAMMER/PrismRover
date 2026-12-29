import { test, expect } from "@playwright/test";
import type { Thread } from "../../packages/protocol/schema";
import { prepareFakeBinary } from "../fixtures/webServer";
import { withChat } from "../fixtures/chat";

test("49 · a running turn or unresolved choice prevents every runtime swap until explicitly finished", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, threadId }) => {
    const status = async () =>
      (await host.rpcCall<{ thread: Thread }>("thread.get", { threadId }))
        .thread;
    const policy = page.locator(".chat-canvas .policy-trigger");
    const swaps = async () => {
      await expect(policy).toBeDisabled();
      for (const [method, args] of [
        ["thread.restart", {}],
        ["thread.setPolicy", { policy: "auto" }],
        ["thread.handoff", { toProvider: "api", toModel: "changed" }],
        ["thread.handoffToTerminal", {}],
      ] as const) {
        await expect(
          host.rpcCall(method, { threadId, ...args }),
        ).rejects.toThrow(/finish or explicitly stop/);
      }
      expect(await host.rpcCall("pty.list")).toMatchObject({ sessions: [] });
      expect((await status()).policy).toBe("turbo");
    };
    await expect(
      host.rpcCall("thread.setPolicy", { threadId }),
    ).rejects.toThrow(/missing access/);
    await expect(
      host.rpcCall("thread.setPolicy", { threadId, policy: "unknown" }),
    ).rejects.toThrow(/unknown access/);
    let finish!: () => void;
    api.enqueue({
      kind: "sse_text",
      chunks: ["Protected until completion"],
      waitBeforeFinish: new Promise<void>((r) => (finish = r)),
    });
    try {
      await host.rpcCall("thread.prompt", { threadId, text: "Keep me active" });
      await expect.poll(() => api.requests.length).toBe(1);
      await swaps();
      expect((await status()).status).toBe("working");
    } finally {
      finish();
    }
    await expect.poll(async () => (await status()).status).toBe("idle");
    await expect(
      page.getByText("Protected until completion", { exact: true }).first(),
    ).toBeVisible();
    const ask = host.rpcCall("question.ask", {
      threadId,
      title: "Keep pending",
      questions: [
        {
          id: "target",
          prompt: "Preserve this pending request?",
          multiSelect: false,
          allowCustom: false,
          options: [
            { id: "1", label: "Finish explicitly" },
            { id: "2", label: "Not now" },
          ],
        },
      ],
    });
    const decision = page.getByRole("region", { name: "Agent Question" });
    await expect(decision).toContainText("Preserve this pending request?");
    await swaps();
    await decision.getByRole("button", { name: "Finish explicitly" }).click();
    await decision.getByRole("button", { name: "Submit" }).click();
    expect(await ask).toEqual({ answers: { target: ["Finish explicitly"] } });
    await expect(policy).toBeEnabled();
    await host.rpcCall("thread.setPolicy", { threadId, policy: "manual" });
    await expect(policy).toHaveAttribute("data-policy", "request_review");
    await host.rpcCall("thread.restart", { threadId, preserveSummary: true });
    expect(await status()).toMatchObject({
      turnCount: 1,
      status: "idle",
      policy: "request_review",
    });
    expect(api.requests).toHaveLength(1);
  });
});

test("49 · Rover and reusable bots cannot replace a busy runtime or silently rebind a session", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, profileId, threadId }) => {
    const config = { provider: "api", profileId, model: "fixture" };
    const rover = (extra: object = {}) =>
      host.rpcCall<{ thread: Thread }>("rover.thread", { ...config, ...extra });
    const { thread } = await rover();
    const bot = { name: "Weekly notes", ...config };
    const {
      bot: { id },
    } = await host.rpcCall<{ bot: { id: string } }>("bot.upsert", bot);
    const open = () => host.rpcCall<{ thread: Thread }>("bot.run", { id });
    const copies = await Promise.all(Array.from({ length: 6 }, open));
    const botThread = copies[0].thread.id;
    expect(new Set(copies.map((c) => c.thread.id)).size).toBe(1);
    const threads = await host.rpcCall<{ threads: Thread[] }>("thread.list");
    expect(
      threads.threads.filter((t) => t.roleId === "bot:" + id),
    ).toHaveLength(1);
    const status = async (threadId: string) =>
      (await host.rpcCall<{ thread: Thread }>("thread.get", { threadId }))
        .thread;
    for (const target of [thread.id, botThread]) {
      const count = api.requests.length;
      let finish!: () => void;
      api.enqueue({
        kind: "sse_text",
        chunks: ["Keep runtime"],
        waitBeforeFinish: new Promise<void>((r) => (finish = r)),
      });
      try {
        await host.rpcCall("thread.prompt", {
          threadId: target,
          text: "Run now",
        });
        await expect.poll(() => api.requests.length).toBe(count + 1);
        if (target === thread.id) {
          await expect(rover({ model: "changed" })).rejects.toThrow(
            /finish or explicitly stop/,
          );
          expect((await rover()).thread.status).toBe("working");
        } else {
          await expect(
            host.rpcCall("bot.upsert", { ...bot, id, model: "changed" }),
          ).rejects.toThrow(/finish or explicitly stop/);
          await expect(host.rpcCall("bot.delete", { id })).rejects.toThrow(
            /finish or explicitly stop/,
          );
          expect((await open()).thread.status).toBe("working");
        }
        expect((await status(target)).model).toBe("fixture");
      } finally {
        finish();
      }
      await expect.poll(async () => (await status(target)).status).toBe("idle");
    }
    await expect(
      host.rpcCall("bot.upsert", { ...bot, id, threadId }),
    ).rejects.toThrow(/binding|rebind/i);
    expect((await open()).thread.id).toBe(botThread);
    await host.rpcCall("bot.upsert", { ...bot, id, enabled: false });
    await expect(open()).rejects.toThrow(/disabled/);
  });
});

test("49 · no native id means no confirmation, no fresh PTY and no lost chat", async ({page})=>{
  await withChat(page,async({host,create})=>{
    const path = await prepareFakeBinary(host.home,"fakeCodexServer.mjs");
    await host.rpcCall("agent.setCliOverride",{providerId:"codex",path});
    const id = await create("No native session",{provider:"codex",profileId:"",policy:"auto"});
    await page.locator(".session-row").getByText("No native session",{exact:true}).click();
    const box=page.locator(".compose-wrap [contenteditable=true]").first();
    await box.fill("This must stay");
    await page.getByTestId("more-inspector-tools-btn").click();
    const menu = page.locator(".workspace-overview");
    await menu.getByRole("menuitem",{name:"Resume in terminal"}).click();
    await expect(menu.getByRole("alert")).toContainText("No verified native session");
    await expect(menu.getByText("Confirm and open")).toHaveCount(0);
    await menu.getByRole("menuitem",{name:"Back to overview"}).click();
    await page.keyboard.press("Escape");
    await expect(box).toHaveText("This must stay");
    await expect(host.rpcCall("thread.handoffToTerminal",{threadId:id})).rejects.toThrow(/native session unavailable/);
    expect(await host.rpcCall("pty.list")).toMatchObject({sessions:[]});
  });
});
