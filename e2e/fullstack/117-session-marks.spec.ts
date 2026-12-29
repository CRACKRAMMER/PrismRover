import { test, expect, type Page } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import { pairDevice } from "../fixtures/proverd";
import {
  attachBrowserErrorCollector,
  seedLiveConnection,
} from "../fixtures/webServer";
import type { RpcResult } from "../../packages/protocol/schema";

const row = (p: Page, id: string) =>
  p.locator('.side-thread-dnd[data-thread-id="' + id + '"]');
const mark = (p: Page, id: string) =>
  row(p, id).locator('[aria-label="Marked done"]');
async function shortcut(p: Page, key: string) {
  await p.evaluate(() => {
    (document.activeElement as HTMLElement)?.blur();
  });
  await p.keyboard.press("Control+" + key);
}

test("117 · a host mark reaches a control desktop, preserves a live turn and queued work and cannot be undone over newer edits", async ({
  page,
  browser,
}) => {
  await withChat(page, async ({ host, api, threadId }) => {
    const view = await pairDevice(host, "Reader", "view");
    const other = await pairDevice(host, "Peer", "control");
    const peer = await browser.newPage({
      viewport: { width: 1230, height: 830 },
    });
    const errors = attachBrowserErrorCollector(peer);
    const read = async () =>
      (await host.rpcCall<RpcResult<"thread.get">>("thread.get", { threadId }))
        .thread;
    const desk = async () =>
      (await host.rpcCall<RpcResult<"thread.list">>("thread.list")).desk!
        .sessions[threadId];
    let finish!: () => void;
    api.enqueue({
      kind: "sse_text",
      chunks: ["Mark while working", "; finished"],
      waitBeforeFinish: new Promise<void>((r) => {
        finish = r;
      }),
    });
    api.enqueue({ kind: "sse_text", chunks: ["Follow up preserved"] });
    try {
      await seedLiveConnection(peer, {
        localHttpUrl: host.runtime.localHttpUrl,
        authToken: other.token,
        locale: "en",
      });
      await peer.goto(new URL(page.url()).origin);
      await row(peer, threadId).locator(".side-thread").click();
      const request = { threadId, markedDone: true, expectedRevision: 0 };
      await expect(view.call("thread.setDone", request)).rejects.toThrow();
      const input = page.locator(".prompt-box [role=textbox]").first();
      await input.fill("First task");
      await input.press("Enter");
      await expect(page.getByText(/Mark while working/).first()).toBeVisible();
      await input.fill("Please follow up after this");
      await input.press("Enter");
      await expect.poll(async () => (await desk()).queue.length).toBe(1);
      const before = await read();
      const queue = (await desk()).queue;
      await shortcut(page, "Shift+s");
      await expect(mark(page, threadId)).toBeVisible();
      await expect(mark(peer, threadId)).toBeVisible();
      expect(await read()).toMatchObject({
        markedDone: true,
        doneRevision: 1,
        turnCount: before.turnCount,
        status: before.status,
        stateVersion: before.stateVersion,
      });
      expect((await desk()).queue).toEqual(queue);
      await shortcut(page, "z");
      await expect(mark(peer, threadId)).toHaveCount(0);
      await expect(mark(page, threadId)).toHaveCount(0);
      expect(await read()).toMatchObject({
        markedDone: false,
        doneRevision: 2,
      });
      await shortcut(page, "Shift+s");
      await expect(mark(peer, threadId)).toBeVisible();
      await row(peer, threadId)
        .getByRole("button", { name: "Session actions" })
        .click({ force: true });
      await peer
        .locator(".session-menu")
        .getByRole("button", { name: "Mark not done", exact: true })
        .click();
      await expect(mark(page, threadId)).toHaveCount(0);
      await other.call("thread.setDone", { ...request, expectedRevision: 4 });
      await expect(mark(page, threadId)).toBeVisible();
      await shortcut(page, "z");
      await expect(
        page.getByText(/Session mark changed or unavailable/),
      ).toBeVisible();
      await expect(
        host.rpcCall("thread.setDone", {
          ...request,
          expectedRevision: 3,
          markedDone: false,
        }),
      ).rejects.toThrow();
      finish();
      await expect(
        page.getByText("Follow up preserved", { exact: true }).first(),
      ).toBeVisible();
      await expect.poll(async () => (await read()).status).toBe("idle");
      expect(await read()).toMatchObject({
        markedDone: true,
        doneRevision: 5,
        turnCount: 2,
      });
      await expect(mark(peer, threadId)).toBeVisible();
      await peer.reload();
      await expect(mark(peer, threadId)).toBeVisible();
      errors.assertClean();
    } finally {
      finish();
      await peer.close();
    }
  });
});

test("117 · undo acts once on a local pin, leaves text editing alone, and never changes agent state", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId }) => {
    const pinned = row(page, threadId).locator('[aria-label="Pinned"]').first();
    const input = page.locator(".prompt-box [role=textbox]").first();
    await shortcut(page, "Shift+p");
    await expect(pinned).toBeVisible();
    await input.click();
    await page.keyboard.type("native undo");
    await input.press("Control+z");
    await expect(pinned).toBeVisible();
    await shortcut(page, "z");
    await expect(pinned).toHaveCount(0);
    await shortcut(page, "z");
    await expect(pinned).toHaveCount(0);
    const { thread } = await host.rpcCall<RpcResult<"thread.get">>(
      "thread.get",
      { threadId },
    );
    expect(thread).toMatchObject({
      markedDone: false,
      doneRevision: 0,
      status: "idle",
      turnCount: 0,
    });
  });
});
