import { test, expect } from "@playwright/test";
import { join } from "node:path";
import { withChat } from "../fixtures/chat";

test("71 · narrow drawer has one brand, no overlapping actions and returns from Tools to the selected conversation", async ({
  page,
}) => {
  await withChat(page, async () => {
    await page.setViewportSize({ width: 390, height: 760 });
    const nav = page.getByRole("navigation", { name: "Mobile workspace tabs" });
    await nav.getByText("Tools").click();
    await page
      .getByRole("button", { name: "Open nodes and worktrees drawer" })
      .click();
    const drawer = page.locator(".rover-drawer");
    const row = drawer
      .locator(".session-row")
      .filter({ hasText: "Interaction tests" });
    await expect(row).toBeVisible();
    await expect(drawer.getByText("PrismRover", { exact: true })).toHaveCount(
      1,
    );
    for (const width of [320, 390, 570]) {
      await page.setViewportSize({ width, height: 760 });
      const rowGeometry = () =>
        row.evaluate((el) => {
          const rect = (selector: string) =>
            el.querySelector(selector)!.getBoundingClientRect();
          const button = rect(".side-thread"),
            pin = rect(".side-pin-btn"),
            more = rect(".session-more");
          return (
            button.right <= pin.left + 1 &&
            pin.right <= more.left + 1 &&
            more.width >= 36 &&
            pin.width >= 36 &&
            button.height >= 40 &&
            el.scrollWidth <= el.clientWidth + 1
          );
        });
      await expect.poll(rowGeometry).toBe(true);
      if (width === 390 && process.env.PRISM_EVIDENCE)
        await page.screenshot({
          path: join(process.env.PRISM_EVIDENCE, "phone-drawer.png"),
        });
    }
    await row.locator(".side-thread").click();
    await expect(drawer).toHaveCount(0);
    await expect(nav.getByRole("button", { name: /Chat/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(
      page.locator(".prompt-box [role=textbox]").first(),
    ).toBeVisible();
    const heading = page.locator(".mobile-header");
    await expect(heading).toContainText("Interaction tests");
    await expect(heading).toContainText("sessions-sandbox");
    await expect(
      page.getByText("Interaction tests", { exact: true }),
    ).toHaveCount(1, { timeout: 1500 });
    for (const width of [320, 390, 570, 740]) {
      await page.setViewportSize({ width, height: 760 });
      await expect(
        heading.getByTestId("more-inspector-tools-btn"),
      ).toBeInViewport({ ratio: 1 });
      await expect(
        heading.getByRole("button", { name: "Settings" }),
      ).toBeInViewport({ ratio: 1 });
      expect(
        await heading.evaluate((el) => el.scrollWidth - el.clientWidth),
      ).toBeLessThanOrEqual(1);
    }
    await page.setViewportSize({ width: 390, height: 760 });
    await heading.getByTestId("more-inspector-tools-btn").click();
    await page.getByRole("menuitem", { name: "Find in thread" }).click();
    const search = page.getByRole("searchbox", { name: "Find in thread" });
    await expect(search).toBeVisible({ timeout: 1800 });
    await search.fill("Nothing in a new thread");
    await expect(page.locator(".thread-find")).toContainText("0 / 0");
    await expect(page.locator(".thread-find")).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    const input = page.locator(".prompt-box [role=textbox]").first();
    await input.fill("Keep typing after rotation");
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "phone-header.png"),
      });
    await page.setViewportSize({ width: 1098, height: 760 });
    await expect(page.locator(".mobile-header")).toHaveCount(0);
    await expect(page.locator(".thread-head h2")).toHaveText(
      "Interaction tests",
    );
    await expect(input).toHaveText("Keep typing after rotation");
  });
});

test("71 · a phone can reach every new turn from the conversation history after reflows", async ({
  page,
}) => {
  await withChat(page, async ({ api }) => {
    await page.setViewportSize({ width: 410, height: 810 });
    const box = page.locator(".prompt-box [contenteditable=true]");
    for (let i = 1; i <= 6; i++) {
      api.enqueue({ kind: "sse_text", chunks: ["Result ", String(i)] });
      await box.fill("Follow up " + i);
      await box.press("Enter");
      await expect(
        page.locator(".chat-reply").getByText("Result " + i, { exact: true }),
      ).toBeVisible();
      await page.setViewportSize({ width: 410, height: i % 2 ? 595 : 810 });
      await expect(
        page.getByRole("region", {
          name: "Conversation history, turn " + i,
          exact: true,
        }),
      ).toBeVisible();
    }
    const history = page.getByRole("region", { name: "Conversation history" });
    const latest = history.getByRole("article", {
      name: "Turn 6",
      exact: true,
    });
    await expect(latest).toBeInViewport({ timeout: 1600 });
    await expect(latest).toMatchAriaSnapshot(
      '- article "Turn 6":\n  - text: Follow up 6\n  - paragraph: Result 6',
    );
    await expect(history.getByRole("article", { name: /^Turn / })).toHaveCount(
      6,
    );
    expect(api.requests).toHaveLength(6);
  });
});

test("71 · the approval banner leaves the new chat tools and a focused draft visible above a phone keyboard", async ({
  page,
}) => {
  await withChat(page, async ({ host, create }) => {
    await page.setViewportSize({ width: 412, height: 848 });
    const peer = await create("Approval in another conversation");
    const input = page.locator(".prompt-box [role=textbox]").first();
    await input.fill("BeforeJump");
    await page.setViewportSize({ width: 412, height: 535 });
    const answer = host.rpcCall(
      "permission.request",
      {
        threadId: peer,
        toolName: "approval",
        input: { command: "echo PendingMobileDecision" },
      },
      60000,
    );
    try {
      const banner = page.getByRole("button", {
        name: /PendingMobileDecision/,
      });
      await expect(banner).toBeInViewport({ ratio: 1 });
      for (const [width, height] of [
        [412, 535],
        [390, 555],
        [320, 501],
      ]) {
        await page.setViewportSize({ width, height });
        await expect(input).toBeFocused();
        await expect(input).toHaveText("BeforeJump");
        await expect(input).toBeInViewport({ ratio: 1 });
        const links = page.locator(".empty-chat .tool-links button");
        await expect(links).toHaveCount(4);
        const geometry = () =>
          links.evaluateAll((items) => {
            const container = items[0]?.closest(".wb-scroll");
            if (
              !container ||
              container.scrollHeight > container.clientHeight + 1
            )
              return false;
            return items.every((el) => {
              const box = el.getBoundingClientRect();
              return (
                box.height >= 38 &&
                [box.top + 1, box.bottom - 1].every((y) =>
                  el.contains(
                    document.elementFromPoint(box.x + box.width / 2, y),
                  ),
                )
              );
            });
          });
        await expect.poll(geometry, { timeout: 2500 }).toBe(true);
      }
    } finally {
      const { permissions } = await host.rpcCall<{
        permissions: { id: string; threadId: string }[];
      }>("permission.list", { status: "pending" });
      for (const p of permissions.filter((item) => item.threadId === peer))
        await host.rpcCall("permission.resolve", {
          permissionId: p.id,
          decision: "deny",
        });
      await answer;
    }
    await expect(page.getByText("echo PendingMobileDecision")).toHaveCount(0);
    await expect(input).toHaveText("BeforeJump");
  });
});
