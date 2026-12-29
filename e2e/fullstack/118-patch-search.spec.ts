import { test, expect } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withChat } from "../fixtures/chat";

test("118 · scoped find stays in the current diff and respects split context, IME, Escape and the chat draft", async ({
  page,
}) => {
  await withChat(page, async ({ repoPath, api }) => {
    const file = join(repoPath, "src/app.ts");
    const updated = (await readFile(file, "utf8")).replace(
      "Hello,",
      "Hello again,",
    );
    await writeFile(file, updated);
    const input = page.locator(".prompt-box [role=textbox]").first();
    await input.fill("Hello draft");
    await page.getByRole("button", { name: /^Diff/ }).first().click();
    const review = page.locator(".patch-review");
    await expect(review.getByText(/Hello again/).first()).toBeVisible();
    const unified = review.getByRole("button", { name: "Unified" });
    await unified.click();
    await unified.press("Control+f");
    const field = review.getByRole("textbox", { name: "Find in this diff" });
    await expect(field).toBeFocused();
    await field.fill("hello");
    const current = review.locator('mark[data-match="current"]');
    const bar = review.getByRole("search");
    await expect(bar).toContainText("1 / 2");
    await expect(current.locator("..")).toContainText("Hello,");
    await field.dispatchEvent("keydown", {
      key: "Enter",
      keyCode: 229,
      isComposing: true,
      bubbles: true,
    });
    await expect(bar).toContainText("1 / 2");
    await field.press("Enter");
    await expect(bar).toContainText("2 / 2");
    await expect(current.locator("..")).toContainText("Hello again");
    await field.press("Shift+Enter");
    await expect(bar).toContainText("1 / 2");
    await review.getByRole("button", { name: "Split" }).click();
    await field.fill("export function");
    await expect(bar).toContainText("1 / 1");
    await expect(current).toHaveCount(2);
    await field.fill("export.*");
    await expect(bar).toContainText("No results");
    await field.press("Escape");
    await expect(bar).toHaveCount(0);
    await expect(page.locator(".thread-find")).toHaveCount(0);
    await expect(input).toHaveText("Hello draft");
    await expect(review).toBeVisible();
    await input.press("Control+f");
    await expect(page.locator(".thread-find")).toBeVisible();
    await expect(bar).toHaveCount(0);
    expect(await readFile(file, "utf8")).toEqual(updated);
    expect(api.requests).toHaveLength(0);
  });
});
