import { test, expect } from "@playwright/test";
import { writeFile, readFile, symlink, link } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { withChat } from "../fixtures/chat";
import { pairDevice } from "../fixtures/proverd";
import type { RpcResult } from "../../packages/protocol/schema";

test("115 · project text search is literal, bounded and confined on a view-only connection", async ({
  page,
}) => {
  await withChat(page, async ({ host, repoPath, api }) => {
    const {
      worktrees: [wt],
    } = await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
    const reader = await pairDevice(host, "Reader", "view");
    const query = "ÉLAN.[盛]";
    const outside = join(host.home, "unrelated.txt");
    await writeFile(outside, query);
    const write = (file: string, text: string) =>
      writeFile(join(repoPath, file), text);
    await Promise.all([
      write(".gitignore", "ignored.txt\n"),
      write("ignored.txt", query),
      write(".env.local", query),
      write("private.pem", query),
      write("binary", query + "\0"),
      write("draft notes.txt", "earlier\nprefix élan.[盛] suffix\néLAN.[盛]\n"),
      write("target.ts", "const scale = 'ÉLAN.[盛]'"),
      write("other.ts", "élanx盛"),
      write("large.txt", query + "x".repeat(2300000)),
      link(outside, join(repoPath, "link.txt")),
      ...(process.platform === "win32"
        ? []
        : [symlink(outside, join(repoPath, "sym.txt"))]),
    ]);
    const search = (overrides: object = {}) =>
      reader.call<RpcResult<"fs.searchText">>("fs.searchText", {
        worktreeId: wt.id,
        query,
        limit: 1,
        ...overrides,
      });
    const page1 = await search();
    expect(page1.matches).toEqual([
      {
        path: "draft notes.txt",
        line: 2,
        before: "prefix ",
        matched: "élan.[盛]",
        after: " suffix",
      },
    ]);
    expect(page1.nextCursor).toBeTruthy();
    const page2 = await search({ cursor: page1.nextCursor, limit: 10 });
    expect(page2.matches.map((m) => [m.path, m.line])).toEqual([
      ["draft notes.txt", 3],
      ["target.ts", 1],
    ]);
    expect(page2.nextCursor).toBeFalsy();
    expect(
      (await search({ caseSensitive: true, limit: 20 })).matches.map(
        (m) => m.path,
      ),
    ).toEqual(["target.ts"]);
    for (const overrides of [
      { query: "" },
      { query: "a".repeat(257) },
      { worktreeId: "missing" },
      { cursor: "../" },
      { cursor: page1.nextCursor, query: "changed" },
      { limit: 99999 },
    ]) {
      await expect(search(overrides)).rejects.toThrow();
    }
    expect(api.requests).toHaveLength(0);
  });
});

test("115 · file and content shortcuts reach the right editor line and preserve the chat draft", async ({
  page,
}) => {
  await withChat(page, async ({ repoPath, api }) => {
    await writeFile(
      join(repoPath, "daily notes.txt"),
      "First line\nRepeated needle\nLast NEEDLE\n",
    );
    const editor = page.locator('[contenteditable="true"]').first();
    await editor.fill("Keep this");
    await editor.blur();
    await page.keyboard.press("Control+p");
    const field = page.getByRole("combobox", { name: "Find file" });
    await field.fill("dailynotes");
    await expect(
      page.getByRole("option", { name: "daily notes.txt" }),
    ).toBeVisible();
    await field.press("Enter");
    await expect(page.getByText("First line", { exact: true })).toBeVisible();
    await page.keyboard.press("Control+Shift+f");
    const content = page.getByRole("combobox", { name: "Search project" });
    await content.fill("First");
    await content.fill("needle");
    const options = page.getByRole("option");
    await expect(options).toHaveCount(2);
    await expect(options.last().locator("mark")).toHaveText("NEEDLE");
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "project-search.png"),
      });
    await content.press("ArrowDown");
    await content.press("Enter");
    await expect(content).toHaveCount(0);
    await expect(
      page
        .locator('[aria-current="location"]')
        .filter({ hasText: "Last NEEDLE" }),
    ).toBeVisible();
    await expect(editor).toHaveText("Keep this");
    expect(api.requests).toHaveLength(0);
  });
});

test("115 · choose an existing workspace or review a branch in the creation form, without starting a session", async ({
  page,
}) => {
  await withChat(page, async ({ host, repoPath, api }) => {
    execFileSync("git", ["branch", "feature/local-report"], {
      cwd: repoPath,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    });
    const list = async () =>
      (await host.rpcCall<RpcResult<"worktree.list">>("worktree.list"))
        .worktrees;
    const pick = async () => {
      await page.keyboard.press("Control+Shift+g");
      const field = page.getByRole("combobox", { name: "Choose branch" });
      await field.fill("report");
      await expect(
        page.getByRole("option", { name: /feature\/local-report/ }),
      ).toBeVisible();
      await field.press("Enter");
      await expect(page.getByLabel("New Branch", { exact: true })).toHaveValue(
        "feature/local-report",
      );
    };
    await pick();
    await page.keyboard.press("Escape");
    await expect(page.getByLabel("New Branch", { exact: true })).toHaveCount(0);
    expect(await list()).toHaveLength(1);
    await pick();
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await expect(page.getByLabel("New Branch", { exact: true })).toHaveCount(0);
    await expect.poll(list).toHaveLength(2);
    await expect(page.locator(".starter [role=textbox]")).toBeVisible();
    await page.keyboard.press("Control+Shift+x");
    await page.getByRole("option", { name: /main/ }).click();
    await expect(
      page.getByRole("combobox", { name: "Choose workspace" }),
    ).toHaveCount(0);
    await page.keyboard.press("Control+Shift+g");
    await expect(
      page
        .getByRole("option", { name: /main/ })
        .getByLabel("Current workspace"),
    ).toBeVisible();
    await page.getByRole("option", { name: /feature\/local-report/ }).click();
    await expect(
      page.getByRole("combobox", { name: "Choose branch" }),
    ).toHaveCount(0);
    await expect(page.getByLabel("New Branch", { exact: true })).toHaveCount(0);
    expect(await list()).toHaveLength(2);
    expect(
      (await host.rpcCall<RpcResult<"thread.list">>("thread.list")).threads,
    ).toHaveLength(1);
    expect(api.requests).toHaveLength(0);
  });
});

test("115 · narrow project search is IME safe and paginates without clipping the result", async ({
  page,
}) => {
  await withChat(page, async ({ repoPath }) => {
    await writeFile(
      join(repoPath, "我的项目.txt"),
      Array.from({ length: 55 }, (_, i) => "预算方案" + String(i + 1)).join(
        "\n",
      ),
    );
    await page.setViewportSize({ width: 360, height: 640 });
    await page.keyboard.press("Control+Shift+f");
    const search = page.getByRole("combobox", { name: "Search project" });
    await search.fill("预算方案");
    await expect(page.getByRole("option")).toHaveCount(50);
    await search.dispatchEvent("keydown", {
      key: "Enter",
      isComposing: true,
      keyCode: 229,
      bubbles: true,
    });
    await expect(search).toBeVisible();
    await page.getByRole("button", { name: "Search more" }).click();
    await expect(page.getByRole("option")).toHaveCount(55);
    const selected = page.getByRole("option", { selected: true });
    await expect(selected).toContainText("预算方案51");
    await expect(selected).toBeInViewport({ ratio: 0.95 });
    await selected.click();
    await expect(
      page
        .locator('[aria-current="location"]')
        .filter({ hasText: "预算方案51" }),
    ).toBeVisible();
  });
});

test("115 · search reveals a Markdown source line and opens the active text editor without writing to disk", async ({
  page,
}) => {
  await withChat(page, async ({ repoPath }) => {
    await writeFile(
      join(repoPath, "daily.md"),
      "# Daily\n\nMarkdown **report needle**\n",
    );
    await writeFile(join(repoPath, "draft.txt"), "Text file to edit\n");
    await page.keyboard.press("Control+Shift+f");
    const search = page.getByRole("combobox", { name: "Search project" });
    await search.fill("report needle");
    await page.getByRole("option", { name: /daily\.md/ }).click();
    await expect(page.locator('[aria-current="location"]')).toContainText(
      "Markdown **report needle**",
    );
    await page.getByRole("button", { name: "Back to document" }).click();
    await page.keyboard.press("Control+p");
    await page.getByRole("combobox", { name: "Find file" }).fill("draft.txt");
    await page.getByRole("option", { name: "draft.txt" }).click();
    await expect(
      page.getByText("Text file to edit", { exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Control+o");
    await expect(
      page.locator(".doc-body .cm-content, .doc-body .doc-edit").first(),
    ).toBeVisible();
    expect(await readFile(join(repoPath, "daily.md"), "utf8")).toBe(
      "# Daily\n\nMarkdown **report needle**\n",
    );
    expect(await readFile(join(repoPath, "draft.txt"), "utf8")).toBe(
      "Text file to edit\n",
    );
  });
});

test("115 · common project queries keep a bounded list, can restart, and discard a stale continuation", async ({
  page,
}) => {
  await withChat(page, async ({ repoPath }) => {
    const path = join(repoPath, "common.txt");
    await writeFile(
      path,
      Array.from({ length: 251 }, (_, i) => "rover-reference-" + (i + 1)).join(
        "\n",
      ),
    );
    await page.keyboard.press("Control+Shift+f");
    const search = page.getByRole("combobox", { name: "Search project" });
    await search.fill("rover-reference-");
    const options = page.getByRole("option");
    const more = page.getByRole("button", { name: "Search more" });
    await expect(options).toHaveCount(50);
    for (let i = 1; i <= 4; i++) {
      await more.click();
      await expect(page.getByRole("option", { selected: true })).toContainText(
        "rover-reference-" + (50 * i + 1),
      );
    }
    await expect(options).toHaveCount(200);
    await expect(options.first()).toContainText("rover-reference-51");
    await page.getByRole("button", { name: "First page" }).click();
    await expect(options).toHaveCount(50);
    await expect(options.first()).toContainText("rover-reference-1");
    await writeFile(path, "rover-reference-changed");
    await more.click();
    await expect(
      page.getByRole("alert").filter({ hasText: "Search interrupted" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(options).toHaveCount(1);
    await expect(options.first()).toContainText("rover-reference-changed");
  });
});
