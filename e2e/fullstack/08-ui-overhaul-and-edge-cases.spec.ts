import { openUsage, openExtra, backFromSettings } from "../fixtures/navigation";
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
      await page.goto(web.url);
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

      // The held lease must reject all three mutations before checking the thread list.
      const activeLease = /failed \(-32009\): .*Checkout locked by active operation 'agent turn'/i;
      await expect(
        daemon.rpcCall("git.discard", {
          worktreeId: mainWt.id,
          paths: ["README.md"],
        }),
      ).rejects.toThrow(activeLease);
      await expect(
        daemon.rpcCall("git.discardHunk", {
          worktreeId: mainWt.id,
          path: "README.md",
          hunkIndex: 0,
        }),
      ).rejects.toThrow(activeLease);
      await expect(
        daemon.rpcCall("worktree.remove", {
          worktreeId: mainWt.id,
          force: true,
        }),
      ).rejects.toThrow(activeLease);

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
      await expect(box.locator("blockquote")).toContainText("已完成分析。");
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

      // 4-zone workspace switching (Rover / Automations / Usage / back to Chats)
      const appRail = page.getByRole("navigation", {
        name: "Application rail",
      });
      await openExtra(page,"rover");
      await expect(
        page.getByRole("main").getByRole("heading", {
          name: "Rover",
          level: 2,
          exact: true,
        }),
      ).toBeVisible();
      await expect(page.getByRole("tablist", { name: "Rover views" })).toBeVisible();
      await appRail.getByTestId("nav-automations").click();
      await expect(page.getByTestId("automations-subtabs")).toBeVisible();
      await openUsage(page);
      await backFromSettings(page);
      await appRail.getByTestId("nav-chats").click();
      await expect(page.locator("header.thread-head h2")).toHaveText(
        "Overhaul Primary Thread",
      );

      // 7. Cross-tab localStorage sync (LocalDrafts storage event)
      await box.click();
      await box.fill("CROSS_TAB_DRAFT_SYNC_OK");
      const page2 = await context.newPage();
      try {
        await page2.goto(web.url);
        await page2
          .getByText("Overhaul Primary Thread", { exact: true })
          .first()
          .click();
        const box2 = page2.locator(".prompt-box [role=textbox]");
        await expect(box2).toContainText("CROSS_TAB_DRAFT_SYNC_OK");
        // Display is an unsent preview. It must neither dispatch on an
        // accidental Enter nor clobber the original when edited.
        const keep = page2.getByRole("button", {name:"Keep a copy"});
        await expect(keep).toBeVisible();
        await box2.press("Enter");
        await expect(keep).toBeVisible();
        await box2.fill("A different draft in the second window");
        await expect(keep).toHaveCount(0);
        await expect(box).toContainText("CROSS_TAB_DRAFT_SYNC_OK");
      } finally {
        await page2.close();
      }

      // 8. CLI crash code and safe diagnostic class only, including on replay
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
      await expect(page.getByText(/Permission denied/i)).toBeVisible();
      await expect(page.getByText(/FAKE_STDERR_DIAG_MARKER|PROBE_TOKEN/)).toHaveCount(0);
      const crash=await daemon.rpcCall("thread.events",{threadId:acpThread.id});
      expect(JSON.stringify(crash)).not.toMatch(/FAKE_STDERR_DIAG_MARKER|PROBE_TOKEN|private\/test-file|private test statement/);
      await expect(page.getByText(/exit.*42|code 42/i)).toBeVisible();

      errors.assertClean();
    } finally {
      await fakeLlm.close();
      await daemon.cleanup(testInfo);
    }
  });

  test("renders empty-thread start screen for 0-turn threads and formats Command Palette provider labels cleanly", async ({
    page,
  }, testInfo) => {
    const daemon = await startIsolatedProverd();
    const errors = attachBrowserErrorCollector(page);

    try {
      const repo = await createTempGitRepo(daemon.home, "empty-and-cmdk-repo");
      await daemon.rpcCall("repo.add", { path: repo.path });
      const { worktrees } = await daemon.rpcCall<{
        worktrees: Array<{ id: string }>;
      }>("worktree.list");
      const mainWt = worktrees[0];

      const { thread: claudeThread } = await daemon.rpcCall<{
        thread: { id: string };
      }>("thread.create", {
        worktreeId: mainWt.id,
        provider: "claude_code",
        model: "claude-sonnet-4-6",
        title: "Claude Empty Thread",
        policy: "auto",
      });

      const dialog = page.locator("dialog.cmdk-dialog[open]");
      const measurePalette = async () => {
        await page.keyboard.press("Control+k");
        await expect(dialog).toBeVisible();
        const result = await page.evaluate(() => {
          const list = document.querySelector(".cmdk-list")!;
          const listRect = list.getBoundingClientRect();
          const items = [...document.querySelectorAll(".cmdk-item")].map((el) => {
            const r = el.getBoundingClientRect();
            return {
              id: el.getAttribute("data-palette-id") ?? "",
              title: el.querySelector(".cmdk-item-title")?.textContent ?? "",
              sub: el.querySelector(".cmdk-item-sub")?.textContent ?? "",
              clippedAtBottom: r.top < listRect.bottom - 1 && r.bottom > listRect.bottom + 1,
            };
          });
          const clippedLabels = [...document.querySelectorAll(".cmdk-group-label")]
            .map((el) => {
              const r = el.getBoundingClientRect();
              return {
                text: el.textContent ?? "",
                clippedAtBottom: r.top < listRect.bottom - 1 && r.bottom > listRect.bottom + 1,
              };
            })
            .filter((l) => l.clippedAtBottom);
          return {
            threadSubs: items.filter((i) => i.id.startsWith("th-")).map((i) => `${i.title}: ${i.sub}`),
            clippedItems: items.filter((i) => i.clippedAtBottom),
            clippedLabels,
          };
        });
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        return result;
      };

      await page.setViewportSize({ width: 1440, height: 900 });
      await seedLiveConnection(page, {
        localHttpUrl: daemon.runtime.localHttpUrl,
        authToken: daemon.token,
        locale: "en",
      });
      await page.goto(web.url);

      // Selecting a brand-new 0-turn thread must render the empty-chat start screen, NOT a blank canvas
      await page
        .getByText("Claude Empty Thread", { exact: true })
        .first()
        .click();
      await expect(page.locator(".empty-chat")).toBeVisible();
      await expect(page.locator(".empty-chat h1")).toContainText(/Claude Code/i);

      // Live lifecycle `status_changed` pushed over WS (e.g. policy/title update on 0-turn thread)
      // must keep the empty-chat start screen visible instead of blanking the canvas
      await daemon.rpcCall("thread.setPolicy", {
        threadId: claudeThread.id,
        policy: "manual",
      });
      await daemon.rpcCall("thread.rename", {
        threadId: claudeThread.id,
        title: "Claude Empty Thread Renamed",
      });
      await expect(page.locator("header.thread-head h2")).toHaveText(
        "Claude Empty Thread Renamed",
      );
      await expect(page.locator(".empty-chat")).toBeVisible();

      // 1-thread fold: 3rd group ("Worktrees") lands near bottom — must have zero clipped items/labels
      const oneThreadMetrics = await measurePalette();
      expect(oneThreadMetrics.clippedItems).toEqual([]);
      expect(oneThreadMetrics.clippedLabels).toEqual([]);

      // Add a 2nd thread so the "Worktrees" group header sits right at the bottom edge
      await daemon.rpcCall("thread.create", {
        worktreeId: mainWt.id,
        provider: "codex",
        model: "gpt-5.4",
        title: "Codex Empty Thread",
        policy: "auto",
      });
      await expect(page.getByText("Codex Empty Thread", { exact: true }).first()).toBeVisible();
      const twoThreadMetrics = await measurePalette();
      expect(twoThreadMetrics.clippedItems).toEqual([]);
      expect(twoThreadMetrics.clippedLabels).toEqual([]);

      // Add 2 more threads and check both 1440x900 and shorter 1280x660 viewports
      await daemon.rpcCall("thread.create", {
        worktreeId: mainWt.id,
        provider: "codex",
        model: "gpt-5.4",
        title: "Codex Follow-up Thread",
        policy: "auto",
      });
      await daemon.rpcCall("thread.create", {
        worktreeId: mainWt.id,
        provider: "claude_code",
        model: "claude-opus-4-6",
        title: "Claude Audit Thread",
        policy: "auto",
      });
      await expect(page.getByText("Claude Audit Thread", { exact: true }).first()).toBeVisible();

      const desktopMetrics = await measurePalette();
      expect(desktopMetrics.threadSubs.some((s) => s.includes("Claude Code · claude-sonnet-4-6"))).toBe(true);
      expect(desktopMetrics.threadSubs.some((s) => s.includes("Codex · gpt-5.4"))).toBe(true);
      expect(desktopMetrics.threadSubs.some((s) => s.includes("claude_code"))).toBe(false);
      expect(desktopMetrics.threadSubs.some((s) => /\bcodex\b/.test(s))).toBe(false);
      expect(desktopMetrics.clippedItems).toEqual([]);
      expect(desktopMetrics.clippedLabels).toEqual([]);

      await page.setViewportSize({ width: 1280, height: 660 });
      const shortViewportMetrics = await measurePalette();
      expect(shortViewportMetrics.clippedItems).toEqual([]);
      expect(shortViewportMetrics.clippedLabels).toEqual([]);

      errors.assertClean();
    } finally {
      await daemon.cleanup(testInfo);
    }
  });
});
