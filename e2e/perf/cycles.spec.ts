import { test, expect, type Page } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import { prepareFakeBinary } from "../fixtures/webServer";
import { sampleHost, summary } from "./resources";
import type { PtySession } from "../../packages/protocol/schema";

// Keep the observability bookkeeping out of production. Use numbers only, so
// the probe doesn't keep callbacks, DOM nodes or socket objects alive.
async function countResources(page: Page) {
  let sockets = 0;
  page.on("websocket", (socket) => {
    sockets++;
    socket.once("close", () => sockets--);
  });
  await page.addInitScript(() => {
    const active = new Set<number>();
    const intervals = new Set<number>();
    const timeout = window.setTimeout.bind(window);
    const interval = window.setInterval.bind(window);
    const clear = window.clearTimeout.bind(window);
    window.setTimeout = ((
      fn: TimerHandler,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (typeof fn !== "function") return timeout(fn, ms, ...args);
      const id = timeout(() => {
        active.delete(id);
        fn.apply(window, args);
      }, ms);
      active.add(id);
      return id;
    }) as typeof window.setTimeout;
    window.setInterval = ((
      fn: TimerHandler,
      ms?: number,
      ...args: unknown[]
    ) => {
      const id = interval(fn, ms, ...args);
      intervals.add(id);
      return id;
    }) as typeof window.setInterval;
    window.clearInterval = window.clearTimeout = (id?: string | number | NodeJS.Timeout) => {
      if (typeof id === "number") {
        active.delete(id);
        intervals.delete(id);
      }
      clear(id);
    };
    Object.defineProperty(window, "__timers", {
      get: () => ({ timeouts: active.size, intervals: intervals.size }),
    });
  });
  const client = await page.context().newCDPSession(page);
  await client.send("Performance.enable");
  return async () => {
    await client.send("HeapProfiler.collectGarbage");
    const { metrics } = await client.send("Performance.getMetrics");
    const values = Object.fromEntries(
      metrics.map(({ name, value }) => [name, value]),
    );
    const timers = await page.evaluate(
      () =>
        (
          window as unknown as {
            __timers: { timeouts: number; intervals: number };
          }
        ).__timers,
    );
    return {
      windows: page.context().pages().length,
      connections: sockets,
      heapKiB: Math.round(values.JSHeapUsedSize / 1024),
      listeners: values.JSEventListeners,
      nodes: values.Nodes,
      ...timers,
    };
  };
}

test("50 reopen, attach and cancel cycles leave no draft, shell, socket, timer or helper behind", async ({
  page,
}) => {
  test.skip(process.platform !== "linux", "measures process trees in procfs");
  test.setTimeout(240_000);
  const browser = await countResources(page);
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  await withChat(page, async ({ host, create }) => {
    const path = await prepareFakeBinary(host.home, "fakeCodexServer.mjs");
    await host.rpcCall("agent.setCliOverride", { providerId: "codex", path });
    await create("Repeat cancellation", {
      provider: "codex",
      profileId: "",
      policy: "auto",
    });
    await page
      .locator(".session-row")
      .getByText("Repeat cancellation", { exact: true })
      .click();
    const input = page.locator(".prompt-box [role=textbox]").first();
    const sessions = async () =>
      (
        await host.rpcCall<{ sessions: PtySession[] }>("pty.list")
      ).sessions.filter((s) => s.status === "running");
    const close = button("Close terminal tab and keep running");
    const reopen = button("Background · 1");
    const watching = button("Watching · Take control");
    const own = page.getByText("In control", { exact: true });
    await page.keyboard.press("Control+Backquote");
    await button("New Shell").click();
    await expect(own).toBeVisible();
    const [{ id, pid }] = await sessions();
    await close.click();
    const samples = [];
    for (let i = 0; i <= 50; i++) {
      await reopen.click();
      await page.getByRole("button", { name: /Reopen/ }).click();
      await expect(watching.or(own)).toBeVisible();
      if (await watching.isVisible()) await watching.click();
      await expect(own).toBeVisible();
      expect(await sessions()).toMatchObject([{ id, pid }]);
      await close.click();
      await expect(page.locator(".xterm-helper-textarea")).toHaveCount(0);
      await input.fill("STEERING_TEST hold " + i);
      await input.press("Enter");
      await expect(
        page
          .locator(".streaming-reply")
          .getByText("Ready for a correction", { exact: true }),
      ).toBeVisible();
      await page.locator(".stop-turn").click();
      await expect(page.locator(".stop-turn")).toHaveCount(0);
      await expect(page.locator(".streaming-reply")).toHaveCount(0);
      if (i % 10 === 0) {
        await expect
          .poll(async () => (await sampleHost(host)).children)
          .toBe(1);
        const sample = { ...(await browser()), ...(await sampleHost(host)) };
        samples.push(sample);
        console.log(i, JSON.stringify(sample));
      }
    }
    await reopen.click();
    await page.getByRole("button", { name: /Reopen/ }).click();
    await expect(watching.or(own)).toBeVisible();
    if (await watching.isVisible()) await watching.click();
    await button("Stop process").click();
    await button("Confirm stop").click();
    await expect.poll(sessions).toHaveLength(0);
    await expect.poll(async () => (await sampleHost(host)).children).toBe(0);
    await expect(input).toHaveText("");
    const stats = summary(samples);
    console.log(JSON.stringify(stats));
    for (const [key, budget] of Object.entries({
      connections: 0,
      windows: 0,
      fd: 3,
      sockets: 2,
      intervals: 2,
      timeouts: 6,
      heapKiB: 6144,
      listeners: 60,
      rssKiB: 12288,
    })) {
      const { first, last } = stats[key];
      expect.soft(last! - first, key + " growth").toBeLessThanOrEqual(budget);
    }
  });
});
