import { test, expect } from "@playwright/test";
import { withChat } from "../fixtures/chat";

// Opening the first draft takes a window lease. Hold it until after the
// navigation frame so even fast CI machines exercise the asynchronous mount.
for (const entry of [
  "keyboard",
  "sidebar",
  "project",
  "palette",
  "moved",
  "left",
] as const) {
  test(
    "119 · a delayed first draft respects the last focus intent · " + entry,
    async ({ page }) => {
      await withChat(page, async ({ api }) => {
        const side = page.locator(".desktop-layout .rover-side");
        const header = page.locator("header.thread-head h2");
        const editor = page.locator(".workspace-start .starter [role=textbox]");
        await header.click();
        await page.evaluate(() => {
          const real = navigator.locks.request.bind(navigator.locks);
          Object.defineProperty(navigator.locks, "request", {
            configurable: true,
            value: async (...params: Parameters<LockManager["request"]>) => {
              if (params[0].startsWith("rover.workspace.")) {
                const opened = new Promise<void>((done) =>
                  window.addEventListener("release-starter", () => done(), {
                    once: true,
                  }),
                );
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => {
                    document.body.dataset.claimingStarter = "true";
                  }),
                );
                await opened;
              }
              return real(...params);
            },
          });
        });
        switch (entry) {
          case "sidebar":
            await side.locator(".side-new-top").click();
            break;
          case "project":
            await side.locator(".side-new").first().click();
            break;
          case "palette":
            await page.keyboard.press("Control+k");
            await page.locator('[data-palette-id="act-new-thread"]').click();
            break;
          default:
            await page.keyboard.press("Control+n");
        }
        await expect(page.locator("body")).toHaveAttribute(
          "data-claiming-starter",
          "true",
          { timeout: 4000 },
        );
        await expect(editor).toHaveCount(0);
        const other = side.locator(".side-new-top");
        if (entry === "moved") await other.focus();
        if (entry === "left") {
          await side
            .getByText("Interaction tests", { exact: true })
            .first()
            .click();
          await expect(header).toHaveText("Interaction tests");
        }
        await page.evaluate(() => {
          delete (navigator.locks as { request?: unknown }).request;
          window.dispatchEvent(new Event("release-starter"));
        });
        if (entry === "left") {
          await expect(
            page.locator(".prompt-box [contenteditable=true]"),
          ).toBeVisible();
          await expect(editor).toHaveCount(0);
        } else {
          await expect(editor).toBeVisible();
          if (entry === "moved") {
            await expect(other).toBeFocused();
            await other.click();
          }
          await expect(editor).toBeFocused({ timeout: 2500 });
          await page.keyboard.type("Fresh draft");
          await expect(editor).toHaveText("Fresh draft");
        }
        expect(api.requests).toHaveLength(0);
      });
    },
  );
}
