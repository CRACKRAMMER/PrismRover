import { test, expect } from "@playwright/test";
import type { BotConfig, RpcResult } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";
import { join } from "node:path";

test("62 · edit a configured bot, run from its home and safely start an independent conversation", async ({
  page,
}) => {
  test.setTimeout(56000);
  await withChat(page, async ({ host, api, profileId }) => {
    const {
      worktrees: [tree],
    } = await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
    const bots = async () =>
      (await host.rpcCall<RpcResult<"bot.list">>("bot.list")).bots;
    const threads = async () =>
      (await host.rpcCall<RpcResult<"thread.list">>("thread.list")).threads;
    await page.getByTestId("nav-automations").click();
    await page.getByTestId("automations-subtab-bots").click();
    await page.getByTestId("orchestration-new").click();
    await page.getByTestId("create-bots").click();
    const form = page.getByTestId("bot-definition");
    await form.getByPlaceholder("e.g., Security Auditor").fill("Reporting");
    await form
      .getByRole("textbox", { name: /Role System Prompt/ })
      .fill("Report totals using local numbers.");
    const save = form.getByRole("button", { name: "Save role" });
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "bot-create.png"),
      });
    await save.click();
    const card = page.getByTestId("bot-card");
    await expect(card).toContainText("Reporting");
    const [definition] = await bots();
    expect(definition).toMatchObject({
      provider: "api",
      profileId,
      repoId: tree.repoId,
      enabled: true,
      systemPrompt: "Report totals using local numbers.",
    });
    await card.getByRole("button", { name: "Open Home" }).click();
    const home = page.getByTestId("bot-home-view");
    await expect(home).toBeVisible();
    await home.getByRole("button", { name: "Settings", exact: true }).click();
    await form.getByPlaceholder("e.g., Security Auditor").fill("Summary");
    await save.click();
    await expect(home).toContainText("Summary");
    await page.getByTestId("automations-subtab-triggers").click();
    await page.getByTestId("automations-subtab-bots").click();
    if(!await home.isVisible())await card.getByRole("button", { name: "Open Home" }).click();
    await expect(home).toContainText("Summary");
    expect(await threads()).toHaveLength(1);
    await expect(
      host.rpcCall("bot.upsert", { ...definition, name: "stale" }),
    ).rejects.toThrow(/changed/);
    const input = home.getByPlaceholder("Give Summary a task…");
    await input.press("Enter");
    expect(await threads()).toHaveLength(1);
    api.enqueue({ kind: "sse_text", chunks: ["Primary reply"] });
    await input.fill("First conversation only");
    await input.press("Enter");
    await expect(home.locator(".thread-events")).toContainText("Primary reply");
    expect(api.requests).toHaveLength(1);
    expect(JSON.stringify(api.requests[0])).toContain(
      "Report totals using local numbers.",
    );
    const [bot] = await bots();
    expect(bot.threadId).toBeTruthy();
    await home.getByRole("button", { name: "New sub-task" }).click();
    await expect.poll(async () => (await threads()).length).toBe(3);
    const child = (await threads()).find(
      (t) => t.roleId === "bot:" + bot.id && t.id !== bot.threadId,
    );
    expect(child).toMatchObject({
      repoId: tree.repoId,
      worktreeId: tree.id,
      provider: "api",
      profileId,
      policy: "auto",
    });
    await expect(
      home.getByRole("button", { name: /New chat/, pressed: true }),
    ).toBeVisible();
    await expect(home.getByText("Primary reply", { exact: true })).toHaveCount(
      0,
    );
    const editor = home.locator('[contenteditable="true"]').first();
    await editor.fill("Independent totals");
    let finish!: () => void;
    api.enqueue({
      kind: "sse_text",
      chunks: ["Independent reply"],
      waitBeforeFinish: new Promise<void>((r) => (finish = r)),
    });
    try {
      await editor.press("Enter");
      await expect.poll(() => api.requests.length).toBe(2);
      const sent = JSON.stringify(api.requests[1]);
      expect(sent).toContain("Independent totals");
      expect(sent).toContain("Report totals using local numbers.");
      expect(sent).not.toContain("First conversation only");
      await expect(
        host.rpcCall("bot.upsert", { ...bot, name: "Changed early" }),
      ).rejects.toThrow(/finish|stop/);
      await expect(
        host.rpcCall("bot.delete", {
          id: bot.id,
          expectedUpdatedAt: bot.updatedAt,
        }),
      ).rejects.toThrow(/finish|stop/);
    } finally {
      finish();
    }
    await expect(home.locator(".thread-events")).toContainText(
      "Independent reply",
    );
    await home.getByRole("button", { name: "Home Chat" }).click();
    await expect(home.locator(".thread-events")).toContainText("Primary reply");
    await expect(home.locator(".thread-events")).not.toContainText(
      "Independent reply",
    );
    await page.setViewportSize({ width: 390, height: 830 });
    const board = home.getByRole("complementary", { name: "Bot Board" });
    await expect(home).toHaveAttribute("data-compact", "true");
    await expect(board).toBeHidden();
    await home.getByRole("button", { name: "Bot Board" }).click();
    await expect(board).toBeVisible();
    await board.getByRole("button", { name: "New Trigger" }).click();
    const trigger = board.getByTestId("trigger-editor");
    await trigger.getByLabel("Trigger name").fill("Bot check");
    await trigger
      .getByPlaceholder("What should the assistant do?")
      .fill("Collect numbers");
    await trigger.getByLabel("Cron UTC").fill("0 0 30 11 *");
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "bot-board-sm.png"),
      });
    expect(
      await board.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(1);
    await trigger.getByRole("button", { name: "Save and enable" }).click();
    await expect(trigger).toHaveCount(0);
    const read = async () =>
      (
        await host.rpcCall<RpcResult<"automation.listTriggers">>(
          "automation.listTriggers",
        )
      ).triggers[0];
    expect(await read()).toMatchObject({
      enabled: true,
      ownerId: "bot:" + bot.id,
      repoId: tree.repoId,
      profileId,
    });
    await home.getByRole("button", { name: "All Bots" }).click();
    await card.getByTitle("Delete role").click();
    expect(await bots()).toHaveLength(1);
    await card.getByRole("button", { name: "Confirm deletion" }).click();
    await expect(card).toHaveCount(0);
    expect(await read()).toMatchObject({
      enabled: false,
      targetStatus: "requiresBinding",
    });
    expect(await threads()).toHaveLength(3);
    expect(api.requests).toHaveLength(2);
  });
});

test("62 · a dedicated bot never borrows an open checkout and its sub-session requests are idempotent", async ({
  page,
}) => {
  await withChat(page, async ({ host, profileId, api }) => {
    const {
      bot: { id },
    } = await host.rpcCall<{ bot: BotConfig }>("bot.upsert", {
      name: "Private bot",
      profileId,
      model: "fixture",
      provider: "api",
    });
    const open = async (params: object) =>
      await host.rpcCall<RpcResult<"bot.run">>("bot.run", { id, ...params });
    const { thread, bot } = await open({});
    const request = {
      requestId: "new-conversation",
      newSession: true,
      expectedUpdatedAt: bot.updatedAt,
    };
    await expect(open({ ...request, worktreeId: "foreign" })).rejects.toThrow();
    await expect(
      open({ ...request, expectedUpdatedAt: "stale" }),
    ).rejects.toThrow();
    const children = await Promise.all([open(request), open(request)]);
    expect(children[0].thread.id).toBe(children[1].thread.id);
    expect(children[0].thread.id).not.toBe(thread.id);
    expect(children[0].thread.worktreeId).toBe("wt_rover_main");
    expect(children[0].thread.repoId || "").toBe("");
    expect((await open({})).thread.id).toBe(thread.id);
    expect(
      (await host.rpcCall<RpcResult<"thread.list">>("thread.list")).threads,
    ).toHaveLength(3);
    expect(api.requests).toHaveLength(0);
  });
});
