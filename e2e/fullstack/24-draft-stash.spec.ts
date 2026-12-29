import { test, expect } from "@playwright/test";
import { withChat } from "../fixtures/chat";

test("24 · full draft shelf exchanges with the oldest draft without leaking attachments to a different conversation", async ({
  page,
}) => {
  await withChat(page, async ({ create, api }) => {
    await create("A second discussion");
    const input = page.locator(".compose-wrap [contenteditable=true]").first();
    const stash = page.getByRole("button", { name: "Open prompt stash" });
    const to = async (title: string) =>
      page.locator(".session-row").getByText(title, { exact: true }).click();
    await input.pressSequentially("Oldest draft");
    await page.keyboard.press("Control+b");
    await page.keyboard.type(" in bold");
    await expect(input.locator("strong")).toHaveText(" in bold");
    await page
      .locator(".prompt-box input[type=file]")
      .setInputFiles([
        {
          name: "memo.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("test fixture"),
        },
      ]);
    const attachment = input.locator("[data-rover-ref=external]");
    await expect(attachment).toHaveText(/memo.txt/);
    await input.press("Control+Shift+s");
    await expect(attachment).toHaveCount(0);
    await expect(stash).toContainText("1");
    for (let i = 1; i < 20; i++) {
      await input.focus();
      await page.keyboard.insertText("Draft " + i);
      await input.press("Control+Shift+s");
      await expect(stash).toHaveText(String(i + 1));
    }
    await input.focus();
    await page.keyboard.insertText("Current draft");
    await input.press("Control+Shift+s");
    await expect(input).toContainText("Current draft");
    await to("A second discussion");
    await expect(stash).toHaveCount(0);
    await expect(input).toBeEmpty();
    await expect(attachment).toHaveCount(0);
    await to("Interaction tests");
    await expect(input).toContainText("Current draft");
    await stash.click();
    await page.getByRole("button", { name: /Oldest draft/ }).click();
    await expect(input).toContainText("Oldest draft");
    await expect(attachment).toHaveText(/memo.txt/);
    await expect(input.locator("strong")).toContainText("in bold");
    await expect(stash).toHaveText("20");
    await page.reload();
    await to("Interaction tests");
    await expect(input).toContainText("Oldest draft");
    await expect(attachment).toHaveText(/memo.txt/);
    await stash.click();
    await page.getByRole("button", { name: /Current draft/ }).click();
    await expect(input).toContainText("Current draft");
    await expect(attachment).toHaveCount(0);
    expect(api.requests).toHaveLength(0);
  });
});
