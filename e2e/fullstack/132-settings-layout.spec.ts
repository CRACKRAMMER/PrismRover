import { expect, test } from "@playwright/test";
import { withChat } from "../fixtures/chat";

const categories = [
  "general",
  "appearance",
  "shortcuts",
  "sessions",
  "agents",
  "models",
  "skills",
  "plugins",
  "usage",
  "policy",
  "host",
  "doctor",
];
const widths = [
  320, 360, 390, 600, 710, 711, 736, 768, 820, 821, 950, 992, 1024, 1180, 1181, 1360, 1920,
];
for (const locale of ["en", "zh"] as const) {
  const touch = locale === "zh";
  test.describe("settings " + locale, () => {
    test.use({ hasTouch: touch, colorScheme: touch ? "dark" : "light" });
    test("132 · all twelve settings pages fit during resizing and return to the in-progress chat", async ({
      page,
    }) => {
      test.setTimeout(110000);
      await page.addInitScript(
        (dark) => localStorage.setItem("prismrover.theme", dark ? "dark" : "light"),
        touch,
      );
      await withChat(
        page,
        async ({ api }) => {
          const editor = page.locator(".prompt-box [contenteditable=true]");
          await editor.fill("Keep this on rotate");
          await page.setViewportSize({ width: 390, height: 844 });
          await page.keyboard.press("Control+,");
          const index = page.getByTestId("settings-nav-groups");
          await expect(index).toBeVisible();
          await expect(index.locator("button[data-testid^=settings-group]")).toHaveCount(
            categories.length,
          );
          const failures: string[] = [];
          for (const category of categories) {
            const target = page.getByTestId("settings-group-" + category);
            if (touch) await target.tap();
            else await target.click();
            const center = page.locator(".settings-center");
            await expect(center).toHaveAttribute("data-page", category);
            await expect(center.locator(".settings-body")).toBeVisible();
            await expect(center.locator("select:visible")).toHaveCount(0);
            for (const width of widths) {
              await page.setViewportSize({ width, height: width < 600 ? 725 : 800 });
              const bad = await center.evaluate(async (el) => {
                await document.fonts.ready;
                await new Promise<void>((done) =>
                  requestAnimationFrame(() => requestAnimationFrame(() => done())),
                );
                const view = el.querySelector(".settings-scroll")!;
                const box = view.getBoundingClientRect();
                const errors: string[] = [];
                if (view.scrollWidth > view.clientWidth + 2)
                  errors.push("scroll+" + (view.scrollWidth - view.clientWidth));
                if (el.scrollWidth > el.clientWidth + 2)
                  errors.push("shell+" + (el.scrollWidth - el.clientWidth));
                for (const item of view.querySelectorAll<HTMLElement>(
                  "input:not([type=hidden]),textarea,button,[role=switch],h1,h2,h3",
                )) {
                  const b = item.getBoundingClientRect();
                  if (b.width < 4 || b.height < 4 || item.closest("[hidden]")) continue;
                  if (b.left >= box.left - 1 && b.right <= box.right + 1) continue;
                  let scroller = false;
                  for (
                    let node = item.parentElement;
                    node && node !== view;
                    node = node.parentElement
                  ) {
                    if (
                      ["auto", "scroll"].includes(getComputedStyle(node).overflowX) &&
                      node.scrollWidth > node.clientWidth + 1
                    ) {
                      scroller = true;
                      break;
                    }
                  }
                  if (!scroller)
                    errors.push(
                      item.tagName +
                        "." +
                        String(item.className).split(" ")[0] +
                        "@" +
                        Math.round(b.left) +
                        ".." +
                        Math.round(b.right),
                    );
                }
                return errors.slice(0, 5);
              });
              if (bad.length) failures.push(category + " " + width + " " + bad.join(", "));
            }
            if (category === "models") {
              // A closed <details> can retain the old child bounding box.
              // Check actual hit targets instead of inferring reachability from that box.
              const disclosure = center.getByTestId("utility-model-section").locator("details.settings-advanced");
              const summary = disclosure.locator("summary");
              const override = disclosure.locator('[role="switch"]').last();
              await page.setViewportSize({ width: 320, height: 455 });
              await expect(disclosure).toHaveJSProperty("open", false);
              expect(await override.evaluate((el) => el.checkVisibility())).toBe(false);
              if (touch) await summary.tap();
              else await summary.click();
              await expect(disclosure).toHaveJSProperty("open", true);
              for (const [width, height] of [[320, 455], [844, 306]]) {
                await page.setViewportSize({ width, height });
                // Probe the switch without changing the user's choice or calling a model.
                if (touch) await override.tap({ trial: true });
                else await override.click({ trial: true });
              }
              await summary.press("Space");
              await expect(disclosure).toHaveJSProperty("open", false);
            }
            await page.setViewportSize({ width: 390, height: 844 });
            await page.locator(".settings-phone button").first().click();
            await expect(index).toBeVisible();
          }
          await page.locator(".settings-return").click();
          await expect(editor).toHaveText("Keep this on rotate");
          expect(failures).toEqual([]);
          expect(api.requests).toHaveLength(0);
        },
        undefined,
        locale,
      );
    });
  });
}
