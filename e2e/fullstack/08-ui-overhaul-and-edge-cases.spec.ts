import { resolve } from "node:path";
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

const FAKE_ACP_BIN = resolve(__dirname, "../fixtures/fakeAcpAgent.mjs");

test.describe("08 · UI Overhaul & T3 Code / Orca Edge-Case Regression Suite", () => {
  let web: WebPreviewHandle;

  test.beforeAll(async () => {
    web = await startWebPreview();
  });

  test.afterAll(async () => {
    await web.close();
  });

  test("covers live streaming deltas, checkout guard, glued headings & file jump, selection toolbar, prompt history, paste strip, scroll-to-bottom pill, shortcuts, AppRail views, cross-tab sync, and CLI stderr crash diagnostics", async ({
    page,
    context,
  }, testInfo) => {
    const daemon = await startIsolatedProverd();
    const fakeLlm = await startFakeLlmServer();
    const errors = attachBrowserErrorCollector(page);

    try {
      const repo = await createTempGitRepo(daemon.home, "overhaul-e2e-repo");
      await daemon.rpcCall("repo.add", { path: repo.path });
      const { worktrees } = await daemon.rpcCall<{
        worktrees: Array<{ id: string }>;
      }>("worktree.list");
      const mainWt = worktrees[0];

      const { profile } = await daemon.rpcCall<{ profile: { id: string } }>(
        "provider.upsertProfile",
        {
          name: "Overhaul Fake LLM",
          protocol: "openai_compat",
          baseUrl: fakeLlm.baseUrl,
          apiKey: "fake-overhaul-key",
          model: "fake-e2e-model",
        },
      );

      const { thread: thread1 } = await daemon.rpcCall<{
        thread: { id: string };
      }>("thread.create", {
        worktreeId: mainWt.id,
        provider: "api",
        profileId: profile.id,
        model: "fake-e2e-model",
        title: "Overhaul Primary Thread",
        policy: "auto",
      });

      await daemon.rpcCall("thread.create", {
        worktreeId: mainWt.id,
        provider: "api",
        profileId: profile.id,
        model: "fake-e2e-model",
        title: "Overhaul Secondary Thread",
        policy: "auto",
      });

      await seedLiveConnection(page, {
        localHttpUrl: daemon.runtime.localHttpUrl,
        authToken: daemon.token,
        locale: "en",
      });
      await page.goto(`${web.url}/?token=${encodeURIComponent(daemon.token)}`);
      await page
        .getByText("Overhaul Primary Thread", { exact: true })
        .first()
        .click();

      const box = page.locator(".prompt-box [role=textbox]");
      await expect(box).toBeVisible();

      // 1. Live streaming deltas + shared checkout guard while turn is actively running + zero duplicate bubble
      let releaseStream!: () => void;
      const streamGate = new Promise<void>((r) => {
        releaseStream = r;
      });
      fakeLlm.enqueue({
        kind: "sse_text",
        chunks: ["LIVE_STREAM_CHUNK_ONE ", "LIVE_STREAM_CHUNK_TWO"],
        waitBeforeFinish: streamGate,
      });

      await box.click();
      await box.fill("First history prompt");
      await box.press("Enter");

      const streamingEl = page.locator(".streaming-reply");
      await expect(streamingEl).toBeVisible();
      await expect(streamingEl).toContainText("LIVE_STREAM_CHUNK_ONE");

      // While thread1 is actively working in mainWt, all destructive checkout mutations must fail closed.
      await expect(
        daemon.rpcCall("git.discard", {
          worktreeId: mainWt.id,
          paths: ["README.md"],
        }),
      ).rejects.toThrow(/still actively working in this checkout/i);
      await expect(
        daemon.rpcCall("git.discardHunk", {
          worktreeId: mainWt.id,
          path: "README.md",
          hunkIndex: 0,
        }),
      ).rejects.toThrow(/still actively working in this checkout/i);
      await expect(
        daemon.rpcCall("worktree.remove", {
          worktreeId: mainWt.id,
          force: true,
        }),
      ).rejects.toThrow(/still actively working in this checkout/i);

      releaseStream();
      await expect(streamingEl).toHaveCount(0);
      await expect(
        page.locator(".chat-reply").filter({
          hasText: "LIVE_STREAM_CHUNK_ONE LIVE_STREAM_CHUNK_TWO",
        }),
      ).toHaveCount(1);

      // 2. Markdown glued heading normalization (。## 架构摘要 -> <h2>) + ./src/app.ts:2 cited file link jump
      fakeLlm.enqueue({
        kind: "sse_text",
        chunks: [
          "已完成分析。## 架构摘要\n\n请查看 [app.ts](./src/app.ts:2) 的具体实现，重点检查 `greet` 导出函数。",
        ],
      });
      await box.click();
      await box.fill("Second history prompt");
      await box.press("Enter");

      const headingReply = page
        .locator(".chat-reply")
        .filter({ hasText: "架构摘要" });
      await expect(headingReply.locator("h2")).toHaveText("架构摘要");

      await headingReply.getByRole("button", { name: "app.ts" }).click();
      await expect(
        page.locator(".document-tabs").getByText("app.ts"),
      ).toBeVisible();
      // Close editor tab so viewport stays clean for subsequent steps
      await page
        .locator(".document-tabs [aria-current=true] button")
        .last()
        .click();

      // 3. AssistantSelectionBar (Quote into Composer + /btw quick ask with quote)
      const selectTextInReply = async () => {
        await headingReply.evaluate((el) => {
          const p = el.querySelector("p");
          if (!p) throw new Error("Missing paragraph in assistant reply");
          const range = document.createRange();
          range.selectNodeContents(p);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
          document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
        });
      };

      await selectTextInReply();
      const selBar = page.getByRole("toolbar", { name: "Selection actions" });
      await expect(selBar).toBeVisible();
      await selBar.getByRole("button", { name: "Quote", exact: true }).click();
      await expect(box).toContainText("> 已完成分析。");
      await expect(box).toBeFocused();
      await expect(selBar).toBeHidden();

      await selectTextInReply();
      await expect(selBar).toBeVisible();
      await selBar.getByRole("button", { name: "/btw", exact: true }).click();
      const btwCard = page.getByLabel("/btw quick ask");
      await expect(btwCard).toBeVisible();
      await expect(btwCard).toContainText("已完成分析。");
      await page.keyboard.press("Escape");
      await expect(btwCard).toBeHidden();

      // 4. Empty-composer ArrowUp/ArrowDown prompt history + plain-text paste sanitization
      await box.click();
      await box.press("Control+a");
      await box.press("Backspace");
      await box.press("ArrowUp");
      await expect(box).toContainText("Second history prompt");
      await box.press("ArrowUp");
      await expect(box).toContainText("First history prompt");
      await box.press("ArrowDown");
      await expect(box).toContainText("Second history prompt");
      await box.press("ArrowDown");
      await expect(box).toHaveText("");

      // Rich HTML paste should be stripped to clean plain text (no <h1> injection)
      await box.evaluate((el) => {
        const dt = new DataTransfer();
        dt.setData(
          "text/html",
          '<h1 style="color:red;font-size:48px">Injected HTML Heading</h1>',
        );
        dt.setData("text/plain", "Clean Pasted Plaintext");
        el.dispatchEvent(
          new ClipboardEvent("paste", {
            bubbles: true,
            cancelable: true,
            clipboardData: dt,
          }),
        );
      });
      await expect(box).toContainText("Clean Pasted Plaintext");
      await expect(box.locator("h1")).toHaveCount(0);

      // 5. Smart HiDPI scroll auto-follow + floating "Jump to bottom" / "New output" pill
      const tallText = Array.from(
        { length: 24 },
        (_, i) => `Paragraph ${i + 1}: long vertical scroll filler content for timeline viewport verification.`,
      ).join("\n\n");
      fakeLlm.enqueue({ kind: "sse_text", chunks: [tallText] });
      await box.click();
      await box.press("Control+a");
      await box.fill("Generate tall timeline");
      await box.press("Enter");
      await expect(page.getByText("Paragraph 24:")).toBeVisible();

      const timelineEl = page.locator(".thread-events");
      await timelineEl.evaluate((el) => {
        el.scrollTop = 0;
        el.dispatchEvent(new Event("scroll"));
      });
      const jumpPill = page.getByRole("button", { name: "Jump to bottom" });
      await expect(jumpPill).toBeVisible();

      // New reply arrives while reader is scrolled up: must NOT hijack scrollTop & must show "New output"
      fakeLlm.enqueue({
        kind: "sse_text",
        chunks: ["BACKGROUND_ARRIVAL_BELOW_FOLD"],
      });
      await daemon.rpcCall("thread.prompt", {
        threadId: thread1.id,
        text: "Trigger background output while scrolled up",
        mode: "execute",
      });
      await expect(jumpPill).toContainText("New output");
      const scrollTopWhileReading = await timelineEl.evaluate(
        (el) => el.scrollTop,
      );
      expect(scrollTopWhileReading).toBeLessThan(80);

      await jumpPill.click();
      await expect(jumpPill).toBeHidden();
      await expect(
        page.getByText("BACKGROUND_ARRIVAL_BELOW_FOLD"),
      ).toBeVisible();

      // 6. Cmd/Ctrl+1..9 thread switching, active-thread click refocuses composer, & AppRail views
      await page.keyboard.press("Control+2");
      await expect(page.locator("header.thread-head h2")).toHaveText(
        "Overhaul Secondary Thread",
      );
      await page.keyboard.press("Control+1");
      await expect(page.locator("header.thread-head h2")).toHaveText(
        "Overhaul Primary Thread",
      );

      // Blur composer then click already-active thread row -> composer regains focus
      await page.locator("header.thread-head").click();
      await page
        .locator(".side-thread")
        .filter({ hasText: "Overhaul Primary Thread" })
        .click();
      await expect(box).toBeFocused();

      // AppRail workspace switching (Rover / Bots / Automations / back to Projects & Chats)
      const appRail = page.getByRole("navigation", {
        name: "Application rail",
      });
      await appRail.getByRole("button", { name: "Rover", exact: true }).click();
      await expect(page.getByText(/Rover/i).first()).toBeVisible();
      await appRail.getByRole("button", { name: "Bots", exact: true }).click();
      await appRail
        .getByRole("button", { name: "Automations", exact: true })
        .click();
      await appRail
        .getByRole("button", { name: "Projects & Chats", exact: true })
        .click();
      await expect(page.locator("header.thread-head h2")).toHaveText(
        "Overhaul Primary Thread",
      );

      // 7. Cross-tab localStorage sync (LocalDrafts storage event)
      await box.click();
      await box.fill("CROSS_TAB_DRAFT_SYNC_OK");
      const page2 = await context.newPage();
      try {
        await page2.goto(
          `${web.url}/?token=${encodeURIComponent(daemon.token)}`,
        );
        await page2
          .getByText("Overhaul Primary Thread", { exact: true })
          .first()
          .click();
        const box2 = page2.locator(".prompt-box [role=textbox]");
        await expect(box2).toContainText("CROSS_TAB_DRAFT_SYNC_OK");
      } finally {
        await page2.close();
      }

      // 8. CLI non-zero crash stderr tail diagnostics surfaced in UI error card
      await daemon.rpcCall("agent.setCliOverride", {
        providerId: "opencode",
        path: FAKE_ACP_BIN,
      });
      const { thread: acpThread } = await daemon.rpcCall<{
        thread: { id: string };
      }>("thread.create", {
        worktreeId: mainWt.id,
        provider: "opencode",
        title: "ACP Stderr Crash Check",
        policy: "auto",
      });
      await page.reload();
      await page
        .getByText("ACP Stderr Crash Check", { exact: true })
        .first()
        .click();
      await daemon.rpcCall("thread.prompt", {
        threadId: acpThread.id,
        text: "[ACP_STDERR_CRASH] trigger subprocess crash",
        mode: "execute",
      });
      await expect(page.getByText(/FAKE_STDERR_DIAG_MARKER/)).toBeVisible();
      await expect(page.getByText(/exit.*42|code 42/i)).toBeVisible();

      errors.assertClean();
    } finally {
      await fakeLlm.close();
      await daemon.cleanup(testInfo);
    }
  });
});
