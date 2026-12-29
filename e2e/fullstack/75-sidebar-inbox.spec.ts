import { openUsage, backFromSettings } from "../fixtures/navigation";
import { test, expect } from "@playwright/test";
import { withChat } from "../fixtures/chat";

test("75 · sidebar opens the exact pending question, preserves the first reply and reaches the end of a long queue", async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem("prismrover.system-notices", "off"),
  );
  await withChat(page, async ({ host, threadId, api }) => {
    const inbox = page.locator(".rover-side");
    const dock = page.locator(".decision-card");
    const ask = (i: number) =>
      host
        .rpcCall("question.ask", {
          threadId,
          title: "Scope " + i,
          questions: [
            {
              id: "channel",
              prompt: "Confirm channel " + i + "?",
              allowCustom: true,
              options: [
                { id: "1", label: "Online" },
                { id: "2", label: "Retail" },
              ],
            },
          ],
        })
        .catch(() => null);
    const first = ask(1);
    await expect(dock).toContainText("Confirm channel 1?");
    const answer = dock.getByRole("textbox");
    await answer.fill("Keep this reply");
    const selection = () =>
      answer.evaluate((field: HTMLInputElement) => [
        field.selectionStart,
        field.selectionEnd,
        field.selectionDirection,
      ]);
    await answer.press("End");
    await answer.press("Shift+ArrowLeft");
    await answer.press("Shift+ArrowLeft");
    expect(await selection()).toEqual([13, 15, "backward"]);
    const second = ask(2);
    await expect(dock).toContainText("1 / 2");
    await inbox.getByText("Confirm channel 2?", { exact: true }).click();
    await expect(dock).toContainText("Confirm channel 2?", { timeout: 3000 });
    await expect(dock.getByRole("textbox")).toHaveValue("");
    const others = Array.from({ length: 6 }, (_, i) => ask(i + 3));
    await expect(dock).toContainText("/ 8");
    await page.setViewportSize({ width: 1150, height: 560 });
    const queue = inbox.getByRole("region", { name: "Needs you" });
    await expect(
      queue.getByRole("button", { name: /Confirm channel/ }),
    ).toHaveCount(8);
    await expect(
      inbox.getByText("Interaction tests", { exact: true }).last(),
    ).toBeInViewport();
    const total = queue.locator(".side-inbox-toggle strong");
    const unread = queue.locator(".side-inbox-unread");
    await expect(total).toHaveText("8");
    await expect(unread).toHaveText("6 unread");
    await queue.getByText("Confirm channel 7?", { exact: true }).click();
    await expect(unread).toHaveText("5 unread");
    await queue.locator(".side-inbox-toggle").click();
    await expect(total).toHaveText("8");
    await queue.locator(".side-inbox-toggle").click();
    await page.setViewportSize({ width: 390, height: 740 });
    await expect(page.getByTestId("mobile-pending")).toHaveText("8");
    await page.setViewportSize({ width: 1150, height: 560 });
    await dock.getByRole("button", { name: "Collapse request" }).click();
    await queue.getByText("Confirm channel 1?", { exact: true }).click();
    await expect(answer).toHaveValue("Keep this reply");
    expect(await selection()).toEqual([13, 15, "backward"]);
    await dock.getByRole("button", { name: "Submit" }).click();
    expect(await first).toEqual({ answers: { channel: ["Keep this reply"] } });
    await expect(total).toHaveText("7");
    await page.getByTestId("nav-automations").click();
    await openUsage(page);
    await backFromSettings(page);
    await expect(page.getByTestId("run-history")).toBeVisible();
    await queue.getByText("Confirm channel 2?", { exact: true }).click();
    await expect(dock).toContainText("Confirm channel 2?");
    await page.locator(".decision-return").click();
    await expect(page.getByTestId("run-history")).toBeVisible();
    await queue.getByText("Confirm channel 2?", { exact: true }).click();
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: process.env.PRISM_EVIDENCE + "/inbox-compact.png",
      });
    for (let i = 2; i <= 8; i++) {
      await queue
        .getByText("Confirm channel " + i + "?", { exact: true })
        .click();
      await expect(dock).toContainText("Confirm channel " + i + "?");
      await dock.getByRole("button", { name: /Online$/ }).click();
      await dock.getByRole("button", { name: "Submit" }).click();
      expect(await (i === 2 ? second : others[i - 3])).toEqual({
        answers: { channel: ["Online"] },
      });
    }
    await expect(queue).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 740 });
    await expect(page.getByTestId("mobile-pending")).toHaveCount(0);
    expect(api.requests).toEqual([]);
  });
});

test("75 · a question compacts an empty composer but preserves the IME, selected attachment and question", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, threadId }) => {
    const composer = page.locator(".compose-wrap .prompt-box").first();
    const editor = composer.getByRole("textbox").first();
    const height = () =>
      composer.evaluate((el) => el.getBoundingClientRect().height);
    const normal = await height();
    await editor.focus();
    await editor.dispatchEvent("compositionstart");
    const answer = host
      .rpcCall("question.ask", {
        threadId,
        title: "Confirm",
        questions: [
          {
            id: "q",
            prompt: "Which day?",
            allowCustom: true,
            options: [{ id: "a", label: "Today" }],
          },
        ],
      })
      .catch((e) => String(e));
    const card = page.locator(".decision-card");
    await expect(card).toContainText("Which day?");
    await expect(editor).toBeFocused();
    expect(await height()).toBeGreaterThanOrEqual(normal - 1);
    await editor.dispatchEvent("compositionend");
    await expect.poll(height).toBeLessThan(normal - 10);
    await editor.fill("A draft in progress");
    await expect.poll(height).toBeGreaterThanOrEqual(normal - 1);
    await expect(card).toContainText("Which day?");
    await editor.fill("");
    await expect.poll(height).toBeLessThan(normal - 10);
    await page.locator(".compose-wrap input[type=file]").setInputFiles({
      name: "totals.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("fixture totals"),
    });
    await expect(editor.locator("[data-rover-ref=external]")).toContainText(
      "totals.txt",
    );
    await expect.poll(height).toBeGreaterThanOrEqual(normal - 1);
    await expect(card).toContainText("Which day?");
    await card.getByRole("button", { name: /Today$/ }).click();
    await card.getByRole("button", { name: "Submit" }).click();
    expect(await answer).toEqual({ answers: { q: ["Today"] } });
    await expect(editor.locator("[data-rover-ref=external]")).toBeVisible();
    expect(api.requests).toHaveLength(0);
  });
});
