// Quick regression by default. --soak gives one warm-up then five 60s
// measurements per viewport. Build and preview an isolated component entry.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build, preview } from "vite";
import { chromium } from "playwright";

const soak = process.argv.includes("--soak");
const root = resolve("apps/web");
const outDir = await mkdtemp(join(tmpdir(), "rover-stress-"));
let browser, server;
try {
  await build({
    root,
    logLevel: "error",
    build: { outDir },
    plugins: [
      {
        name: "timeline-stress",
        enforce: "pre",
        load(id) {
          if (id === resolve(root, "src/main.tsx"))
            return readFile("e2e/perf/timeline.jsx", "utf8");
        },
      },
    ],
  });
  server = await preview({
    root,
    configFile: false,
    build: { outDir },
    preview: { host: "127.0.0.1", port: 0 },
  });
  const url = server.resolvedUrls.local[0];
  browser = await chromium.launch();
  for (const width of [1366, 390]) {
    for (let trial = soak ? 0 : 1; trial <= (soak ? 5 : 1); trial++) {
      const page = await browser.newPage({ viewport: { width, height: 820 } });
      const session = await page.context().newCDPSession(page);
      await session.send("Performance.enable");
      const metrics = async () => {
        const { metrics } = await session.send("Performance.getMetrics");
        return Object.fromEntries(
          metrics.map(({ name, value }) => [name, value]),
        );
      };
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.route("**/*", (r) =>
        r.request().url().startsWith(url) ? r.continue() : r.abort(),
      );
      await page.routeWebSocket(/.*/, (socket) => socket.close());
      await page.goto(url);
      assert.deepEqual(errors, []);
      const before = await metrics();
      const start = await page.evaluate(() => window.start());
      const editor = page.locator(".prompt-box [contenteditable=true]");
      await editor.click();
      for (let step = 0; step < 20; step++) {
        await page.keyboard.insertText("写");
        await page.waitForFunction(
          (n) => window.inputSamples.length >= n,
          step + 1,
          { timeout: 2000 },
        );
      }
      assert.equal(await editor.textContent(), "写".repeat(20));
      const history = await page.evaluate(
        (seconds) => window.readHistory(seconds),
        soak && trial > 0 ? 60 : 1,
      );
      assert.equal(history.inputToPaintMs.n, 20);
      await page.keyboard.press("Control+f");
      const input = page
        .locator(
          '[aria-label="Find in conversation"],[aria-label="在当前对话中搜索"]',
        )
        .locator("input");
      const target = page
        .locator('[data-turn-key="turn-93"] .chat-call')
        .nth(9);
      await input.fill("contents of src/entry-93-10.ts");
      await target.waitFor({ state: "visible", timeout: 3000 });
      await page.waitForFunction(
        () => {
          const row = document.querySelectorAll(
            '[data-turn-key="turn-93"] .chat-call',
          )[9];
          const view = document.querySelector("[data-timeline-for]");
          if (!row || !view) return false;
          const r = row.getBoundingClientRect(),
            v = view.getBoundingClientRect();
          return r.bottom > v.top && r.top < v.bottom;
        },
        null,
        { timeout: 3000 },
      );
      for (let i = 0; i < 40; i++) {
        const turn = ((i * 41) % 250) + 1;
        await input.fill("Task " + turn + " —");
        await page
          .locator('[data-turn-key="turn-' + turn + '"] .sent-prompt')
          .waitFor({ state: "attached", timeout: 3000 });
      }
      const after = await metrics();
      const finish = await page.evaluate(() => window.finish());
      await session.send("HeapProfiler.collectGarbage");
      const stable = await metrics();
      const values = (m) => ({
        heapMiB: +(m.JSHeapUsedSize / 1048576).toFixed(1),
        nodes: m.Nodes,
        listeners: m.JSEventListeners,
      });
      const revisits = [];
      for (let n = 0; n < 6; n++) {
        await page.evaluate(() => window.revisit());
        await session.send("HeapProfiler.collectGarbage");
        revisits.push(values(await metrics()));
      }
      console.log(
        JSON.stringify({
          browser: browser.version(),
          width,
          trial,
          ...start,
          ...history,
          ...finish,
          layouts: after.LayoutCount - before.LayoutCount,
          styles: after.RecalcStyleCount - before.RecalcStyleCount,
          baseline: values(before),
          loaded: values(after),
          unmounted: values(stable),
          revisits,
        }),
      );
      // Compare like-for-like after the first remount, not with an empty
      // document. The React root, shared CSS and browser runtime stay loaded.
      const first = revisits[0];
      for (const row of revisits.slice(1)) {
        assert.ok(
          row.listeners <= first.listeners + 5,
          "retained timeline listeners",
        );
        assert.ok(row.nodes <= first.nodes + 64, "retained timeline nodes");
        assert.ok(row.heapMiB <= first.heapMiB + 2, "retained timeline heap");
      }
      assert.deepEqual(errors, []);
      await page.close();
    }
  }
} finally {
  await browser?.close();
  await server?.close();
  await rm(outDir, { recursive: true, force: true });
}
