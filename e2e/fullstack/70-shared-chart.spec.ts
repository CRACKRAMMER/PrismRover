import { test, expect } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import {
  attachBrowserErrorCollector,
  seedLiveConnection,
} from "../fixtures/webServer";
import { pairDevice } from "../fixtures/proverd";
import type { ChartShares, ChartView } from "@prism-rover/protocol";

export const chart = {
  board: "Sales overview",
  title: "Regional sales",
  revision: "rev3",
  category: "Region",
  measure: "Revenue",
  rows: [
    { label: "North", value: 122 },
    { label: "South", value: 82 },
  ],
};

test("70 · only the host can share a bounded chart, and only the named device and chat can open it", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId, create }) => {
    const other = await create("Sibling");
    const {
      worktrees: [wt],
    } = await host.rpcCall<{ worktrees: { id: string }[] }>("worktree.list");
    const a = await pairDevice(host, "Reader", "view"),
      b = await pairDevice(host, "Other", "control");
    const scope = { threadId, worktreeId: wt.id };
    const status = () =>
      host.rpcCall<ChartShares>("chart.share", { ...scope, action: "list" });
    const offer = async () => ({
      ...scope,
      action: "publish",
      generation: (await status()).generation,
      deviceId: a.id,
      chart,
    });
    const initial = await offer();
    for (const device of [a, b]) {
      await expect(device.call("chart.share", initial)).rejects.toThrow();
      await expect(
        device.call("chart.snapshots", { ...scope, deviceId: a.id }),
      ).rejects.toThrow();
    }
    for (const bad of [
      { ...chart, sql: "private" },
      { ...chart, rows: Array(101).fill(chart.rows[0]) },
      { ...chart, rows: [{ label: "", value: 0 }] },
    ]) {
      await expect(
        host.rpcCall("chart.share", { ...initial, chart: bad }),
      ).rejects.toThrow();
    }
    const shared = await host.rpcCall<ChartShares>("chart.share", initial);
    expect(shared.items).toHaveLength(1);
    const snapshotId = shared.items[0].id;
    const request = { ...scope, snapshotId };
    const list = await a.call<ChartView>("chart.snapshots", scope);
    expect(list.items[0].id).toBe(snapshotId);
    expect(JSON.stringify(list)).not.toContain("North");
    expect(JSON.stringify(list)).not.toContain(a.id);
    await expect(b.call("chart.snapshots", scope)).resolves.toMatchObject({
      items: [],
    });
    await expect(b.call("chart.snapshots", request)).rejects.toThrow();
    await expect(
      a.call("chart.snapshots", { ...request, threadId: other }),
    ).rejects.toThrow();
    await expect(
      a.call("chart.snapshots", { ...request, worktreeId: "wrong" }),
    ).rejects.toThrow();
    await expect(a.call("chart.snapshots", request)).resolves.toMatchObject({
      chart,
    });
    await host.rpcCall("chart.share", {
      ...request,
      action: "withdraw",
      generation: shared.generation,
    });
    await expect(host.rpcCall("chart.share", initial)).rejects.toThrow();
    await expect(a.call("chart.snapshots", request)).rejects.toThrow();
    await host.rpcCall("chart.share", await offer());
    await host.rpcCall("device.setAccess", { id: a.id, access: "control" });
    await host.rpcCall("device.setAccess", { id: a.id, access: "view" });
    expect((await status()).items).toHaveLength(0);
    await host.rpcCall("chart.share", await offer());
    await page.goto("about:blank"); // API restart here. Live reconnect is exercised in 01.
    await host.restart();
    await expect(a.call("chart.snapshots", scope)).resolves.toMatchObject({
      items: [],
    });
  });
});

for (const withdraw of [false, true])
  test(
    withdraw
      ? "70 · withdrawal during phone draft acquisition cannot insert a late chart"
      : "70 · returning from a phone chart waits for the original window draft and inserts once at the saved caret",
    async ({ page, browser }) => {
      await withChat(page, async ({ host, threadId, api }) => {
        const device = await pairDevice(host, "Phone", "control");
        const { thread } = await host.rpcCall<{
          thread: { worktreeId: string };
        }>("thread.get", { threadId });
        const scope = { threadId, worktreeId: thread.worktreeId };
        const info = await host.rpcCall<ChartShares>("chart.share", {
          ...scope,
          action: "list",
        });
        const shared = await host.rpcCall<ChartShares>("chart.share", {
          ...scope,
          action: "publish",
          generation: info.generation,
          deviceId: device.id,
          chart,
        });
        const remote = await browser.newPage();
        const errors = attachBrowserErrorCollector(remote);
        try {
          await seedLiveConnection(remote, {
            localHttpUrl: host.runtime.localHttpUrl,
            authToken: device.token,
          });
          await remote.goto(new URL(page.url()).origin);
          await remote
            .locator(".session-row")
            .getByText("Interaction tests", { exact: true })
            .click();
          await remote.setViewportSize({ width: 390, height: 760 });
          const textbox = remote.getByRole("textbox", { name: "Message" });
          await textbox.fill("Before After");
          await textbox.press("Home");
          for (let i = 0; i < 7; i++) await textbox.press("ArrowRight");
          const nav = remote.getByRole("navigation", {
            name: "Mobile workspace tabs",
          });
          await nav.getByText("Tools").click();
          await remote
            .getByRole("button", { name: "Boards", exact: true })
            .click();
          const view = remote.getByRole("region", { name: "Shared boards" });
          await view.getByRole("button", { name: /Regional sales/ }).click();
          await view
            .getByRole("button", { name: "South", exact: true })
            .click();
          await remote.evaluate(() => {
            const request = navigator.locks.request.bind(navigator.locks);
            Object.defineProperty(navigator.locks, "request", {
              configurable: true,
              value: async (...params: Parameters<LockManager["request"]>) => {
                document.body.dataset.receivingDraft = "yes";
                await new Promise<void>((r) =>
                  window.addEventListener("allow-lock", () => r(), {
                    once: true,
                  }),
                );
                return request(...params);
              },
            });
          });
          await view.getByRole("button", { name: /Reference 1 row/ }).click();
          await expect(view).toHaveCount(0);
          await expect(remote.locator("body")).toHaveAttribute(
            "data-receiving-draft",
            "yes",
          );
          await expect(textbox).toHaveCount(0);
          if (withdraw) {
            await host.rpcCall("chart.share", {
              ...scope,
              action: "withdraw",
              generation: shared.generation,
              snapshotId: shared.items[0].id,
            });
            await expect(
              remote.getByText(
                "Could not insert this snapshot. Refresh the board and try again.",
                { exact: true },
              ),
            ).toBeVisible({ timeout: 3000 });
          }
          await remote.evaluate(() => {
            delete (navigator.locks as { request?: unknown }).request;
            window.dispatchEvent(new Event("allow-lock"));
          });
          const chip = textbox.locator("[data-rover-ref=external]");
          if (withdraw) {
            await expect(textbox).toHaveText("Before After");
            await expect(chip).toHaveCount(0);
            expect(api.requests).toHaveLength(0);
            errors.assertClean();
            return;
          }
          await expect(chip).toContainText("Regional sales", { timeout: 3500 });
          await expect(textbox).toHaveText(/Before.*Regional sales.*After/);
          await nav.getByText("Tools").click();
          await nav.getByText("Chat & Approvals").click();
          await expect(chip).toHaveCount(1);
          expect(api.requests).toHaveLength(0);
          errors.assertClean();
        } finally {
          await remote.close();
        }
      });
    },
  );
