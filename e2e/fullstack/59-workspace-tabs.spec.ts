import { test, expect } from "@playwright/test";
import { createTempGitRepo } from "../fixtures/gitRepo";
import { withChat } from "../fixtures/chat";

test("59 · reorder, navigate, close and reopen mixed documents and workspace tools", async ({
  page,
}) => {
  await withChat(page, async ({ api }) => {
    const rail = page.getByRole("group", { name: "Workspace tabs" });
    const tab = (name: string) =>
      rail.getByRole("button", { name, exact: true });
    const order = rail.locator(":scope > div > button:first-child");
    await page
      .getByRole("button", { name: "Workspace overview", exact: true })
      .click();
    await page
      .getByRole("menu", { name: "Workspace overview" })
      .getByRole("menuitem", { name: "Files", exact: true })
      .click();
    await expect(tab("Files").locator("svg")).toBeVisible();
    api.enqueue({
      kind: "sse_text",
      chunks: ["Read [README.md](./README.md) and [app.ts](./src/app.ts:2)"],
    });
    const box = page.locator(".prompt-box [contenteditable=true]");
    await box.fill("Where do I start?");
    await box.press("Enter");
    for (const name of ["README.md", "app.ts"]) {
      await page.locator(".chat-reply").getByRole("button", { name }).click();
      await expect(tab(name)).toHaveAttribute("aria-pressed", "true");
    }
    await expect(order).toHaveText(["Files", "README.md", "app.ts"]);
    await tab("README.md").press("Alt+Shift+ArrowLeft");
    await expect(order).toHaveText(["README.md", "Files", "app.ts"]);
    await expect(tab("README.md")).toBeFocused();
    await tab("Files").dragTo(tab("app.ts"));
    await expect(order).toHaveText(["README.md", "app.ts", "Files"]);
    await tab("Files").press("Home");
    await expect(tab("README.md")).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("ArrowRight");
    await expect(tab("app.ts")).toHaveAttribute("aria-pressed", "true");
    await tab("app.ts").click({ button: "middle" });
    await expect(tab("Files")).toHaveAttribute("aria-pressed", "true");
    await expect(order).toHaveText(["README.md", "Files"]);
    await page.keyboard.press("Control+Shift+T");
    await expect(order).toHaveText(["README.md", "Files", "app.ts"]);
    await expect(tab("app.ts")).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "Open tabs", exact: true }).click();
    const picker = page.getByRole("dialog", { name: /Open tabs/ });
    await picker.getByRole("button", { name: "Move up Files" }).click();
    await expect(order).toHaveText(["Files", "README.md", "app.ts"]);
    await picker.getByRole("button", { name: /^README.md$/ }).click();
    await expect(picker).toBeHidden();
    await expect(tab("README.md")).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".doc-body")).toContainText(
      "PrismRover E2E Demo",
    );
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: process.env.PRISM_EVIDENCE + "/reordered-tabs.png",
      });
    await page.setViewportSize({ width: 390, height: 820 });
    const compact = page.getByRole("button", {
      name: "Open tabs",
      exact: true,
    });
    await expect(compact).toBeVisible();
    await compact.click();
    await expect(
      picker.getByRole("button", { name: "Move down README.md" }),
    ).toBeEnabled();
    await picker.getByRole("button", { name: "Move down README.md" }).click();
    await expect(
      picker.locator(".tab-picker > div > button:first-child"),
    ).toHaveText(["src/app.ts", "README.md"]);
    await picker
      .getByRole("button", { name: "README.md", exact: true })
      .click();
    await page.setViewportSize({ width: 1366, height: 860 });
    await expect(order).toHaveText(["Files", "README.md", "app.ts"]);
    await tab("README.md").press("Delete");
    await expect(tab("app.ts")).toBeFocused();
    await expect(tab("app.ts")).toHaveAttribute("aria-pressed", "true");
  });
});

test("59 · same path on two worktrees restores only its own editor and workspace tools", async ({
  page,
}) => {
  await withChat(page, async ({ api, host, create }) => {
    const second = await createTempGitRepo(host.home, "another-checkout", {
      "README.md": "# Independent file on checkout B\n",
    });
    await host.rpcCall("repo.add", { path: second.path });
    const { worktrees } = await host.rpcCall<{
      worktrees: { id: string; path: string }[];
    }>("worktree.list");
    const worktreeId = worktrees.find((t) => t.path === second.path)?.id;
    expect(worktreeId).toBeTruthy();
    await create("Second checkout", { worktreeId });
    await page.reload();
    const navigate = (name: string) =>
      page.locator(".session-row").getByText(name, { exact: true }).click();
    const open = async () => {
      api.enqueue({ kind: "sse_text", chunks: ["[README.md](./README.md)"] });
      const input = page.locator(".prompt-box [contenteditable=true]");
      await input.fill("Describe this checkout");
      await input.press("Enter");
      await page
        .locator(".chat-reply")
        .getByRole("button", { name: "README.md" })
        .click();
    };
    const body = page.locator(".doc-body");
    const order = page.locator(".document-tabs > div > button:first-child");
    await navigate("Interaction tests");
    await page
      .getByRole("button", { name: "Workspace overview", exact: true })
      .click();
    await page
      .getByRole("menu", { name: "Workspace overview" })
      .getByRole("menuitem", { name: "Files", exact: true })
      .click();
    await open();
    await expect(body).toContainText("PrismRover E2E Demo");
    await expect(order).toHaveText(["Files", "README.md"]);
    await navigate("Second checkout");
    await expect(order).toHaveCount(0);
    await open();
    await expect(body).toContainText("Independent file on checkout B");
    await expect(order).toHaveText(["README.md"]);
    await order.first().press("Escape");
    await expect(page.locator(".document-stage")).toBeHidden({ timeout: 2000 });
    await page.keyboard.press("Control+Alt+b");
    await expect(body).toContainText("Independent file on checkout B");
    await navigate("Interaction tests");
    await expect(body).toContainText("PrismRover E2E Demo");
    await expect(order).toHaveText(["Files", "README.md"]);
    await navigate("Second checkout");
    await expect(body).toContainText("Independent file on checkout B");
    await expect(order).toHaveText(["README.md"]);
  });
});
