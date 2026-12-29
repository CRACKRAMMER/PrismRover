import { expect, test, type Locator, type Page } from "@playwright/test";
import { withChat } from "../fixtures/chat";

const panel = (page: Page) =>
  page.locator(".workspace-split[data-side=tools] > [data-slot=second]");
const rail = (page: Page) =>
  page.locator(".workspace-split[data-side=projects] > [data-slot=first]");
const width = (el: Locator) => el.evaluate((node) => node.clientWidth);
const files = (page: Page) =>
  page
    .locator(".tool-links button")
    .filter({ hasText: /^Files$/ })
    .first();

async function layout(page: Page, option: string) {
  await page.keyboard.press("Control+,");
  await page.getByTestId("settings-group-appearance").click();
  const selection = page
    .locator("#settings-read [data-selection-trigger]")
    .filter({ hasText: /Keep widths|Automatic|Keep wide/ });
  await selection.click();
  await page.getByText(option, { exact: true }).last().click();
  await expect(selection).toContainText(option);
  await page.keyboard.press("Escape");
  await expect(page.locator(".settings-center")).toHaveCount(0);
}

test("131 · wide, locked and borrowed widths restore the original project rail and current draft", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await withChat(page, async ({ api }) => {
    const prompt = page.locator(".prompt-box [contenteditable=true]");
    await prompt.fill("Continue here");
    const projects = rail(page);
    const tools = panel(page);
    const resize = page.getByRole("separator", { name: "Resize project sidebar" });
    const toolHandle = page.getByRole("separator", { name: "Resize workspace panel" });
    const initial = await width(projects);
    await resize.focus();
    await resize.press("ArrowRight");
    await expect.poll(() => width(projects)).toBeGreaterThan(initial + 8);
    const adjusted = await width(projects);
    await files(page).click();
    await expect(page.locator(".file-list")).toBeVisible();
    await expect.poll(() => width(tools)).toBeGreaterThan(508);
    await expect.poll(() => width(tools)).toBeLessThan(526);
    const original = await width(tools);
    await toolHandle.press("ArrowLeft");
    await expect.poll(() => width(tools)).toBeGreaterThan(original + 8);
    const resized = await width(tools);
    await layout(page, "Keep wide");
    await expect(projects).not.toBeVisible();
    await expect.poll(() => width(tools)).toBeGreaterThan(810);
    await page.locator(".expand-projects:visible").first().click();
    await expect(page.locator(".rover-drawer .session-row")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".rover-drawer")).toHaveCount(0);
    await layout(page, "Keep widths");
    await expect.poll(() => width(projects)).toBe(adjusted);
    await expect.poll(() => width(tools)).toBe(resized);
    await toolHandle.dblclick();
    await expect.poll(() => width(tools)).toBe(original);
    for (const view of [1181, 1180, 950, 992, 1024, 821, 820, 768, 1360, 1920]) {
      await page.setViewportSize({ width: view, height: 800 });
      await expect.poll(() => projects.isVisible()).toBe(view > 1180);
      await expect.poll(() => prompt.isVisible()).toBe(view > 820);
      await expect(tools).toBeVisible();
      if (view <= 820) {
        await expect.poll(() => width(tools)).toBeGreaterThanOrEqual(view - 4);
        await expect(tools.getByRole("button", { name: "Back to workspace" })).toBeVisible();
      } else await expect.poll(() => width(tools)).toBeGreaterThan(319);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      ).toBe(true);
    }
    await page.getByTitle("Collapse panel", { exact: true }).click();
    await expect.poll(() => width(projects)).toBe(adjusted);
    await page.setViewportSize({ width: 810, height: 790 });
    await files(page).click();
    await tools.getByRole("button", { name: "Back to workspace" }).press("Escape");
    await expect(tools).toBeHidden();
    await expect(page.getByTestId("more-inspector-tools-btn")).toBeFocused();
    await expect(prompt).toHaveText("Continue here");
    expect(api.requests).toHaveLength(0);
  });
});
