import { test, expect } from "@playwright/test";
import { withChat } from "../fixtures/chat";

const presets = ["PrismRover", "Core", "Glass", "Material", "Fluent", "Paper", "Mono"];

test("134 · seven design languages preview independently of color mode, keeping the chat draft", async ({
  page,
}) => {
  await withChat(page, async ({ api }) => {
    const editor = page.locator(".prompt-box [role=textbox]").first();
    await editor.fill("Keep this unsent");
    await page.keyboard.press("Control+,");
    await page.getByTestId("settings-group-appearance").click();

    const root = page.locator(".rover-root");
    const choice = page.getByRole("button", { name: /^Design language/ });
    const bar = page.locator(".appearance-bar");
    const saved = () => page.evaluate(() => localStorage.getItem("prismrover.appearance.v1"));
    const before = await saved();
    await expect(root).toHaveAttribute("data-design", "rover");
    for (const mode of ["dark", "light"]) {
      await page.locator(".settings-looks [data-theme-mode=" + mode + "]").click();
      await expect(root).toHaveAttribute("data-theme-mode", mode);
      for (const preset of presets.slice(1)) {
        await choice.click();
        await expect(page.getByRole("option")).toHaveText(presets);
        await page.getByRole("option", { name: preset, exact: true }).click();
        await expect(root).toHaveAttribute("data-design", preset.toLowerCase());
        await expect(root).toHaveAttribute("data-theme-mode", mode);
        await expect(bar).toBeVisible();
        expect(await saved()).toBe(before);
      }
      await bar.getByRole("button", { name: "Cancel" }).click();
      await expect(root).toHaveAttribute("data-design", "rover");
      await expect(choice).toHaveAccessibleName(/PrismRover/);
      await expect(bar).toHaveCount(0);
    }
    await page.locator(".settings-return").click();
    await expect(editor).toHaveText("Keep this unsent");
    expect(api.requests).toHaveLength(0);
  });
});

test("134 · Workshop import validates the file, previews before saving and restores the previous design", async ({
  page,
}) => {
  await withChat(page, async () => {
    await page.keyboard.press("Control+,");
    await page.getByTestId("settings-group-appearance").click();
    const file = page.locator("#settings-import input[type=file]");
    const root = page.locator(".rover-root");
    const bar = page.locator(".appearance-bar");
    const error = page.locator(".appearance-panel [role=alert]");
    const load = (data: string) =>
      file.setInputFiles({
        name: "prism.json",
        mimeType: "application/json",
        buffer: Buffer.from(data),
      });
    const saved = () => page.evaluate(() => localStorage.getItem("prismrover.appearance.v1"));
    const before = await saved();
    for (const bad of [
      "{",
      JSON.stringify({ version: 1, variables: { radius: "big" } }),
      " ".repeat(192 * 1024 + 1),
    ]) {
      await load(bad);
      await expect(error).toBeVisible();
      await expect(root).toHaveAttribute("data-design", "rover");
      await expect(bar).toHaveCount(0);
      expect(await saved()).toBe(before);
    }
    await load("\uFEFF" + JSON.stringify({ version: 1, variables: { fontSize: 16, radius: 9 } }));
    await expect(error).toHaveCount(0);
    await expect(root).toHaveAttribute("data-design", "custom");
    await expect(root).toHaveAttribute("data-scale", "16");
    expect(await saved()).toBe(before);
    await bar.getByRole("button", { name: "Apply" }).click();
    await expect(bar).toHaveCount(0);
    const applied = await saved();
    expect(JSON.parse(applied!)).toMatchObject({
      shared: { style: "custom", config: { variables: { radius: 9 } } },
    });
    await page.getByTestId("settings-group-sessions").click();
    await page.getByTestId("settings-group-appearance").click();
    await page.locator("#settings-import").getByRole("button", { name: "Previous" }).click();
    await expect(root).toHaveAttribute("data-design", "rover");
    expect(await saved()).toBe(applied);
    await bar.getByRole("button", { name: "Apply" }).click();
    expect(JSON.parse((await saved())!)).toMatchObject({ shared: { style: "rover" } });
  });
});
