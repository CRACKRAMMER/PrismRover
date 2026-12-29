import { test, expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { withChat } from "../fixtures/chat";
import {
  seedLiveConnection,
  attachBrowserErrorCollector,
} from "../fixtures/webServer";

async function open(page: Page) {
  if (!(await page.locator(".file-list").isVisible()))
    await page
      .locator(".tool-links button")
      .filter({ hasText: /^Files$/ })
      .first()
      .click();
  await page
    .locator(".file-list")
    .getByText("README.md", { exact: true })
    .click();
  const doc = page.getByLabel("Markdown 源码");
  await expect(doc).toBeVisible();
  return doc;
}

test("74 · discard or save in one window never erases, rebases or applies another window's file draft", async ({
  page,
}) => {
  await withChat(page, async ({ host, repoPath }) => {
    const original = await open(page);
    const other = await page.context().newPage();
    const errors = attachBrowserErrorCollector(other);
    try {
      await seedLiveConnection(other, {
        localHttpUrl: host.runtime.localHttpUrl,
        authToken: host.token,
        locale: "en",
      });
      const reopen = async () => {
        await other.goto(page.url());
        await other
          .locator(".session-row")
          .getByText("Interaction tests", { exact: true })
          .click();
        return open(other);
      };
      const second = await reopen();
      await original.fill("# Draft A");
      await second.fill("# Draft B");
      await page
        .getByRole("button", { name: "Close README.md", exact: true })
        .click();
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "Discard", exact: true })
        .click();
      await expect(original).toHaveCount(0);
      await other.goto("about:blank");
      await expect(await reopen()).toHaveValue("# Draft B");
      await expect(await open(page)).not.toHaveValue("# Draft B");
      await original.fill("# Only A");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect
        .poll(() => readFile(join(repoPath, "README.md"), "utf8"))
        .toContain("# Only A");
      await other.goto("about:blank");
      await expect(await reopen()).toHaveValue("# Draft B");
      await expect(
        other.getByRole("button", { name: "Compare", exact: true }),
      ).toBeVisible();
      await expect(
        other.getByRole("button", { name: "Save", exact: true }),
      ).toBeDisabled();
      expect(await readFile(join(repoPath, "README.md"), "utf8")).not.toContain(
        "Draft B",
      );
      errors.assertClean();
    } finally {
      await other.close();
    }
  });
});

test("74 · two windows writing to the same chat retain both drafts across a reload and a handover", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, create }) => {
    const editor = (tab: Page) =>
      tab.locator(".prompt-box [contenteditable=true]");
    const choose = (tab: Page, name = "Interaction tests") =>
      tab.locator(".session-row").getByText(name, { exact: true }).click();
    const second = await page.context().newPage();
    const errors = attachBrowserErrorCollector(second);
    try {
      await seedLiveConnection(second, {
        localHttpUrl: host.runtime.localHttpUrl,
        authToken: host.token,
        locale: "en",
      });
      await second.goto(page.url());
      await choose(second);
      await expect(editor(second)).toBeVisible();
      await editor(page).fill("First draft for A");
      await editor(second).fill("Keep this in B");
      await page.reload();
      await choose(page);
      await expect(editor(page)).toHaveText("First draft for A", {
        timeout: 1800,
      });
      await second.reload();
      await choose(second);
      await expect(editor(second)).toHaveText("Keep this in B");
      await create("Private sibling");
      await choose(page, "Private sibling");
      await expect(editor(page)).toHaveText("");
      await expect(
        page.getByRole("button", { name: "Open prompt stash" }),
      ).toHaveCount(0);
      await choose(page);
      await expect(editor(page)).toHaveText("First draft for A");
      await page.getByRole("button", { name: "Open prompt stash" }).click();
      const other = page.getByRole("button", {
        name: /Open draft.*Keep this in B/,
      });
      await other.click();
      await expect(
        page.getByText(/draft is still in use in another window/i),
      ).toBeVisible();
      await expect(editor(page)).toHaveText("First draft for A");
      errors.assertClean();
      await second.close();
      await other.click();
      await expect(editor(page)).toHaveText("Keep this in B");
      await page.getByRole("button", { name: "Open prompt stash" }).click();
      await page
        .getByRole("button", { name: /Open draft.*First draft for A/ })
        .click();
      await expect(editor(page)).toHaveText("First draft for A");
      expect(api.requests).toHaveLength(0);
    } finally {
      if (!second.isClosed()) await second.close();
    }
  });
});
