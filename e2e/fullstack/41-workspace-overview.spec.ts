import { test, expect } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import { prepareFakeBinary } from "../fixtures/webServer";

test("41 · workspace overview keeps one view per object and follows only the current session", async ({
  page,
}) => {
  await withChat(page, async ({ host, create }) => {
    const open = page.getByRole("button", {
      name: "Workspace overview",
      exact: true,
    });
    const menu = page.getByRole("menu", { name: "Workspace overview" });
    await open.click({ timeout: 2800 });
    await expect(menu).toBeVisible();
    await expect(
      menu.getByText(/^(Ports|Subagents|Plan|Background tasks|Artifacts)/),
    ).toHaveCount(0);
    await expect(
      menu.getByRole("menuitem", { name: "Files", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Escape");
    await expect(open).toBeFocused();
    await open.click();
    await menu.getByRole("menuitem", { name: "Files", exact: true }).click();
    const tabs = page.locator(".document-tabs");
    await expect(tabs).toContainText("Files");
    await open.click();
    await menu.getByRole("menuitem", { name: "Files", exact: true }).click();
    await expect(
      tabs.getByRole("button", { name: "Files", exact: true }),
    ).toHaveCount(1);
    await open.click();
    await menu.getByRole("menuitem", { name: /Plugins/ }).click();
    await expect(
      menu.getByRole("menuitem", { name: "Manage plugins" }),
    ).toBeVisible();
    await page.keyboard.press("ArrowLeft");
    await expect(menu.getByRole("menuitem", { name: "Browser" })).toBeVisible();
    await page.keyboard.press("Escape");
    const path = await prepareFakeBinary(host.home, "fakeCodexServer.mjs");
    await host.rpcCall("agent.setCliOverride", { providerId: "codex", path });
    const threadId = await create("Compare", {
      provider: "codex",
      profileId: "",
      policy: "auto",
    });
    await page
      .locator(".session-row")
      .getByText("Compare", { exact: true })
      .click();
    await host.rpcCall("thread.prompt", {
      threadId,
      text: "STEERING_TEST children",
    });
    await expect(page.getByTestId("delegation-summary")).toContainText(
      "2 subagents",
    );
    await open.click();
    await expect(menu).toContainText("Subagents");
    await expect(menu).toContainText("research");
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: process.env.PRISM_EVIDENCE + "/overview.png",
      });
    await menu.getByRole("menuitem", { name: /editor/ }).click();
    await expect(page.getByTestId("delegation-document")).toContainText(
      "editor",
    );
    await page
      .locator(".session-row")
      .getByText("Interaction tests", { exact: true })
      .click();
    await open.click();
    await expect(menu.getByText(/Subagents|research|editor/)).toHaveCount(0);
    await page.keyboard.press("Escape");
    await host.rpcCall("agent.cancel", { threadId });
  });
});

test("41 · narrow overview keeps the menu in view and opens the selected mobile tool", async ({
  page,
}) => {
  await withChat(page, async () => {
    for (const width of [768, 390, 320]) {
      await page.setViewportSize({ width, height: 620 });
      const menu = page.getByRole("menu", { name: "Workspace overview" });
      const open = page.getByRole("button", {
        name: "Workspace overview",
        exact: true,
      });
      await open.click();
      await expect(menu).toBeVisible();
      const rect = await menu.boundingBox();
      expect(rect!.x).toBeGreaterThanOrEqual(4);
      expect(rect!.x + rect!.width).toBeLessThanOrEqual(width);
      expect(rect!.y + rect!.height).toBeLessThanOrEqual(620);
      expect(
        await menu.evaluate((e) => e.scrollWidth - e.clientWidth),
      ).toBeLessThanOrEqual(1);
      if (width === 320) {
        if (process.env.PRISM_EVIDENCE)
          await page.screenshot({
            path: process.env.PRISM_EVIDENCE + "/overview-small.png",
          });
        await menu
          .getByRole("menuitem", { name: "Files", exact: true })
          .click();
        await expect(
          page.getByText("README.md", { exact: true }).first(),
        ).toBeVisible();
      } else await page.keyboard.press("Escape");
    }
  });
});
