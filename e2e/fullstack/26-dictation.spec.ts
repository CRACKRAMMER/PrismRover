import { test, expect } from "@playwright/test";
import { createServer } from "node:http";
import { withChat } from "../fixtures/chat";
import { pairDevice } from "../fixtures/proverd";

test("26 · mobile speech is editable, cumulative segments appear once, leaving cancels delayed results", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const state = window as unknown as {
      SpeechRecognition: unknown;
      capture?: TestRecognition;
      cancelled?: boolean;
    };
    class TestRecognition {
      onresult?: (v: unknown) => void;
      onend?: () => void;
      start() {
        state.capture = this;
      }
      stop() {
        this.onend?.();
      }
      abort() {
        state.cancelled = true;
      }
    }
    state.SpeechRecognition = TestRecognition;
  });
  await withChat(page, async ({ api, create }) => {
    await create("Private thread");
    const button = page.getByRole("button", { name: "Voice dictation" });
    const input = page.locator(".prompt-box [role=textbox]").first();
    await page.setViewportSize({ width: 390, height: 750 });
    await expect(
      page.getByRole("navigation", { name: "Mobile workspace tabs" }),
    ).toBeVisible();
    await input.fill("Keep");
    await button.click();
    await page.waitForFunction(() => !!(window as any).capture);
    await page.evaluate(() => {
      const { capture } = window as any;
      const first = { isFinal: true, 0: { transcript: "verify" } };
      capture.onresult({ results: [first] });
      capture.onresult({
        results: [first, { isFinal: true, 0: { transcript: "now" } }],
      });
      capture.onend();
    });
    await expect(input).toHaveText("Keep verify now");
    await expect(
      page.getByRole("button", { name: "Send", exact: true }),
    ).toBeEnabled();
    expect(api.requests).toHaveLength(0);
    await page.setViewportSize({ width: 1210, height: 840 });
    const other = page
      .locator(".session-row")
      .getByText("Private thread", { exact: true });
    await expect(other).toBeVisible();
    await page.evaluate(() => {
      delete (window as any).capture;
    });
    await button.click();
    await page.waitForFunction(() => !!(window as any).capture);
    await page.evaluate(() => {
      const { onresult, onend } = (window as any).capture;
      (window as any).late = () => {
        onresult({ results: [{ isFinal: true, 0: { transcript: "late" } }] });
        onend();
      };
    });
    await other.click();
    await expect(input).toBeEmpty();
    expect(
      await page.evaluate(() => {
        const w = window as any;
        w.late();
        return w.cancelled;
      }),
    ).toBe(true);
    await expect(input).toBeEmpty();
    await page
      .locator(".session-row")
      .getByText("Interaction tests", { exact: true })
      .click();
    await expect(input).toHaveText("Keep verify now");
    expect(api.requests).toHaveLength(0);
  });
});

test("26 · transcription uses a frozen destination, rejects role/profile changes, redacts failures and refuses redirects", async ({
  page,
}) => {
  const paths: string[] = [];
  const server = createServer(async (req, res) => {
    paths.push(req.url ?? "");
    for await (const _ of req) {
      /* consume fixture bytes without saving */
    }
    if (req.url?.startsWith("/moved/")) {
      res.writeHead(307, { Location: "/other" });
      res.end();
      return;
    }
    if (req.url?.startsWith("/error/")) {
      res.writeHead(400);
      res.end("private-echo");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ text: "um test transcription" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("no port");
  const { port } = addr;
  try {
    await withChat(page, async ({ host, profileId }) => {
      async function profile(path: string) {
        const { profile } = await host.rpcCall<{ profile: { id: string } }>(
          "provider.upsertProfile",
          {
            name: path,
            protocol: "openai_compat",
            model: "test",
            apiKey: "dummy",
            baseUrl: "http://127.0.0.1:" + port + "/" + path,
          },
        );
        await host.rpcCall("speech.setConfig", {
          mode: "whisper_api",
          whisperProfileId: profile.id,
          customWords: { foo: "private" },
        });
        return (
          await host.rpcCall<{ destinationRevision: string }>(
            "speech.getConfig",
          )
        ).destinationRevision;
      }
      const t = await pairDevice(host, "Tablet");
      const v = await pairDevice(host, "View only", "view");
      const cfg = {
        audioBase64: "YXVkaW8=",
        mimeType: "audio/webm",
        destinationRevision: await profile("ok"),
      };
      const remote = await t.call("speech.getConfig");
      expect(remote).toMatchObject({
        whisperProfileId: "",
        customWords: {},
        destinationRevision: cfg.destinationRevision,
      });
      await expect(
        t.call("speech.transcribe", { ...cfg, profileId }),
      ).rejects.toThrow();
      await expect(v.call("speech.transcribe", cfg)).rejects.toThrow();
      expect(await t.call("speech.transcribe", cfg)).toMatchObject({
        cleanedText: "test transcription",
      });
      const moved = await profile("moved");
      await expect(t.call("speech.transcribe", cfg)).rejects.toThrow(
        /settings changed/,
      );
      await expect(
        t.call("speech.transcribe", { ...cfg, destinationRevision: moved }),
      ).rejects.toThrow(/HTTP 307/);
      const error = await profile("error");
      await expect(
        t.call("speech.transcribe", { ...cfg, destinationRevision: error }),
      ).rejects.toThrow(/HTTP 400$/);
      expect(paths).toEqual([
        "/ok/audio/transcriptions",
        "/moved/audio/transcriptions",
        "/error/audio/transcriptions",
      ]);
    });
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
