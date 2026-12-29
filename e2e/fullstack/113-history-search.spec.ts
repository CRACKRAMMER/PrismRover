import { test, expect, type Page } from "@playwright/test";
import { withChat } from "../fixtures/chat";
async function open(page: Page) {
  await page.keyboard.press("Control+k");
  await page
    .locator("dialog[open]")
    .getByText("AI Vault Full-Text Search")
    .click();
  return page
    .locator("dialog[open]")
    .getByPlaceholder(/Search threads, memories/);
}
test("113 · history clears stale hits, shows errors separately and retries the current search", async ({
  page,
}) => {
  let late: (() => void) | undefined;
  let failure = true;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const server = client.connectToServer();
    client.onMessage((raw) => {
      const msg = JSON.parse(raw.toString());
      const reply = (payload: object) =>
        client.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...payload }));
      if (msg.method === "vault.search") {
        if (msg.params.query === "held") {
          late = () =>
            reply({
              result: {
                hits: [
                  {
                    docId: "delayed",
                    title: "Stale receipt",
                    sourceKind: "memory",
                    snippet: "Old",
                  },
                ],
              },
            });
          return;
        }
        if (msg.params.query === "broken" && failure) {
          failure = false;
          reply({ error: { code: -32603, message: "Search unavailable now" } });
          return;
        }
      }
      if (msg.method === "vault.reindex") {
        reply({
          result: {
            indexed: 1,
            skipped: 3,
            complete: false,
            stats: { totalDocs: 4 },
          },
        });
        return;
      }
      server.send(raw);
    });
    server.onMessage((raw) => client.send(raw));
  });
  await withChat(page, async ({ host }) => {
    await host.rpcCall("vault.reindex", { force: true });
    const box = await open(page);
    const dialog = page.locator("dialog[open]");
    await box.fill("Interaction");
    const result = dialog
      .getByRole("button")
      .filter({ hasText: "Interaction tests" });
    await expect(result).toBeVisible();
    await box.fill("held");
    await expect.poll(() => !!late).toBe(true);
    await expect(result).toHaveCount(0);
    await box.fill("broken");
    late?.();
    await expect(dialog.getByRole("alert")).toContainText(
      "Search unavailable now",
    );
    await expect(dialog).not.toContainText("Stale receipt");
    await expect(dialog).not.toContainText("No matching");
    await dialog.getByRole("button", { name: "Retry search" }).click();
    await expect(dialog).toContainText("No matching");
    await dialog.getByRole("button", { name: "Reindex" }).click();
    await expect(dialog).toContainText("Indexing stopped at the time limit");
  });
});
test("113 · a failed copy preserves the selection, while a successful memory copy omits FTS markers", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let fail = true;
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text: string) => {
          if (fail) {
            fail = false;
            throw new Error("not allowed");
          }
          document.documentElement.dataset.copied = text;
        },
      },
    });
  });
  await withChat(page, async ({ host }) => {
    await host.rpcCall("rover.memory.upsert", {
      title: "Release review",
      category: "fact",
      pinned: false,
      content: "The quickstart guide lives in docs.",
    });
    await host.rpcCall("vault.reindex", { force: true });
    const box = await open(page);
    await box.fill("quickstart");
    const dialog = page.locator("dialog[open]");
    const note = dialog
      .getByRole("button")
      .filter({ hasText: "Release review" });
    await note.click();
    await expect(dialog.getByRole("alert")).toContainText("Could not copy");
    await expect(note).toBeVisible();
    await expect(note.locator("mark")).toHaveText("quickstart");
    await expect(dialog).not.toContainText("[[");
    await note.click();
    await expect(page.locator("html")).toHaveAttribute(
      "data-copied",
      "Release review\nThe quickstart guide lives in docs.",
    );
    await expect(dialog).toContainText("Copied memory excerpt");
    await dialog.getByRole("button", { name: "Sessions", exact: true }).click();
    await expect(note).toHaveCount(0);
    await expect(dialog).toContainText("No matching");
  });
});
test("113 · keyboard handoff keeps the exact query and IME Enter cannot execute an action", async ({
  page,
}) => {
  await withChat(page, async ({ host }) => {
    await host.rpcCall("rover.memory.upsert", {
      title: "Weekly release",
      category: "fact",
      pinned: false,
      content:
        "Open the NebulaChecklist for the next release. Verify the rollback notes.",
    });
    await host.rpcCall("vault.reindex", { force: true });
    await page.keyboard.press("Control+k");
    const input = page.locator("dialog[open] .cmdk-input");
    await input.fill("AI Vault");
    await input.dispatchEvent("keydown", {
      key: "Enter",
      isComposing: true,
      bubbles: true,
    });
    await expect(input).toBeVisible();
    await input.fill("NebulaChecklist");
    await input.press("Enter");
    const dialog = page.locator("dialog[open]");
    const box = dialog.getByPlaceholder(/Search threads, memories/);
    await expect(box).toHaveValue("NebulaChecklist");
    await expect(dialog).toContainText("Weekly release");
    await box.press("ArrowDown");
    await expect(
      dialog.getByRole("button").filter({ hasText: "Weekly release" }),
    ).toBeFocused();
    if (process.env.PRISM_EVIDENCE)
      await dialog.screenshot({
        path: process.env.PRISM_EVIDENCE + "/history-search.png",
      });
    await page.setViewportSize({ width: 360, height: 680 });
    await expect
      .poll(() =>
        dialog.evaluate(
          (el) =>
            el.scrollWidth <= el.clientWidth &&
            el.getBoundingClientRect().right <= innerWidth,
        ),
      )
      .toBe(true);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  });
});
