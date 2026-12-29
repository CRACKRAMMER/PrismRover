import { test, expect } from "@playwright/test";
import { withChat } from "../fixtures/chat";

test("120 · pointer identity, window blur and unmount release a scrollbar drag, interrupted jumps release scrollend", async ({
  page,
}) => {
  await withChat(page, async ({ host }) => {
    const {
      worktrees: [tree],
    } = await host.rpcCall<{ worktrees: { id: string; repoId: string }[] }>(
      "worktree.list",
    );
    await host.rpcCall("thread.import", {
      repoId: tree.repoId,
      worktreeId: tree.id,
      title: "Drag history",
      provider: "api",
      messages: Array.from({ length: 24 }, (_, i) => [
        { role: "user", text: "User prompt " + i },
        { role: "assistant", text: "The findings for this item. ".repeat(18) },
      ]).flat(),
    });
    await page.reload();
    await page
      .locator(".session-row")
      .getByText("Drag history", { exact: true })
      .click();
    const view = page.locator(".thread-events");
    await expect(view).toBeVisible();
    const cdp = await page.context().newCDPSession(page);
    const listeners = async (expression: string, events: string[]) => {
      const { result } = await cdp.send("Runtime.evaluate", { expression });
      const id = result.objectId!;
      try {
        const rows = await cdp.send("DOMDebugger.getEventListeners", {
          objectId: id,
          depth: 0,
        });
        const selected = rows.listeners.filter((l) => events.includes(l.type));
        if (events.length === 1) return selected.length;
        // Exclude browser/UI-library pointerup hooks that have no matching
        // pointercancel handler at the same source location.
        return selected.filter(
          (l) =>
            l.useCapture &&
            selected.some(
              (x) =>
                l.type !== x.type &&
                l.scriptId === x.scriptId &&
                l.lineNumber === x.lineNumber &&
                l.columnNumber === x.columnNumber,
            ),
        ).length;
      } finally {
        await cdp.send("Runtime.releaseObject", { objectId: id });
      }
    };
    const drags = () => listeners("window", ["pointerup", "pointercancel"]);
    const scrolling = () =>
      listeners('document.querySelector(".thread-events")', ["scrollend"]);
    const base = await drags(),
      ends = await scrolling();
    await view.evaluate((el) => {
      el.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "Home" }),
      );
      el.scrollTop = 10;
    });
    const jump = page.getByRole("button", { name: "Jump to bottom" });
    await expect(jump).toBeVisible();
    // Start, then interrupt on the same frame before a native scrollend.
    await jump.evaluate((el) => {
      if (!(el instanceof HTMLButtonElement)) throw new Error("missing jump button");
      el.click();
      const v = document.querySelector(".thread-events")!;
      v.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 12,
          clientX: v.getBoundingClientRect().right - 1,
        }),
      );
    });
    expect(await drags()).toBe(base + 2);
    expect.soft(await scrolling(), "cancelled smooth jump").toBe(ends);
    await page.evaluate(() =>
      window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 13 })),
    );
    expect.soft(await drags(), "unrelated pointer").toBe(base + 2);
    await page.evaluate(() =>
      window.dispatchEvent(
        new PointerEvent("pointercancel", { pointerId: 12 }),
      ),
    );
    expect.soft(await drags(), "matching cancellation").toBe(base);
    const drag = () =>
      view.evaluate((el) =>
        el.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            pointerId: 14,
            clientX: el.getBoundingClientRect().right - 1,
          }),
        ),
      );
    await drag();
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    expect.soft(await drags(), "focus left the window").toBe(base);
    await drag();
    await page.keyboard.press("Control+n");
    await expect(page.locator(".starter [role=textbox]")).toBeVisible();
    expect(await drags(), "previous chat unmounted").toBe(base);
    await cdp.detach();
  });
});
