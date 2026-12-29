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
      await page.goto(web.url);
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
      await expect(box).toContainText("Keep my current draft");
      await page.getByRole("button", { name: "Keep draft and edit separately" }).click();
      await expect(box.locator("a[href='https://example.com/guide']")).toBeVisible();
      await page.getByRole("button", { name: "Cancel edit", exact: true }).click();
      await expect(box).toContainText("Keep my current draft");

      // 3. Inline @ file reference + Shift+Tab Plan mode badge
      fakeLlm.enqueue({
        kind: "sse_text",
        chunks: ["FILE_REF_ACK\n\n1. Inspect the referenced file.\n2. Check its exported types."],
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
      await expect(
        page.locator(".chat-reply", { hasText: "FILE_REF_ACK" }).first(),
      ).toBeVisible();
      await expect(page.getByTestId("plan-document-view")).toBeVisible();
      await expect(page.getByTestId("plan-document-view")).toContainText("Check its exported types.");
      // Close the auto-opened Plan tab so the top-bar Browser shortcut is visible again
      await page.locator(".document-tabs [aria-current=true] button").last().click();
      expect(JSON.stringify(fakeLlm.requests.at(-1)?.body ?? {})).toContain("src/app.ts");

      // 4. Verify top-bar declutter & `/btw` floating quick-ask card (no sidebar wizard clutter)
      await expect(page.getByRole("button", { name: "Side Chat", exact: true })).toHaveCount(0);
      await expect(page.locator(".auto-panel")).toHaveCount(0);

      fakeLlm.enqueue({
        kind: "sse_text",
        chunks: ["BTW_EPHEMERAL_REPLY_OK"],
      });
      await box.fill("/btw what does app.ts export?");
      await box.press("Enter");
      const btwCard = page.getByLabel("/btw quick ask");
      await expect(btwCard).toBeVisible();
      await expect(btwCard.getByText("BTW_EPHEMERAL_REPLY_OK")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(btwCard).toBeHidden();

      // 5. Unified right-pane Browser tab (local loopback preview stays private without an engine)
      await daemon.rpcCall("port.forward", {
        worktreeId: mainWt.id,
        remotePort: devPort,
        label: "E2E Dev Preview",
      });
      await page.getByRole("button",{name:"Workspace overview",exact:true}).click();
      await page.getByRole("menuitem",{name:"Browser",exact:true}).click();
      await expect(page.getByText(/Pages are private by default/)).toBeVisible();
      const addr = page.getByLabel("Browser address");
      await addr.fill(`http://127.0.0.1:${devPort}`);
      await addr.press("Enter");
      const devFrame = page.frameLocator(".web-page iframe");
      await expect(devFrame.getByText("Forwarded Dev App")).toBeVisible();
      await expect(page.locator(".browser-footer")).toContainText("Local iframe preview");
      await expect(page.getByRole("button",{name:"Page sharing"})).toHaveCount(0);
      await devFrame.getByLabel("State Probe").fill("Alive");
      await expect(devFrame.getByLabel("State Probe")).toHaveValue("Alive");

      // 5b. Vertical rail, optional Rover entry, double-click inline rename (thread.rename), closed-tab undo (Ctrl+Shift+T), and medium Sheet overlay
      const appRail = page.getByRole("navigation", { name: "Application rail" });
      await expect(appRail).toBeVisible();
      await appRail.getByTestId("nav-more").click();
      await expect(page.getByTestId("nav-rover")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(appRail.getByRole("button", { name: "Settings", exact: true })).toBeVisible();

      const headerTitle = page.locator("header.thread-head h2");
      await expect(headerTitle).toHaveText("Workbench Session");
      await headerTitle.dblclick();
      const renameInput = page.getByLabel("Rename thread");
      await expect(renameInput).toBeVisible();
      await renameInput.fill("Workbench Renamed");
      await renameInput.press("Enter");
      await expect(headerTitle).toHaveText("Workbench Renamed");
      const { threads: renamedList } = await daemon.rpcCall<{
        threads: Array<{ title: string }>;
      }>("thread.list");
      expect(renamedList.some((th) => th.title === "Workbench Renamed")).toBe(true);

      // Close the open Browser tab, then reopen via Ctrl+Shift+T
      await page.locator(".document-tabs [aria-current=true] button").last().click();
      await expect(page.getByLabel("Browser address")).toBeHidden();
      await page.keyboard.press("Control+Shift+T");
      await expect(page.getByLabel("Browser address")).toBeVisible();

      // Keep the document open across two-column and single-view widths.
      await page.setViewportSize({ width: 880, height: 820 });
      await expect(page.locator(".workspace-split[data-side=projects]")).toHaveAttribute("data-temporary","true");
      const chat=page.getByRole("main").locator(".chat-canvas");
      const documentPanel=page.locator(".document-stage:visible");
      await expect(chat).toBeVisible();
      await expect(documentPanel).toBeVisible();
      await expect.poll(async()=> (await chat.boundingBox())!.width).toBeGreaterThan(360);
      await page.setViewportSize({width:820,height:820});
      await expect(page.locator(".workspace-split[data-sheet]")).toBeVisible();
      await expect(chat).toBeHidden();
      await expect.poll(async()=> (await documentPanel.boundingBox())!.width).toBeGreaterThanOrEqual(816);
      await page.keyboard.press("Escape");
      await expect(page.locator(".workspace-split[data-sheet]")).toHaveCount(0);
      await expect(chat).toBeVisible();
      await expect(headerTitle).toHaveText("Workbench Renamed");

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
