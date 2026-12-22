import { createServer } from "node:http";
import { once } from "node:events";
import { expect, test } from "@playwright/test";
import { startFakeLlmServer } from "../fixtures/fakeLlmServer";
import { createTempGitRepo } from "../fixtures/gitRepo";
import { startIsolatedProverd } from "../fixtures/proverd";
import {
  attachBrowserErrorCollector,
  seedLiveConnection,
  startWebPreview,
  type WebPreviewHandle,
} from "../fixtures/webServer";

test.describe("06 · Rich Composer, Browser/Computer Use v2 Dock & Responsive Workbench", () => {
  let web: WebPreviewHandle;

  test.beforeAll(async () => {
    web = await startWebPreview();
  });

  test.afterAll(async () => {
    await web.close();
  });

  test("verifies formatting toolbar security, inline @file and slash commands, Browser/Computer Use v2 dock, port preview, and mobile viewport fit", async ({
    page,
  }, testInfo) => {
    const daemon = await startIsolatedProverd();
    const fakeLlm = await startFakeLlmServer();
    const errors = attachBrowserErrorCollector(page);

    const devServer = createServer((_req, res) => {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end('<h1>Forwarded Dev App</h1><input aria-label="State Probe" />');
    });
    devServer.listen(0, "127.0.0.1");
    await once(devServer, "listening");
    const devPort = (devServer.address() as { port: number }).port;

    try {
      const repo = await createTempGitRepo(daemon.home, "workbench-journey-repo");
      await daemon.rpcCall("repo.add", { path: repo.path });
      const { worktrees } = await daemon.rpcCall<{
        worktrees: Array<{ id: string }>;
      }>("worktree.list");
      const mainWt = worktrees[0];

      const { profile } = await daemon.rpcCall<{ profile: { id: string } }>(
        "provider.upsertProfile",
        {
          name: "Workbench Fake LLM",
          protocol: "openai_compat",
          baseUrl: fakeLlm.baseUrl,
          apiKey: "fake-wb-key",
          model: "fake-e2e-model",
        },
      );

      await daemon.rpcCall("thread.create", {
        worktreeId: mainWt.id,
        provider: "api",
        profileId: profile.id,
        model: "fake-e2e-model",
        title: "Workbench Session",
        policy: "auto",
      });

      await seedLiveConnection(page, {
        localHttpUrl: daemon.runtime.localHttpUrl,
        authToken: daemon.token,
        locale: "en",
      });
      await page.goto(`${web.url}/?token=${encodeURIComponent(daemon.token)}`);
      await page.getByText("Workbench Session", { exact: true }).first().click();

      const box = page.locator(".prompt-box [role=textbox]");
      await expect(box).toBeVisible();

      // 1. Markdown list shortcut & clean Backspace undo
      await box.click();
      await box.pressSequentially("+ ");
      await expect(box.locator("li")).toHaveCount(1);
      await box.press("Backspace");
      await expect(box.locator("li")).toHaveCount(0);

      // 2. Formatting toolbar: Bold + Italic + javascript: URL rejection + valid HTTPS link + edit prompt round-trip
      fakeLlm.enqueue({
        kind: "sse_text",
        chunks: ["FORMATTED_PROMPT_ACK"],
      });

      await box.fill("Formatted Title");
      await box.press("Control+a");
      const toolbar = page.getByRole("toolbar", { name: "Formatting" });
      await expect(toolbar).toBeVisible();
      await toolbar.getByLabel("Bold").click();
      await toolbar.getByLabel("Italic").click();
      await expect(box.locator("strong em, em strong")).toBeVisible();

      await toolbar.getByLabel("Link", { exact: true }).click();
      const linkInput = toolbar.getByLabel("URL");
      await linkInput.fill("javascript:alert(1)");
      await linkInput.press("Enter");
      await expect(toolbar.getByRole("alert")).toBeVisible();

      await linkInput.fill("https://example.com/guide");
      await linkInput.press("Enter");
      await expect(box.locator("a[href='https://example.com/guide']")).toBeVisible();

      await box.press("ArrowRight");
      await box.press("Enter");
      await expect(page.getByText("FORMATTED_PROMPT_ACK")).toBeVisible();
      await expect(page.locator(".sent-prompt a[href='https://example.com/guide']")).toBeVisible();

      // Edit sent prompt restores formatted content without losing draft when cancelled
      await box.fill("Keep my current draft");
      await page.locator(".sent-prompt").first().getByLabel("Edit prompt").click();
      await expect(box.locator("a[href='https://example.com/guide']")).toBeVisible();
      await page.getByRole("button", { name: "Cancel edit", exact: true }).click();
      await expect(box).toContainText("Keep my current draft");

      // 3. Inline @ file reference + Shift+Tab Plan mode badge
      fakeLlm.enqueue({
        kind: "sse_text",
        chunks: ["FILE_REF_ACK"],
      });
      await box.fill("");
      await box.click();
      await page.keyboard.type("Inspect @src/app");
      const listbox = page.getByRole("listbox");
      await expect(listbox).toBeVisible();
      await listbox.getByRole("option").filter({ hasText: "src/app.ts" }).first().click();
      await expect(box.locator("[data-rover-ref]")).toBeVisible();

      await box.press("Shift+Tab");
      await expect(page.locator(".planning-badge")).toBeVisible();
      await box.press("Enter");
      await expect(page.getByText("FILE_REF_ACK")).toBeVisible();
      expect(JSON.stringify(fakeLlm.requests.at(-1)?.body ?? {})).toContain("src/app.ts");

      // 4. Browser Use v2 & Computer Use v2 dock opens cleanly and switches modes
      await page.getByLabel("Browser Use", { exact: true }).first().click();
      const autoPanel = page.locator(".auto-panel");
      await expect(autoPanel).toBeVisible();
      await autoPanel.getByText("Computer Use", { exact: true }).click();
      await expect(autoPanel.getByText(/Isolated Virtual Display|Virtual Display|Window/i).first()).toBeVisible();
      await autoPanel.getByText("Browser Use", { exact: true }).click();
      await expect(autoPanel.getByLabel("URL")).toBeVisible();
      const closeDockBtn = page
        .getByRole("button", { name: /^Close Browser Use$/i })
        .or(autoPanel.getByLabel("Close", { exact: true }))
        .first();
      await closeDockBtn.click();
      await expect(autoPanel).toBeHidden();

      // 5. Port forwarding registration & preview via Inspector
      await daemon.rpcCall("port.forward", {
        worktreeId: mainWt.id,
        remotePort: devPort,
        label: "E2E Dev Preview",
      });
      // Open Browser tab with forwarded port or check Ports list in Inspector
      await page.getByRole("button", { name: "Browser", exact: true }).first().click();
      const addr = page.getByLabel("Browser address");
      await addr.fill(`http://127.0.0.1:${devPort}`);
      await addr.press("Enter");
      const devFrame = page.frameLocator(".web-page iframe");
      await expect(devFrame.getByText("Forwarded Dev App")).toBeVisible();
      await devFrame.getByLabel("State Probe").fill("Alive");
      await expect(devFrame.getByLabel("State Probe")).toHaveValue("Alive");

      // 6. Responsive mobile viewport (390x820): zero horizontal overflow & bottom tabs visible
      await page.setViewportSize({ width: 390, height: 820 });
      await expect(page.getByLabel("Open nodes and worktrees drawer")).toBeVisible();
      await expect(page.getByLabel("Mobile workspace tabs").getByRole("button")).toHaveCount(3);
      const noOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth + 1,
      );
      expect(noOverflow, "Mobile 390px viewport must not overflow horizontally").toBe(true);

      errors.assertClean();
    } finally {
      await new Promise<void>((r) => devServer.close(() => r()));
      await fakeLlm.close();
      await daemon.cleanup(testInfo);
    }
  });
});
