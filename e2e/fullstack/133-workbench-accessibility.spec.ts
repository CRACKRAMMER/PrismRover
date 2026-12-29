import { expect, test, type Page } from "@playwright/test";
import { resolve } from "node:path";
import { withChat } from "../fixtures/chat";

// Keep the scanner in the test browser. The native UI must ship without it.
// Collect rule IDs and selectors only. Settings may contain private values.
async function startScan(page: Page) {
  await page.addScriptTag({ path: resolve("node_modules/axe-core/axe.min.js") });
  return async (surface: string) => {
    const report = await page.evaluate(async () => {
      await document.fonts.ready;
      const axe = (window as Window & { axe?: typeof import("axe-core") }).axe;
      if (!axe) throw new Error("Accessibility scanner did not load");
      const { violations, passes } = await axe.run(document, {
        runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
        resultTypes: ["violations"],
      });
      return {
        checks: passes.length,
        issues: violations.map(({ id, nodes }) => [id, nodes.map((n) => n.target)]),
      };
    });
    expect(report.checks, surface).toBeGreaterThan(0);
    expect.soft(report.issues, surface).toEqual([]);
  };
}

test("133 · named landmarks, controls, selected values and keyboard navigation in chat and settings", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await withChat(page, async ({ api }) => {
    const inspect = await startScan(page);
    const main = page.getByRole("main");
    await expect(main).toHaveCount(1);
    const editor = page.locator(".compose-wrap [contenteditable=true]").first();
    await expect(editor).toBeVisible();
    const model = page.locator("button.agent-choice");
    await expect(model).toHaveAccessibleName(/Primary.*fixture/);
    await inspect("chat");
    await model.press("Enter");
    const popup = page.locator(".runtime-picker");
    await expect(popup).toBeVisible();
    await inspect("assistant picker");
    await page.keyboard.press("Escape");
    await expect(popup).toHaveCount(0);
    await expect(model).toBeFocused();
    await editor.fill("Unsent draft");
    await page.keyboard.press("Control+,");
    const pages = page
      .getByTestId("settings-nav-groups")
      .locator("button[data-testid^=settings-group]");
    await expect(pages).toHaveCount(12);
    for (const link of await pages.all()) {
      const name = await link.getAttribute("data-testid");
      if (!name) throw new Error("Missing settings page identifier");
      await link.press("Enter");
      await expect(page.locator(".settings-center")).toHaveAttribute(
        "data-page",
        name.slice("settings-group-".length),
      );
      await expect(page.locator(".settings-body")).toBeVisible();
      await expect(main).toHaveCount(1);
      await inspect(name);
    }
    await page.keyboard.press("Escape");
    await expect(editor).toHaveText("Unsent draft");
    expect(api.requests).toHaveLength(0);
  });
});

test("133 · orchestration editors announce their inputs and do not run while browsing", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await withChat(
    page,
    async ({ api }) => {
      const inspect = await startScan(page);
      await page.getByTestId("nav-automations").click();
      await expect(page.getByTestId("run-history")).toBeVisible();
      await inspect("runs");
      for (const [kind, selector] of [
        ["workflows", ".flow-editor"],
        ["swarm", '[data-testid="swarm-create-form"]'],
        ["triggers", '[data-testid="trigger-editor"]'],
        ["schedule", '[data-testid="schedule-editor"]'],
        ["bots", '[data-testid="bot-definition"]'],
      ]) {
        await page.getByTestId("orchestration-new").click();
        await page.getByTestId("create-" + kind).click();
        await expect(page.locator(selector)).toBeVisible();
        await inspect(kind);
        await page.getByRole("button", { name: "Back to list" }).click();
      }
      expect(api.requests).toHaveLength(0);
    },
    { policy: "auto" },
  );
});

test.describe("phone with touch and dark mode", () => {
  test.use({
    hasTouch: true,
    viewport: { width: 390, height: 844 },
    colorScheme: "dark",
    reducedMotion: "reduce",
  });
  test("133 · dark chat, drawer and settings preserve one active page", async ({ page }) => {
    const checkTargets = async (selector: string) => {
      const sizes = await page.locator(selector).evaluateAll((items) =>
        items.map((el) => {
          const { width, height } = el.getBoundingClientRect();
          return Math.min(width, height);
        }),
      );
      expect(sizes.length).toBeGreaterThan(0);
      expect(Math.min(...sizes), selector).toBeGreaterThanOrEqual(44);
    };
    await page.addInitScript(() => localStorage.setItem("prismrover.theme", "dark"));
    await withChat(
      page,
      async ({ api }) => {
        const inspect = await startScan(page);
        const editor = page.locator(".compose-wrap [contenteditable=true]").first();
        await expect(editor).toBeVisible();
        await inspect("mobile chat");
        await checkTargets(".mobile-header button:visible, .prompt-box button:visible");
        await page.locator(".mobile-header button").first().tap();
        const drawer = page.locator(".rover-drawer");
        await expect(drawer).toBeVisible();
        await inspect("mobile drawer");
        await drawer.locator(".side-footer-settings").tap();
        await expect(drawer).toHaveCount(0);
        await expect(page.getByTestId("settings-nav-groups")).toBeVisible();
        await inspect("settings index");
        await page.getByTestId("settings-group-general").tap();
        await expect(page.locator(".settings-body")).toBeVisible();
        await expect(page.getByRole("main")).toHaveCount(1);
        await inspect("general settings");
        await checkTargets(
          ".settings-body :is(.settings-toggle,.settings-segments button,[data-selection-trigger]):visible",
        );
        const compact = page.locator(".settings-toggle").first();
        const value = await compact.getAttribute("aria-checked");
        await compact.tap({ position: { x: 5, y: 5 } });
        await expect(compact).toHaveAttribute("aria-checked", String(value !== "true"));
        expect(api.requests).toHaveLength(0);
      },
      undefined,
      "zh",
    );
  });
});
