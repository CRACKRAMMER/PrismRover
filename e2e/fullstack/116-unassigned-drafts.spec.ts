import { test, expect } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import type { RpcResult } from "../../packages/protocol/schema";

test("116 · start without a project, move the prompt explicitly and never overwrite a workspace draft", async ({
  page,
}) => {
  await withChat(page, async ({ host, api }) => {
    const scratch = page.getByRole("textbox", { name: "Unassigned draft" });
    const launch = async () => {
      await page.keyboard.press("Control+Alt+n");
      await expect(scratch).toBeVisible();
    };
    const text = "New task\nKeep the second line";
    const destination = page.getByRole("option", { name: /sessions-sandbox/ });
    await launch();
    await scratch.fill(text);
    await scratch.press("Escape");
    await expect(scratch).toHaveCount(0);
    await launch();
    await expect(scratch).toHaveValue(text);
    await destination.click();
    const starter = page.locator(".starter [role=textbox]");
    await expect(starter).toHaveText(/New task.*Keep the second line/s);
    await expect(scratch).toHaveCount(0);
    await launch();
    await expect(scratch).toHaveValue("");
    await scratch.fill("Second draft");
    await destination.click();
    await expect(
      page.getByRole("alert").filter({ hasText: "already has a draft" }),
    ).toBeVisible();
    await expect(scratch).toHaveValue("Second draft");
    await scratch.press("Escape");
    await expect(starter).toContainText("New task");
    await expect(starter).not.toContainText("Second draft");
    expect(
      (await host.rpcCall<RpcResult<"thread.list">>("thread.list")).threads,
    ).toHaveLength(1);
    expect(api.requests).toHaveLength(0);
  });
});
test("116 · a second window never replaces a first prompt that has not been sent yet", async ({
  page,
  context,
}) => {
  await withChat(page, async ({ api }) => {
    const starter = page.locator(".starter [role=textbox]");
    await page.keyboard.press("Control+n");
    await expect(starter).toBeVisible();
    await starter.fill("Keep first window");
    const peer = await context.newPage();
    try {
      await peer.goto(page.url());
      await expect(
        peer
          .locator(".session-row")
          .getByText("Interaction tests", { exact: true }),
      ).toBeVisible();
      await peer.keyboard.press("Control+n");
      const other = peer.locator(".starter [role=textbox]");
      await expect(other).toBeVisible();
      await expect(other).not.toContainText("Keep first window");
      await other.fill("Keep second window");
      await expect(starter).toContainText("Keep first window");
    } finally {
      await peer.close();
    }
    await page
      .locator(".session-row")
      .getByText("Interaction tests", { exact: true })
      .click();
    await expect(starter).toHaveCount(0);
    await page.keyboard.press("Control+n");
    await expect(starter).toContainText("Keep first window");
    await page.getByText("Drafts in other windows", { exact: false }).click();
    await page
      .getByRole("button", { name: "Open draft Keep second window" })
      .click();
    await expect(starter).toContainText("Keep second window");
    expect(api.requests).toHaveLength(0);
  });
});
