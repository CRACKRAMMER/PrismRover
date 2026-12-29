import { test, expect } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import type { SpeechDictationConfig } from "../../packages/protocol/schema";

test("126 · consent precedes a transcription change, stale writes preserve input, glossary edits stay local until save", async ({
  page,
}) => {
  await withChat(page, async ({ host, profileId }) => {
    const read = () => host.rpcCall<SpeechDictationConfig>("speech.getConfig");
    const before = await read();
    await page.keyboard.press("Control+,");
    await page.getByTestId("settings-group-sessions").click();
    const card = page.locator("#settings-speech");
    await card.locator(".rover-choice").nth(1).click();
    await page.getByText("Primary", { exact: true }).last().click();
    const consent = card.getByRole("checkbox", { name: /Allow this service/ });
    const save = card.getByRole("button", { name: "Save dictation" });
    await expect(save).toBeDisabled();
    await consent.check();
    await card.locator("summary").click();
    const model = card.getByRole("textbox", { name: "Transcription model" });
    await model.fill("speech-demo");
    await model.blur();
    await expect(consent).not.toBeChecked();
    expect(await read()).toEqual(before);
    await consent.check();
    await save.click();
    await expect(save).toHaveCount(0);
    const saved = await read();
    expect(saved).toMatchObject({ whisperProfileId: profileId, whisperModel: "speech-demo" });
    const language = card.getByRole("textbox", { name: "Language code" });
    await language.fill("zh");
    await card.getByRole("button", { name: "Add term" }).click();
    const line = card.locator(".speech-term").last();
    await line.getByRole("textbox").first().fill(" hello there ");
    await expect(save).toBeDisabled();
    await line.getByRole("textbox").last().fill("Hello");
    await host.rpcCall("speech.setConfig", { ...saved, language: "en" });
    await save.click();
    await expect(card.getByRole("alert")).toContainText("Host settings changed");
    await expect(language).toHaveValue("zh");
    expect(await read()).toMatchObject({ language: "en", customWords: saved.customWords });
    await card.getByRole("button", { name: "Cancel" }).click();
    await expect(language).toHaveValue("en");
    await expect(card.locator(".speech-term")).toHaveCount(Object.keys(saved.customWords).length);
  });
});

test("126 · opening continuity from settings consults the draft guard and does not publish or change the chat", async ({
  page,
}) => {
  const sent: string[] = [];
  page.on("websocket", (ws) =>
    ws.on("framesent", ({ payload }) => sent.push(JSON.parse(payload.toString()).method)),
  );
  await withChat(page, async () => {
    const box = page.locator(".prompt-box [role=textbox]").first();
    await box.fill("untouched local draft");
    await page.keyboard.press("Control+,");
    await page.getByTestId("settings-group-sessions").click();
    await page.getByRole("switch", { name: "Remove filler words" }).click();
    const manage = page.getByRole("button", { name: "Manage this chat" });
    await manage.click();
    await page.getByRole("button", { name: "Keep editing" }).click();
    await expect(page.getByRole("button", { name: "Save dictation" })).toBeEnabled();
    await manage.click();
    await page.getByRole("button", { name: "Discard changes", exact: true }).click();
    await expect(page.getByRole("region", { name: "Device continuity" })).toBeVisible();
    await expect(box).toHaveText("untouched local draft");
    expect(sent).not.toContain("continuity.publish");
    expect(sent).not.toContain("speech.setConfig");
  });
});

test("126 · the hidden engine section does not poll until opened", async ({ page }) => {
  let status = 0;
  page.on("websocket", (ws) =>
    ws.on("framesent", ({ payload }) => {
      if (JSON.parse(payload.toString()).method === "engine.status") status++;
    }),
  );
  await withChat(page, async () => {
    await page.keyboard.press("Control+,");
    const baseline = status;
    await page.getByTestId("settings-group-host").click();
    const panel = page.getByText("Background service and updates", { exact: true });
    await expect(panel).toBeVisible();
    await expect(page.locator(".engine-card")).toHaveCount(0);
    expect(status).toBe(baseline);
    await panel.click();
    await expect.poll(() => status).toBeGreaterThan(baseline);
    await panel.click();
    await expect(page.locator(".engine-card")).toHaveCount(0);
  });
});
