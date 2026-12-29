import { test, expect } from "@playwright/test";
import { createConnection } from "node:net";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { withChat } from "../fixtures/chat";
import { prepareFakeBinary } from "../fixtures/webServer";
import type { ThreadEvent, Desk, Thread } from "../../packages/protocol/schema";

for (const mode of ["live", "unsupported", "wrong", "timeout", "eof"]) {
  test("37 · native steering · " + mode, async ({ page }) => {
    await page.addInitScript(() =>
      localStorage.setItem(
        "prism.rover.v1.delivery.default",
        JSON.stringify({ delivery: "steer" }),
      ),
    );
    await withChat(page, async ({ host, create, api }) => {
      const path = await prepareFakeBinary(host.home, "fakeCodexServer.mjs");
      await host.rpcCall("agent.setCliOverride", { providerId: "codex", path });
      const threadId = await create("Steering fixture", {
        provider: "codex",
        profileId: "",
        policy: "auto",
      });
      const state = async () =>
        (await host.rpcCall<{ desk: Desk }>("thread.list")).desk.sessions[
          threadId
        ];
      const transcript = async () =>
        (
          await host.rpcCall<{ events: ThreadEvent[] }>("thread.events", {
            threadId,
          })
        ).events;
      const status = async () =>
        (await host.rpcCall<{ thread: Thread }>("thread.get", { threadId }))
          .thread;
      const actions = async () =>
        (await readFile(join(host.home, "native-actions.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .map((row) => JSON.parse(row).kind);
      await page
        .locator(".session-row")
        .getByText("Steering fixture", { exact: true })
        .click();
      const input = page.locator(".prompt-box [role=textbox]").first();
      await input.fill("STEERING_TEST " + mode);
      await input.press("Enter");
      await expect(
        page.getByText("Ready for a correction", { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText("WRONG_TURN_SHOULD_NOT_APPEAR", { exact: false }),
      ).toHaveCount(0);
      await input.fill("STEERING_TEST follow");
      await page.getByRole("button", { name: "Steer", exact: true }).click();
      if (mode === "live") {
        await expect(
          page.getByText(/Live correction received/).first(),
        ).toBeVisible();
        await expect(page.getByText(/^Steered /)).toBeVisible();
        expect((await state()).queue).toHaveLength(0);
        expect((await status()).turnCount).toBe(1);
        const reply = (await transcript()).find(
          (e) => e.kind === "assistant_message",
        );
        expect(reply?.payload).toMatchObject({ provider: "codex" });
        // No leaked numeric 0 from the optional usage conditional.
        await expect(
          page.locator(".thread-events").getByText("0", { exact: true }),
        ).toHaveCount(0);
        expect(
          await page
            .getByTestId("turn-complete-time")
            .first()
            .evaluate((el) =>
              Array.from(el.parentElement!.parentElement!.childNodes).some(
                (node) =>
                  node.nodeType === Node.TEXT_NODE &&
                  node.textContent?.trim() === "0",
              ),
            ),
        ).toBe(false);
        expect(
          (await transcript())
            .filter((e) => e.kind === "user_message")
            .map((e) => e.turn),
        ).toEqual([1, 1]);
        expect(await actions()).toEqual(["start", "steer"]);
        if (process.env.PRISM_EVIDENCE)
          await page.screenshot({
            path: process.env.PRISM_EVIDENCE + "/steered.png",
          });
      } else if (mode === "unsupported") {
        await expect(
          page.getByText("Fallback completed", { exact: true }),
        ).toBeVisible();
        expect((await status()).turnCount).toBe(2);
        expect((await state()).queue).toHaveLength(0);
        expect(
          (await transcript())
            .filter((e) => e.kind === "user_message")
            .map((e) => e.turn),
        ).toEqual([1, 2]);
        expect(await actions()).toEqual(["start", "steer", "start"]);
      } else {
        await expect
          .poll(async () => (await state()).queue[0]?.state)
          .toBe("uncertain");
        if (mode === "eof") expect((await status()).status).toBe("error");
        if (mode === "timeout")
          await host.rpcCall("thread.cancel", { threadId, expectedTurn: 1 });
        await expect
          .poll(async () => (await status()).status)
          .not.toBe("working");
        const [uncertain] = (await state()).queue;
        expect(uncertain).toMatchObject({
          text: "STEERING_TEST follow",
          blockReason: "steer_unconfirmed",
          sending: false,
        });
        expect(
          (await transcript()).filter((e) => e.kind === "user_message"),
        ).toHaveLength(1);
        expect(await actions()).toEqual(["start", "steer"]);
      }
      expect(api.requests).toHaveLength(0);
    });
  });
}

test("37 · native partial failure is never completed and cancelling reaps the helper process", async ({
  page,
}) => {
  await withChat(page, async ({ host, create }) => {
    const path = await prepareFakeBinary(host.home, "fakeCodexServer.mjs");
    await host.rpcCall("agent.setCliOverride", { providerId: "codex", path });
    const threadId = await create("Helper fixture", {
      provider: "codex",
      profileId: "",
      policy: "auto",
    });
    const status = async () =>
      await host.rpcCall<{ thread: Thread; events: ThreadEvent[] }>(
        "thread.get",
        { threadId },
      );
    await host.rpcCall("thread.prompt", {
      threadId,
      text: "STEERING_TEST partial",
    });
    await expect
      .poll(async () => (await status()).thread.status)
      .not.toBe("working");
    const result = await status();
    expect.soft(result.thread.status).toBe("error");
    expect
      .soft(result.events.some((e) => e.kind === "assistant_message"))
      .toBe(false);
    await page
      .locator(".session-row")
      .getByText("Helper fixture", { exact: true })
      .click();
    await host.rpcCall("thread.prompt", {
      threadId,
      text: "STEERING_TEST cancel",
    });
    const helper = page.getByText(/^Helper port \d+/);
    await expect(helper).toBeVisible();
    const port = Number((await helper.textContent())?.match(/\d+/)?.[0]);
    const listening = () =>
      new Promise<boolean>((resolve) => {
        const conn = createConnection({ host: "127.0.0.1", port });
        conn.once("error", () => resolve(false));
        conn.once("connect", () => {
          conn.destroy();
          resolve(true);
        });
      });
    expect(await listening()).toBe(true);
    await host.rpcCall("thread.cancel", { threadId, expectedTurn: 2 });
    await expect.poll(listening, { timeout: 1800 }).toBe(false);
    await expect(page.locator(".streaming-reply")).toHaveCount(0);
  });
});
