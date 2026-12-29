import { test, expect, type Page } from "@playwright/test";
import { join } from "node:path";
import { withChat } from "../fixtures/chat";

const title =
  "比较销售收入、渠道与退货比例 · Compare generated results 2026 Q4";
const capture = async (page: Page, name: string) => {
  if (process.env.PRISM_EVIDENCE)
    await page.screenshot({
      path: join(process.env.PRISM_EVIDENCE, name + ".png"),
    });
};

test("98 · long session names make room for actions on hover and keyboard focus", async ({
  page,
}) => {
  await withChat(page, async ({ create }) => {
    const id = await create(title);
    await page.reload();
    const row = page.locator(".session-row").filter({ hasText: title });
    const open = row.locator(".side-thread");
    const more = row.locator(".session-more");
    await expect(open).toHaveAttribute(
      "title",
      new RegExp("Compare generated"),
    );
    await open.click();
    await expect(page.locator(".thread-head h2")).toContainText(
      "Compare generated",
    );
    const bounds = () =>
      row.evaluate((row) => {
        const title = row
          .querySelector(".side-thread .truncate")!
          .getBoundingClientRect();
        const pin = row.querySelector(".side-pin-btn")!.getBoundingClientRect();
        const more = row
          .querySelector(".session-more")!
          .getBoundingClientRect();
        return (
          title.right <= pin.left + 1 &&
          pin.right <= more.left + 1 &&
          more.right <= row.getBoundingClientRect().right + 1
        );
      });
    await open.hover();
    await capture(page, "long-session");
    await expect.poll(bounds, { timeout: 1800 }).toBe(true);
    await page.mouse.move(520, 410);
    await more.focus();
    await expect(more).toBeFocused();
    await expect.poll(bounds, { timeout: 1800 }).toBe(true);
    await page.keyboard.press("Enter");
    await expect(page.locator(".session-menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".session-menu")).toHaveCount(0);
    await expect(
      page.locator('[data-thread-id="' + id + '"] .side-thread'),
    ).toHaveAttribute("aria-current", "true");
    await page.locator(".side-multi-toggle").click();
    await expect(open.locator("button,input")).toHaveCount(0);
    await open.press("Space");
    await expect(open).toHaveAttribute("aria-pressed", "true");
    await open.press("Space");
    await expect(open).toHaveAttribute("aria-pressed", "false");
  });
});

for (const touch of [false, true]) {
  test.describe(touch ? "touch" : "desktop", () => {
    test.use({
      hasTouch: touch,
      reducedMotion: "reduce",
      colorScheme: touch ? "dark" : "light",
    });
    test("98 · chat and model choices remain usable at constrained sizes and large text", async ({
      page,
    }) => {
      await page.addInitScript(
        ({ touch }) => {
          localStorage.setItem("prismrover.theme", touch ? "dark" : "light");
          localStorage.setItem(
            "prismrover.appearance.v1",
            JSON.stringify({
              shared: { style: "rover" },
              local: { fontSize: 20, motion: "reduced" },
            }),
          );
        },
        { touch },
      );
      await withChat(
        page,
        async ({ create, profileId, api }) => {
          const model =
            "workspace-data-team/enterprise/summary-and-analysis-extended-context-2026-12";
          const id = await create(title, { profileId, model });
          await page.reload();
          const current = page.locator(
            '[data-thread-id="' + id + '"] .side-thread',
          );
          await current.click();
          await expect(page.locator(".rover-root")).toHaveAttribute(
            "data-scale",
            "20",
          );
          const input = page
            .locator(".prompt-box [contenteditable=true]")
            .first();
          const trigger = page.locator("button.agent-choice:visible").first();
          const menu = page.locator(".runtime-picker");
          await expect(trigger).toHaveAttribute("title", /enterprise/);
          await input.fill("比较这两份报表");
          const sizes = touch
            ? [
                [390, 780],
                [320, 600],
                [767, 400],
                [1024, 660],
              ]
            : [
                [1440, 900],
                [1280, 800],
                [1024, 640],
                [768, 512],
                [640, 400],
              ];
          for (const [width, height] of sizes) {
            await page.setViewportSize({ width, height });
            if (
              width === 768 ||
              width === 1024 ||
              width === 320 ||
              width === 390
            ) {
              if (width < 768)
                await page.locator(".mobile-header > button").first().click();
              const host = page.locator(".side-host-pill:visible");
              await expect(host).toBeVisible();
              expect
                .soft(
                  await host
                    .locator(".truncate")
                    .evaluate((n) => n.clientWidth),
                  "Visible host at " + width,
                )
                .toBeGreaterThanOrEqual(48);
              await host.click();
              const switcher = host.locator("+ div");
              await expect
                .soft(switcher)
                .toBeInViewport({ ratio: 0.999, timeout: 750 });
              await capture(
                page,
                "host-" + width + "-" + (touch ? "touch" : "desktop"),
              );
              await page.keyboard.press("Escape");
              await expect(switcher).toHaveCount(0);
              if (width < 768) await page.keyboard.press("Escape");
              await expect(page.locator(".rover-drawer")).toHaveCount(0);
            }
            await expect(input).toBeInViewport({ ratio: 1 });
            await expect(input).toHaveText("比较这两份报表");
            await expect(trigger).toBeInViewport({ ratio: 1 });
            await capture(
              page,
              "layout-" + width + "-" + (touch ? "touch" : "desktop"),
            );
            const source = trigger.locator(".active-model-source:visible");
            if (await source.count())
              expect
                .soft(
                  await source.evaluate((el) => el.clientWidth),
                  "Host prefix at " + width,
                )
                .toBeGreaterThan(15);
            const geometry = await page
              .locator(".prompt-box")
              .evaluate((box) => {
                const main =
                  box.querySelector(".compose-model")!.parentElement!;
                const buttons = Array.from(
                  main.querySelectorAll("button"),
                ).filter((n) => n.offsetWidth);
                const status = buttons.map((n) => {
                  const b = n.getBoundingClientRect();
                  const hit = document.elementFromPoint(
                    b.x + b.width / 2,
                    b.y + b.height / 2,
                  );
                  return [
                    n.classList[0],
                    Math.round(b.width),
                    Math.round(b.height),
                    n.contains(hit),
                  ];
                });
                const problems = buttons
                  .filter((n, i) => !status[i][3])
                  .map((n) => n.classList[0]);
                return {
                  status,
                  problems,
                  overflow: Math.max(0, box.scrollWidth - box.clientWidth),
                };
              });
            expect
              .soft(geometry.problems, "Composer hit test at " + width)
              .toEqual([]);
            expect
              .soft(geometry.overflow, "Composer width " + width)
              .toBeLessThanOrEqual(1);
            if (touch)
              expect
                .soft(
                  geometry.status.filter(
                    (row) => Number(row[1]) < 40 || Number(row[2]) < 40,
                  ),
                  "Small touch targets at " + width,
                )
                .toEqual([]);
            const shown = await trigger.evaluate((el) => {
              const walker = document.createTreeWalker(
                el,
                NodeFilter.SHOW_TEXT,
              );
              while (walker.nextNode()) {
                const node = walker.currentNode;
                const start = node.textContent?.indexOf("summary-") ?? -1;
                if (start < 0) continue;
                const range = new Range();
                range.setStart(node, start);
                range.setEnd(node, start + 5);
                const glyph = range.getBoundingClientRect();
                for (let p = node.parentElement; p; p = p.parentElement) {
                  const box = p.getBoundingClientRect();
                  if (p === el || getComputedStyle(p).overflowX !== "visible") {
                    if (
                      glyph.left < box.left - 1 ||
                      glyph.right > box.right + 1
                    )
                      return false;
                  }
                  if (p === el) break;
                }
                return glyph.width > 0;
              }
              return false;
            });
            expect
              .soft(shown, "Leading model text visible at " + width)
              .toBe(true);
            if (touch) await trigger.tap({ timeout: 1800 });
            else await trigger.click({ timeout: 1800 });
            await expect(menu).toBeInViewport({ ratio: 0.999 });
            await capture(
              page,
              "picker-" + width + "-" + (touch ? "touch" : "desktop"),
            );
            const agent = menu.locator(".runtime-agents .model-row").first();
            await expect(agent).toBeVisible();
            await expect
              .soft(menu.locator("[data-current-model]"))
              .toContainText(model, { timeout: 450 });
            if (touch) {
              const tiny = await menu
                .locator(".runtime-agents button:visible")
                .evaluateAll((controls) =>
                  controls
                    .filter((n) => n.clientHeight < 38 || n.clientWidth < 38)
                    .map((n) => n.textContent),
                );
              expect
                .soft(tiny, "Assistant and preset touch targets at " + width)
                .toEqual([]);
              await agent.tap({ timeout: 2000 });
            } else await agent.click({ timeout: 2000 });
            await expect(menu.locator(".runtime-detail")).toBeVisible();
            await expect(menu).toBeInViewport({ ratio: 0.999 });
            await capture(
              page,
              "models-" + width + "-" + (touch ? "touch" : "desktop"),
            );
            await page.keyboard.press("Escape");
            if (await menu.count()) await page.keyboard.press("Escape");
            await expect(menu).toHaveCount(0);
          }
          expect(api.requests).toHaveLength(0);
        },
        undefined,
        touch ? "zh" : "en",
      );
    });
  });
}
test.describe("touch gestures", () => {
  test.use({ hasTouch: true, reducedMotion: "reduce" });
  test("98 · use the draft shelf by touch, rotate with a running turn, and stop without sending the next draft", async ({
    page,
  }) => {
    await withChat(page, async ({ api }) => {
      const input = page.locator(".prompt-box [contenteditable=true]").first();
      const add = page.locator(".compose-add");
      const menu = page.locator(".add-menu");
      await page.setViewportSize({ width: 320, height: 590 });
      await input.fill("Quarterly sales comparison");
      await add.tap();
      await menu.getByRole("button", { name: "Stash draft" }).tap();
      await expect(input).toHaveText("");
      await expect(add).toHaveAttribute("data-stashed", "1");
      await add.tap();
      await menu.getByText("Stashed drafts").tap();
      const draft = page
        .getByRole("button", { name: /Quarterly sales/ })
        .first();
      await expect(draft).toBeVisible();
      await capture(page, "touch-stash");
      for (const target of [
        draft,
        page.getByRole("button", { name: "Close prompt stash" }),
        page.getByRole("button", { name: "Delete stash" }),
      ]) {
        expect
          .soft(
            await target.evaluate((n) =>
              Math.min(n.clientHeight, n.clientWidth),
            ),
            "Stashed row",
          )
          .toBeGreaterThanOrEqual(40);
      }
      await draft.tap();
      await expect(input).toHaveText("Quarterly sales comparison");
      await expect(add).not.toHaveAttribute("data-stashed");
      let release!: () => void;
      api.enqueue({
        kind: "sse_text",
        chunks: ["Examining reports"],
        waitBeforeFinish: new Promise<void>((r) => {
          release = r;
        }),
      });
      const stop = page.locator(".compose-bar .stop-turn");
      try {
        await page.locator(".compose-bar .wb-send").tap();
        await expect.poll(() => api.requests.length).toBe(1);
        await expect(stop).toBeVisible();
        await input.fill("Also compare the returns");
        const bar = page.locator(".prompt-box .compose-bar");
        await expect(bar.locator(".interrupt-send")).toBeVisible();
        for (const [width, height] of [
          [320, 590],
          [390, 680],
          [320, 305],
          [480, 174],
          [600, 190],
          [640, 214],
          [767, 215],
          [840, 186],
          [390, 690],
        ]) {
          await page.setViewportSize({ width, height });
          await input.focus();
          await expect
            .soft(input)
            .toBeInViewport({ ratio: 0.98, timeout: 800 });
          await capture(page, "touch-busy-" + width + "x" + height);
          if (height <= 250)
            expect
              .soft(
                await bar.evaluate((n) => n.clientHeight),
                "Single row with landscape IME",
              )
              .toBeLessThanOrEqual(50);
          const errors = () =>
            bar.evaluate((b) => {
              const box = b.closest(".prompt-box")!.getBoundingClientRect();
              return [...b.querySelectorAll("button")]
                .filter((n) => n.clientWidth > 0)
                .flatMap((n) => {
                  const r = n.getBoundingClientRect();
                  const points = [r.left + 3, r.right - 3];
                  const hit = points.every((x) =>
                    n.contains(
                      document.elementFromPoint(x, r.top + r.height / 2),
                    ),
                  );
                  return r.left < box.left - 1 ||
                    r.right > box.right + 1 ||
                    !hit ||
                    r.width < 40 ||
                    r.height < 40
                    ? [
                        {
                          button: n.getAttribute("aria-label") || n.className,
                          w: r.width,
                          h: r.height,
                          hit,
                        },
                      ]
                    : [];
                });
            });
          await expect.soft
            .poll(errors, {
              message: "Controls at " + width + "x" + height,
              timeout: 800,
            })
            .toEqual([]);
        }
        await stop.tap();
        await expect(stop).toHaveCount(0);
        await expect(input).toHaveText("Also compare the returns");
        expect(api.requests).toHaveLength(1);
      } finally {
        release();
      }
    });
  });
});

test("98 · short model names use the space freed by a hidden profile", async ({
  page,
}) => {
  await withChat(page, async ({ create }) => {
    for (const [i, model] of [
      "fixture",
      "family-version-6-extended-2026",
    ].entries()) {
      if (i) {
        await page.setViewportSize({ width: 1366, height: 860 });
        const id = await create("Fit the complete model", { model });
        await page.reload();
        await page
          .locator('[data-thread-id="' + id + '"] .side-thread')
          .click();
      }
      const bar = page.locator(".chat-canvas .compose-bar");
      const name = bar.locator(".active-model-name");
      await expect(name).toHaveText(model);
      const sizes = i
        ? [[1366, 860]]
        : [
            [390, 820],
            [430, 760],
            [670, 230],
          ];
      for (const [width, height] of sizes) {
        await page.setViewportSize({ width, height });
        await expect(bar).toBeVisible();
        if (!i) await expect(bar.locator(".active-model-source")).toBeHidden();
        await expect.soft
          .poll(() => name.evaluate((el) => el.scrollWidth - el.clientWidth), {
            timeout: 900,
            message: "Clipped model at " + width + " × " + height,
          })
          .toBeLessThanOrEqual(1);
        if (width === 390) await capture(page, "short-model");
      }
    }
  });
});
