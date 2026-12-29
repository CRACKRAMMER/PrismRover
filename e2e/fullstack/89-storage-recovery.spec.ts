import { expect, test } from "@playwright/test";
import {
  attachBrowserErrorCollector,
  startWebPreview,
} from "../fixtures/webServer";
import { withChat } from "../fixtures/chat";

test("89 · denied browser storage cannot prevent the offline shell opening", async ({
  page,
}) => {
  const preview = await startWebPreview();
  const errors = attachBrowserErrorCollector(page);
  let sockets = 0;
  page.on("websocket", () => {
    sockets++;
  });
  try {
    await page.addInitScript(() => {
      for (const key of ["localStorage", "sessionStorage"])
        Object.defineProperty(window, key, {
          configurable: true,
          get() {
            throw new DOMException("Storage blocked for test", "SecurityError");
          },
        });
    });
    await page.goto(preview.url);
    await expect(page.locator(".rover-root")).toBeVisible({ timeout: 2600 });
    await expect(page.getByText(/Render Error/)).toHaveCount(0);
    await expect(
      page.getByText("连接远程主机", { exact: true }).first(),
    ).toBeVisible();
    expect(sockets).toBe(0);
    errors.assertClean();
  } finally {
    await preview.close();
  }
});

test("89 · invalid sidebar values do not hide the workbench or block a live profile", async ({
  page,
}) => {
  await withChat(page, async ({ api }) => {
    await page.addInitScript(() => {
      localStorage.setItem(
        "prismrover.sidebarPrefs.v1",
        JSON.stringify({
          groupBy: 42,
          sortBy: {},
          subtitle: ["branch"],
          providerFilter: { wrong: "key" },
          pinnedThreadIdsByHost: { primary: { wrong: [] } },
          manualRepoOrderByHost: { primary: { bad: 1 } },
          readAtByHostThread: { primary: { date: "fake" } },
          unreadOnly: "false",
          archivedOnly: "false",
        }),
      );
    });
    await page.reload();
    const session = page
      .locator(".session-row")
      .getByText("Interaction tests", { exact: true });
    await expect(session).toBeVisible({ timeout: 2400 });
    await session.click();
    const box = page.locator(".prompt-box [contenteditable=true]");
    await expect(box).toBeVisible();
    expect(api.requests).toHaveLength(0);
  });
});

test("89 · a storage failure keeps the prompt through a foreign clear and session switch", async ({
  page,
}) => {
  await withChat(page, async ({ create, api }) => {
    await create("Sibling");
    const switchTo = (name: string) =>
      page.locator(".session-row").getByText(name, { exact: true }).click();
    const editor = page.locator(".prompt-box [contenteditable=true]");
    await expect(editor).toBeVisible();
    await page.evaluate(() => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("prism.rover.v1.messages.")) {
          throw new DOMException("Draft quota for test", "QuotaExceededError");
        }
        write.call(this, key, value);
      };
    });
    await editor.pressSequentially("unsaved");
    await expect(page.getByText(/Copy your draft before closing/)).toHaveCount(
      1,
    );
    await switchTo("Sibling");
    await expect(editor).not.toContainText("unsaved");
    await page.evaluate(() =>
      window.dispatchEvent(new StorageEvent("storage", { key: null })),
    );
    await switchTo("Interaction tests");
    await expect(editor).toContainText("unsaved");
    expect(api.requests).toHaveLength(0);
  });
});
