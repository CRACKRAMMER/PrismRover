import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { withChat } from "../fixtures/chat";
import { openExtra } from "../fixtures/navigation";

test("123 · search leads to the field, protects typing and keeps the working draft", async ({
  page,
}) => {
  await withChat(page, async () => {
    const box = page.locator(".prompt-box [role=textbox]").first();
    await box.fill("unfinished draft");
    await page.keyboard.press("Control+,");
    const search = page.getByRole("textbox", { name: "Search settings" });
    await search.fill("steer");
    await search.press("Control+u");
    await expect(page.getByTestId("usage-workspace")).toHaveCount(0);
    await search.fill("steer");
    await search.press("Enter");
    await expect(page.locator("#settings-delivery")).toBeVisible();
    await expect(page.locator("#settings-delivery :focus")).toHaveCount(1);
    await search.fill("endpoint");
    await search.press("Enter");
    await expect(page.locator("#settings-api-profiles")).toBeVisible();
    await expect(page.locator("#settings-api-profiles :focus")).toHaveCount(1);
    await search.fill("token");
    await search.press("Enter");
    await expect(page.getByTestId("usage-workspace")).toBeVisible();
    await search.fill("a completely unknown setting");
    await search.press("Escape");
    await expect(search).toHaveValue("");
    await page.keyboard.press("Escape");
    await expect(page.locator(".settings-center")).toHaveCount(0);
    await expect(box).toHaveText("unfinished draft");
  });
});

test("123 · a pairing trust address is validated, saved only after consent, then available on reopening", async ({
  page,
}) => {
  await withChat(page, async () => {
    await page.locator(".side-footer-settings").click();
    const search = page.getByRole("textbox", { name: "Search settings" });
    await search.fill("STUN");
    await search.press("Enter");
    const input = page.getByRole("textbox", { name: "Coordinator URL" });
    await expect(input).toBeVisible();
    const state = () => page.evaluate(() => localStorage.getItem("prismrover.coordUrl"));
    await input.fill("https://user@example.invalid?token=dummy");
    await expect(input).toHaveAttribute("aria-invalid", "true");
    const save = page.getByRole("button", { name: "Save address" });
    await expect(save).toBeDisabled();
    await input.fill("https://coordinator.invalid/");
    await expect(save).toBeDisabled();
    const ack = page.getByRole("checkbox", { name: /Trust this coordinator/ });
    await ack.check();
    await input.fill("https://second.invalid");
    await expect(save).toBeDisabled();
    expect(await state()).toBeNull();
    await ack.check();
    await save.click();
    await expect.poll(state).toBe("https://second.invalid");
    await page.getByTestId("settings-group-general").click();
    await search.fill("Coordinator");
    await search.press("Enter");
    await expect(input).toHaveValue("https://second.invalid");
  });
});

test("123 · exporting diagnostics writes exactly the preview without names, paths, raw logs or endpoints", async ({
  page,
}) => {
  await withChat(page, async ({ host, repoPath, api }) => {
    await page.locator(".side-footer-settings").click();
    await page.getByTestId("settings-group-doctor").click();
    await page.getByRole("button", { name: "Preview report" }).click();
    const text = (await page.getByTestId("diagnostic-preview").textContent())!;
    expect(JSON.parse(text)).toMatchObject({
      schema: 1,
      runtime: { stalls: expect.any(Number) },
      checks: { ok: expect.any(Number) },
    });
    for (const excluded of [
      host.home,
      repoPath,
      api.baseUrl,
      "Interaction tests",
      "Primary",
      "prism-node",
      "login",
      "message",
      "fingerprint",
    ])
      expect(text).not.toContain(excluded);
    const file = page.waitForEvent("download");
    await page.getByRole("button", { name: "Export JSON" }).click();
    const download = await file;
    expect(download.suggestedFilename()).toBe("prismrover-diagnostics.json");
    expect(await readFile(await download.path(), "utf8")).toBe(text);
  });
});

test("123 · Ctrl+U opens files in the message editor and usage outside, preserving the draft", async ({
  page,
}) => {
  await withChat(page, async ({ api }) => {
    const box = page.locator(".prompt-box [role=textbox]").first();
    await box.fill("keep the draft");
    const chooser = page.waitForEvent("filechooser");
    await box.press("Control+u");
    await (await chooser).setFiles([]);
    await expect(page.locator(".settings-center")).toHaveCount(0);
    await page.locator("header.thread-head h2").click();
    await page.keyboard.press("Control+u");
    await expect(page.locator(".settings-center")).toHaveAttribute("data-page", "usage");
    await expect(page.getByTestId("usage-workspace")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(box).toHaveText("keep the draft");
    expect(api.requests).toHaveLength(0);
  });
});

test("123 · usage aliases from a conversation and a new chat never contact the model", async ({
  page,
}) => {
  await withChat(page, async ({ api }) => {
    const editor = page.locator(".prompt-box [role=textbox]").first();
    const usage = page.getByTestId("usage-workspace");
    const back = page.locator(".settings-return");
    await page.keyboard.press("Control+,");
    await page.getByTestId("settings-group-shortcuts").click();
    const shortcuts = page.locator("#settings-shortcuts");
    await shortcuts.getByRole("textbox", { name: "Workbench commands" }).fill("?");
    await shortcuts.getByRole("button", { name: "Save", exact: true }).first().click();
    await back.click();
    for (const command of ["/usage", "?cost", "?usage"]) {
      await editor.fill(command);
      await editor.press("Enter");
      await expect(usage).toBeVisible();
      await expect(page.getByTestId("settings-group-usage")).toHaveAttribute(
        "aria-current",
        "page",
      );
      await back.click();
      await expect(editor).toHaveText("");
    }

    // A local navigation command can never consume a referenced file.
    await editor.fill("/usage");
    await editor.press("End");
    await editor.evaluate((el) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["Local only"], "pending.txt", { type: "text/plain" }));
      el.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: transfer,
          cancelable: true,
          bubbles: true,
        }),
      );
    });
    const file = editor.locator("[data-rover-ref=external]");
    await expect(file).toBeVisible();
    await expect(editor).toContainText("/usage");
    await editor.press("Enter");
    await expect(usage).toBeVisible();
    await back.click();
    await expect(file).toBeVisible();
    await expect(editor).toContainText("/usage");

    await page.getByTestId("nav-new").click();
    const starter = page.locator(".starter [role=textbox]");
    await starter.fill("?usage");
    await starter.press("Enter");
    await expect(usage).toBeVisible();
    await back.click();
    await expect(starter).toHaveText("");
    expect(api.requests).toHaveLength(0);
  });
});

test("123 · clicking a usage completion or sending its alias in Rover leaves no new session", async ({
  page,
}) => {
  await withChat(page, async ({ host, api }) => {
    const threads = async () =>
      (await host.rpcCall<{ threads: { id: string }[] }>("thread.list")).threads
        .map((t) => t.id)
        .sort();
    const before = await threads();
    await openExtra(page, "rover");
    const editor = page.locator(".prompt-box [role=textbox]").first();
    const usage = page.getByTestId("usage-workspace");
    await editor.fill("/us");
    await page.getByRole("option", { name: "/usage", exact: true }).click();
    await expect(usage).toBeVisible();
    await page.locator(".settings-return").click();
    await expect(editor).toHaveText("");
    await editor.fill("!cost");
    await editor.press("Escape");
    await editor.press("Enter");
    await expect(usage).toBeVisible();
    await page.locator(".settings-return").click();
    await expect(editor).toHaveText("");
    await expect(page.getByRole("tablist", { name: "Rover views" })).toBeVisible();
    expect(await threads()).toEqual(before);
    expect(api.requests).toHaveLength(0);
  });
});
