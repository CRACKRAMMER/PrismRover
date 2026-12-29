import { test, expect } from "@playwright/test";
import { withChat } from "../fixtures/chat";

test("129 · a completed reply leads to one review, then actions and optional metrics", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId, api }) => {
    api.enqueue(
      { kind: "sse_tool_call", id: "read", name: "read_file", args: { path: "README.md" } },
      {
        kind: "sse_tool_call",
        id: "edit",
        name: "edit_file",
        args: { path: "README.md", content: "Updated.\n" },
      },
      {
        kind: "sse_text",
        chunks: ["Changed **the guide**."],
        promptTokens: 47,
        completionTokens: 8,
      },
    );
    await host.rpcCall("thread.prompt", { threadId, text: "Update the guide" });
    const events = page.locator(".thread-events");
    const review = events.locator(".turn-review");
    const reply = events.locator(".reply-message");
    await expect(reply.locator("strong")).toHaveText("the guide");
    await expect(review).toHaveCount(1);
    await expect(reply.locator(".turn-review")).toBeVisible();
    await expect(events.locator(".process-summary")).toContainText("1 read, 1 edit");
    await expect(events.locator(".process-summary")).not.toContainText("file changed");
    const details = reply.locator(".reply-info");
    await expect(details.locator("div")).not.toBeVisible();
    await expect(reply.locator(".reply-footer")).toBeVisible();
    const sequence = await reply
      .locator("strong,.turn-summary,.reply-footer")
      .evaluateAll((items) => items.map((it) => it.getBoundingClientRect().top));
    expect(sequence).toHaveLength(3);
    expect(sequence[0]).toBeLessThan(sequence[1]);
    expect(sequence[1]).toBeLessThan(sequence[2]);
    await details.locator("summary").click();
    await expect(details.locator("div")).toBeVisible();
    await expect(details.locator("div")).toContainText(/fixture.*In \d+.*Out \d+/);
    await review.getByRole("button", { name: /1 file changed/ }).click();
    await expect(review.locator(".turn-file")).toContainText("README.md");
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(reply.getByRole("button", { name: "Branch into new chat" })).toBeVisible();
      await expect
        .poll(() => reply.evaluate((e) => e.scrollWidth - e.clientWidth))
        .toBeLessThanOrEqual(1);
    }
    expect(api.requests).toHaveLength(3);
  });
});

test("129 · a sent prompt never replaces an existing edit or submits the restored draft", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId, api }) => {
    api.enqueue({ kind: "sse_text", chunks: ["Edit the first response."] });
    await host.rpcCall("thread.prompt", { threadId, text: "My original prompt" });
    await expect(page.locator(".thread-events")).toContainText("Edit the first response.");
    const box = page.locator(".compose-wrap [contenteditable=true]").first();
    const edit = page.locator(".sent-prompt").getByLabel("Edit prompt");
    await box.fill("Keep this thought");
    await edit.click();
    const choice = page.locator(".prompt-edit-choice");
    await expect(choice).toBeVisible();
    await choice.getByText("Append to draft").click();
    await expect(box).toContainText("Keep this thought");
    await expect(box).toContainText("My original prompt");
    await box.fill("Updated edit");
    await edit.click();
    await expect(box).toHaveText("Updated edit");
    await expect(choice).not.toBeVisible();
    await page.getByRole("button", { name: "Cancel edit" }).click();
    await expect(box).toHaveText("Keep this thought");
    expect(api.requests).toHaveLength(1);
  });
});
