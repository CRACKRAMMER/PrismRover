import { expect, type Page } from "@playwright/test";

// Exercise the production menu and return path. A portal can sit outside
// the rail, and the workbench is inert while settings are in front.
export async function openExtra(
  page: Page,
  tool: "rover" | "filter" | "import" | "worktree" | "sessions" | "shortcuts",
) {
  await page.getByTestId("nav-more").click();
  await page
    .getByRole("menu", { name: "More", exact: true })
    .getByTestId("nav-" + tool)
    .click();
}
export async function openUsage(page: Page) {
  await page.locator(".side-footer-settings").click();
  await page.getByTestId("settings-group-usage").click();
  await expect(page.getByTestId("usage-workspace")).toBeVisible();
}
export async function backFromSettings(page: Page) {
  await page.locator(".settings-return").click();
  await expect(page.locator(".settings-center")).toHaveCount(0);
}
