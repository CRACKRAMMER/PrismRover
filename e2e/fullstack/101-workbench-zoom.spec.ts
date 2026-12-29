import {
  chromium,
  expect,
  test,
  type Locator,
  type Page,
} from "@playwright/test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { withChat } from "../fixtures/chat";

// Actual browser zoom changes CSS geometry, pointer mapping and DPR together.
// A persistent context here is private to a single test and removed on exit.
async function zoomedWindow(
  factor: number,
  run: (page: Page) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "prism-browser-zoom-"));
  try {
    const profile = join(dir, "Default");
    await mkdir(profile);
    const zoom = Math.log(factor) / Math.log(1.2);
    await writeFile(
      join(profile, "Preferences"),
      JSON.stringify({
        profile: { default_zoom_level: zoom },
        partition: { default_zoom_level: { x: zoom } },
      }),
    );
    const context = await chromium.launchPersistentContext(dir, {
      channel: "chromium",
      args: ["--window-size=1280,860"],
      viewport: null,
      reducedMotion: "reduce",
      colorScheme: factor === 2 ? "dark" : "light",
    });
    try {
      const page = context.pages()[0];
      await page.addInitScript(() => {
        localStorage.setItem("prismrover.system-notices", "off");
        localStorage.setItem(
          "prismrover.appearance.v1",
          JSON.stringify({
            shared: { style: "rover" },
            local: { fontSize: 20, motion: "reduced" },
          }),
        );
      });
      await run(page);
    } finally {
      await context.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
function onScreen(el: Locator) {
  return el.evaluate((node) => {
    const b = node.getBoundingClientRect();
    const top = document.elementFromPoint(
      b.x + b.width / 2,
      b.y + b.height / 2,
    );
    return (
      b.height > 0 &&
      b.width > 0 &&
      b.left >= -1 &&
      b.right <= innerWidth + 1 &&
      b.top >= -1 &&
      b.bottom <= innerHeight + 1 &&
      node.contains(top)
    );
  });
}
async function evidence(page: Page, name: string) {
  if (!process.env.PRISM_EVIDENCE) return;
  // No CSS-pixel clip. At real desktop zoom the surface is larger than innerWidth.
  const session = await page.context().newCDPSession(page);
  try {
    const { data } = await session.send("Page.captureScreenshot", {
      format: "png",
    });
    await writeFile(
      join(process.env.PRISM_EVIDENCE, name + ".png"),
      Buffer.from(data, "base64"),
    );
  } finally {
    await session.detach();
  }
}

for (const zoom of [1.25, 2]) {
  test(
    "101 · " +
      zoom * 100 +
      "% browser zoom keeps the question, answer and unsent draft independent",
    async () => {
      await zoomedWindow(zoom, (page) =>
        withChat(page, async ({ host, threadId, api }) => {
          expect(await page.evaluate(() => devicePixelRatio)).toBeCloseTo(
            zoom,
            2,
          );
          expect(await page.evaluate(() => innerWidth)).toBeCloseTo(
            1280 / zoom,
            0,
          );
          const compose = page
            .locator(".compose-wrap [contenteditable=true]")
            .first();
          const draft = "补充信息只留作草稿，请确认渠道与退货比例。";
          const dock = page.locator(".decision-card");
          const question = "本次核对销售收入时，是否需要包含已退款的门店订单？";
          const ask = host
            .rpcCall("question.ask", {
              threadId,
              title: "Sales review",
              questions: [
                {
                  id: "channel",
                  prompt: question,
                  allowCustom: true,
                  options: [
                    {
                      id: "a",
                      label: "按原始支付时间汇总",
                      recommended: true,
                      description:
                        "先按上月口径汇总，以便比较销售收入和同期增幅。",
                    },
                    {
                      id: "b",
                      label: "按退款日期扣除",
                      description:
                        "退款按实际发生日入账，另行说明统计口径差异。",
                    },
                    {
                      id: "c",
                      label: "排除已全额退款的订单",
                      description: "保留部分退款的订单，单独汇总退款金额。",
                    },
                  ],
                },
              ],
            })
            .catch(() => null);
          await expect(dock).toContainText(question);
          const option = dock.getByRole("button", { name: /按退款日期扣除/ });
          const answer = dock.getByRole("textbox");
          const submit = dock.getByRole("button", { name: "Submit" });
          await evidence(page, "zoom-empty-" + zoom * 100);
          if (zoom === 2) {
            const header = page.locator(".mobile-header");
            expect
              .soft(
                await header.evaluate((el) => {
                  const b = el.getBoundingClientRect();
                  const thread = el
                    .querySelector(".mobile-thread")!
                    .getBoundingClientRect();
                  return Math.min(thread.top - b.top, b.bottom - thread.bottom);
                }),
                "Header text has vertical room",
              )
              .toBeGreaterThanOrEqual(2);
          }
          const list = page.locator(".decision-body");
          await list.focus();
          await page.keyboard.press("3");
          const third = dock.getByRole("button", { name: /排除已全额退款/ });
          await expect(third).toHaveAttribute("aria-pressed", "true");
          await expect.soft
            .poll(() => onScreen(third), {
              timeout: 650,
              message: "Keyboard choice remains readable",
            })
            .toBe(true);
          const dockOverflow = () =>
            page
              .locator(".conversation-dock")
              .evaluate((el) => el.scrollHeight - el.clientHeight);
          await expect.soft
            .poll(dockOverflow, {
              timeout: 650,
              message: "No scrolling the entire dock to see the composer",
            })
            .toBeLessThanOrEqual(1);
          const promptBox = page.locator(".compose-wrap .prompt-box");
          await expect.soft
            .poll(() => onScreen(promptBox), {
              timeout: 650,
              message: "Compact draft is not covered by navigation",
            })
            .toBe(true);
          await expect.soft
            .poll(() => onScreen(compose), {
              timeout: 1200,
              message: "Compact draft field visible",
            })
            .toBe(true);
          await option.click();
          await expect.soft
            .poll(() => onScreen(submit), {
              timeout: 650,
              message: "Can confirm selection without looking for Submit",
            })
            .toBe(true);
          await expect(option).toHaveAttribute("aria-pressed", "true");
          await compose.fill(draft);
          await expect(compose).toHaveText(draft);
          await evidence(page, "zoom-reply-" + zoom * 100);
          const usage=await page.locator(".compose-wrap .active-model-label").evaluate(el=>{
            const source=el.querySelector(".active-model-source")!;
            const name=el.querySelector(".active-model-name")!;
            const prefix=source.firstElementChild!;
            const glyphs=new Range();
            glyphs.selectNodeContents(name);
            // A short model should not reserve 70% of the row as empty space.
            return {gap:glyphs.getBoundingClientRect().left-source.getBoundingClientRect().right,
              clipped:prefix.scrollWidth>prefix.clientWidth+1,
            };
          });
          expect.soft(usage.gap,"Source, separator and model stay adjacent").toBeLessThan(2);
          expect.soft(usage.clipped,"Use the free space for the API profile").toBe(false);
          await expect.soft
            .poll(() => onScreen(option), {
              timeout: 650,
              message: "Selected answer stays readable when the draft expands",
            })
            .toBe(true);
          await expect.soft
            .poll(dockOverflow, {
              timeout: 650,
              message: "Reply and draft fit together",
            })
            .toBeLessThanOrEqual(1);
          await expect.soft
            .poll(() => onScreen(answer), {
              timeout: 650,
              message: "Answer still reachable while drafting",
            })
            .toBe(true);
          await answer.fill("仅统计本季度");
          await expect(answer).toHaveValue("仅统计本季度");
          await submit.scrollIntoViewIfNeeded();
          await expect.soft
            .poll(() => onScreen(submit), {
              timeout: 1200,
              message: "Submit button visible",
            })
            .toBe(true);
          await evidence(page, "zoom-action-" + zoom * 100);
          await submit.click();
          await expect(dock).toHaveCount(0);
          const reply = await ask;
          expect(JSON.stringify(reply)).toContain("仅统计本季度");
          expect(JSON.stringify(reply)).not.toContain(draft);
          expect(api.requests).toHaveLength(0);
          await expect(compose).toHaveText(draft);
          await expect.poll(() => onScreen(compose)).toBe(true);
        }),
      );
    },
  );
}
