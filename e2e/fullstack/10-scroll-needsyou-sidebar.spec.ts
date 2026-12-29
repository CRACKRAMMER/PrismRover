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

test.describe("10 · Scroll Stability, Needs You Navigation & Sidebar Pinning/Grouping", () => {
  let web: WebPreviewHandle;

  test.beforeAll(async () => {
    web = await startWebPreview();
  });

  test.afterAll(async () => {
    await web.close();
  });

  test("scroll detaches cleanly without snap-back, Needs You preserves focus and drafts, and sidebar pinning/grouping works", async ({
    page,
  }, testInfo) => {
    const daemon = await startIsolatedProverd();
    const fakeLlm = await startFakeLlmServer();
    const errors = attachBrowserErrorCollector(page);

    try {
      const repoAlpha = await createTempGitRepo(daemon.home, "alpha-repo");
      const repoZeta = await createTempGitRepo(daemon.home, "zeta-repo");

      await daemon.rpcCall("repo.add", { path: repoAlpha.path });
      await daemon.rpcCall("repo.add", { path: repoZeta.path });
      const { worktrees } = await daemon.rpcCall<{
        worktrees: Array<{ id: string; repoId: string; path: string }>;
      }>("worktree.list");
      const wtAlpha = worktrees.find((w) => w.path === repoAlpha.path)!;
      const wtZeta = worktrees.find((w) => w.path === repoZeta.path)!;

      const { profile } = await daemon.rpcCall<{ profile: { id: string } }>(
        "provider.upsertProfile",
        {
          name: "Scroll & NeedsYou Fake LLM",
          protocol: "openai_compat",
          baseUrl: fakeLlm.baseUrl,
          apiKey: "fake-key",
          model: "fake-model",
        },
      );

      // Thread 1 (long history for scroll test, turbo policy so prompts complete cleanly)
      const { thread: scrollThread } = await daemon.rpcCall<{
        thread: { id: string };
      }>("thread.create", {
        worktreeId: wtAlpha.id,
        provider: "api",
        profileId: profile.id,
        model: "fake-model",
        title: "Long Scroll Thread",
        policy: "turbo",
      });

      // Thread 2 (request_review policy so shell tool triggers Needs You permission!)
      const { thread: approvalThread } = await daemon.rpcCall<{
        thread: { id: string };
      }>("thread.create", {
        worktreeId: wtZeta.id,
        provider: "api",
        profileId: profile.id,
        model: "fake-model",
        title: "Approval Needed Thread",
        policy: "request_review",
      });

      // Queue long multi-paragraph turns so scrollThread overflows vertically
      const longParagraphs = Array.from(
        { length: 24 },
        (_, i) => `Paragraph ${i + 1}: PrismRover scroll stability verification content line.`,
      ).join("\n\n");
      fakeLlm.enqueue({ kind: "sse_text", chunks: [longParagraphs] });
      await daemon.rpcCall("thread.prompt", {
        threadId: scrollThread.id,
        text: "Seed long output 1",
        mode: "execute",
      });
      await expect
        .poll(async () => {
          const got = await daemon.rpcCall<{ thread: { status: string; turnCount: number } }>(
            "thread.get",
            { threadId: scrollThread.id },
          );
          return got.thread.status === "idle" && got.thread.turnCount >= 1;
        })
        .toBe(true);

      await seedLiveConnection(page, {
        localHttpUrl: daemon.runtime.localHttpUrl,
        authToken: daemon.token,
        locale: "en",
      });
      await page.goto(web.url);
      await page.getByText("Long Scroll Thread", { exact: true }).first().click();

      // -----------------------------------------------------------------------
      // 1. Scroll stability: small wheel ticks DURING active multi-chunk streaming
      //    detach auto-follow immediately & NEVER snap back; scrolling down re-arms
      // -----------------------------------------------------------------------
      const scroller = page.locator(".thread-events");
      await expect(scroller).toBeVisible();
      await expect
        .poll(async () =>
          scroller.evaluate((el) => el.scrollHeight - el.clientHeight),
        )
        .toBeGreaterThan(150);

      // Start an active 18-chunk live SSE stream (every 45ms) so scrollHeight grows continuously
      const liveChunks = Array.from(
        { length: 18 },
        (_, i) =>
          `Live streaming chunk ${i + 1}: continuous output line A.\n\nLive streaming chunk ${i + 1}: continuous output line B.\n\n`,
      );
      fakeLlm.enqueue({
        kind: "sse_text",
        chunks: liveChunks,
        chunkDelayMs: 45,
      });
      await daemon.rpcCall("thread.prompt", {
        threadId: scrollThread.id,
        text: "Stream live chunks while reader scrolls up in small ticks",
        mode: "execute",
      });
      await expect(page.locator(".streaming-reply")).toBeVisible();

      // Send small trackpad-style upward wheel ticks WHILE chunks are streaming in
      const box = (await scroller.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      for (let tick = 0; tick < 8; tick += 1) {
        await page.mouse.wheel(0, -28);
        await page.waitForTimeout(20);
      }
      await expect
        .poll(async () =>
          scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
        )
        .toBeGreaterThan(80);
      const savedTop = await scroller.evaluate((el) => el.scrollTop);

      // Wait for the rest of the live stream to finish — scrollTop MUST stay pinned (zero snap-back!)
      await expect
        .poll(
          async () => {
            const got = await daemon.rpcCall<{ thread: { status: string; turnCount: number } }>(
              "thread.get",
              { threadId: scrollThread.id },
            );
            return got.thread.status === "idle" && got.thread.turnCount >= 2;
          },
          { timeout: 15_000 },
        )
        .toBe(true);
      await expect(page.getByRole("button", { name: "Jump to bottom" })).toBeVisible();
      const topAfterStream = await scroller.evaluate((el) => el.scrollTop);
      expect(Math.abs(topAfterStream - savedTop)).toBeLessThan(8);

      // Scrolling actively back DOWN to bottom re-arms follow cleanly
      for (let step = 0; step < 30; step += 1) {
        const remaining = await scroller.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        );
        if (remaining <= 2) break;
        await page.mouse.wheel(0, 220);
        await page.waitForTimeout(16);
      }
      await expect(page.getByRole("button", { name: "Jump to bottom" })).toBeHidden();

      // Verify keyboard PageUp inside focused timeline also detaches cleanly.
      // Chromium animates keyboard PageUp smoothly, so wait until dist > 60 AND
      // two consecutive checks ~80ms apart report the same scrollTop (<= 1px)
      // before snapshotting `topAfterPageUp`.
      await scroller.click({ position: { x: Math.round(box.width / 2), y: Math.round(box.height / 2) } });
      await page.keyboard.press("PageUp");
      await expect
        .poll(
          async () =>
            scroller.evaluate(
              (el) =>
                new Promise<boolean>((resolve) => {
                  const firstDist = el.scrollHeight - el.clientHeight - el.scrollTop;
                  const firstTop = el.scrollTop;
                  if (firstDist <= 60) {
                    resolve(false);
                    return;
                  }
                  window.setTimeout(() => {
                    const secondDist = el.scrollHeight - el.clientHeight - el.scrollTop;
                    const secondTop = el.scrollTop;
                    resolve(secondDist > 60 && Math.abs(secondTop - firstTop) <= 1);
                  }, 80);
                }),
            ),
          { timeout: 5_000 },
        )
        .toBe(true);
      const { scrollTop: topAfterPageUp, scrollHeight: heightAfterPageUp } =
        await scroller.evaluate((el) => ({
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
        }));

      fakeLlm.enqueue({
        kind: "sse_text",
        chunks: [
          "Follow-up turn chunk 1 while detached by PageUp.\n\n",
          "Follow-up turn chunk 2 while detached by PageUp.\n\n",
          "Follow-up turn chunk 3 while detached by PageUp.\n\n",
          "Follow-up turn chunk 4 while detached by PageUp.\n\n",
        ],
        chunkDelayMs: 30,
      });
      await daemon.rpcCall("thread.prompt", {
        threadId: scrollThread.id,
        text: "Append after PageUp detach",
        mode: "execute",
      });
      await expect
        .poll(
          async () => {
            const got = await daemon.rpcCall<{ thread: { status: string; turnCount: number } }>(
              "thread.get",
              { threadId: scrollThread.id },
            );
            return got.thread.status === "idle" && got.thread.turnCount >= 3;
          },
          { timeout: 10_000 },
        )
        .toBe(true);
      await expect
        .poll(async () => scroller.evaluate((el) => el.scrollHeight), { timeout: 5_000 })
        .toBeGreaterThan(heightAfterPageUp);
      const topAfterPageUpStream = await scroller.evaluate((el) => el.scrollTop);
      expect(Math.abs(topAfterPageUpStream - topAfterPageUp)).toBeLessThan(8);

      // Clicking Jump to bottom returns smoothly to the bottom
      await page.getByRole("button", { name: "Jump to bottom" }).click();
      await expect
        .poll(async () =>
          scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
        )
        .toBeLessThan(12);

      // -----------------------------------------------------------------------
      // 2. Another thread never steals the active draft or keyboard focus.
      // -----------------------------------------------------------------------
      const draft = page.locator(".compose-wrap [contenteditable=true]").first();
      await draft.fill("unsent local note");
      await draft.press("End");
      for (let n = 0; n < 4; n++) await draft.press("Shift+ArrowLeft");
      const selection = () => page.evaluate(() => window.getSelection()?.toString());
      await expect.poll(selection).toBe("note");
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, -650);
      await expect.poll(() => scroller.evaluate(el => el.scrollHeight-el.clientHeight-el.scrollTop)).toBeGreaterThan(560);
      await expect(draft).toBeFocused();
      fakeLlm.enqueue(
        {
          kind: "sse_tool_call",
          id: "call_ny_shell_1",
          name: "run_shell",
          args: { command: "echo PRISM_NEEDS_YOU_OK" },
        },
        {
          kind: "sse_text",
          chunks: ["Shell command approved and completed."],
        },
      );
      await daemon.rpcCall("thread.prompt", {
        threadId: approvalThread.id,
        text: "Run an approval-gated shell command",
        mode: "execute",
      });

      const badge = page.getByRole("button", {name: /Other conversations need you/});
      await expect(badge).toBeVisible();
      await expect(page.locator(".request-dock")).toHaveCount(0);
      await expect(draft).toBeFocused();
      const returnTop = await scroller.evaluate(el => el.scrollTop);
      await badge.click();
      const requests = page.getByRole("dialog", {name: "Other conversations need you"});
      await requests.getByRole("button", {name: /Approval Needed Thread/}).click();
      const approval = page.getByRole("region", {name: "Approval Required"});
      await expect(approval).toContainText("PRISM_NEEDS_YOU_OK");
      await approval.getByRole("button", {name: /Allow once/i}).click();
      await expect(approval).toBeHidden();
      await expect(page.locator(".thread-events")).toContainText("Shell command approved and completed.");
      await page.getByTitle("Return to Long Scroll Thread").click();
      await expect(draft).toContainText("unsent local note");
      await expect.poll(() => scroller.evaluate((el, y) => Math.abs(el.scrollTop-y),returnTop)).toBeLessThan(8);
      await expect.poll(selection).toBe("note");
      await page.keyboard.insertText("selection");
      await expect(draft).toHaveText("unsent local selection");

      // -----------------------------------------------------------------------
      // 3. Project & Thread Pinning + Orca-Style Sidebar Group By / Sort By / Filter
      // -----------------------------------------------------------------------
      // Pin "Approval Needed Thread" via hover pin button
      const approvalRow = page
        .locator(".session-row")
        .filter({ hasText: "Approval Needed Thread" })
        .first();
      await approvalRow.hover();
      await approvalRow.getByRole("button", { name: "Pin thread" }).click();
      await expect(page.locator(".rover-side").getByText("Pinned", { exact: true })).toBeVisible();

      // Pin zeta-repo so it floats above alpha-repo
      const zetaRow = page
        .locator(".side-tree")
        .filter({ hasText: "zeta-repo" })
        .first();
      await zetaRow.hover();
      await zetaRow.getByRole("button",{name:"Project options"}).click();
      await page.getByRole("group",{name:"Project options"}).getByRole("button", { name: "Pin project" }).click();

      const repoOrderAfterPin = await page
        .locator(".side-tree .side-repo")
        .allInnerTexts();
      expect(repoOrderAfterPin[0]).toContain("zeta-repo");

      // Open the Orca-style Group & Filter popover menu
      await page.getByRole("button", { name: "Group and filter" }).click();
      const filterMenu = page.getByRole("menu", { name: "Sidebar display options" });
      await expect(filterMenu).toBeVisible();
      await expect(filterMenu).toContainText("Group By");
      await expect(filterMenu).toContainText("Sort By");
      await expect(filterMenu).toContainText("Archived Only");
      await expect(filterMenu).toContainText("Auto Pin");
      await expect(filterMenu).toContainText("Mark All as Read");

      // Switch Group By -> Status
      await filterMenu.getByRole("menuitem", { name: /Group By/i }).click();
      await page.getByRole("menuitemradio", { name: "Status" }).click();
      await page.keyboard.press("Escape");

      // Status group header ("Idle" or "Needs you") should now be visible in sidebar
      await expect(page.locator(".side-group-head").filter({ hasText: /Idle|Working|Needs you/i }).first()).toBeVisible();

      // Switch back to Group By -> Project cleanly
      await page.getByRole("button", { name: "Group and filter" }).click();
      await filterMenu.getByRole("menuitem", { name: /Group By/i }).click();
      await page.getByRole("menuitemradio", { name: "Project" }).click();
      await page.keyboard.press("Escape");

      errors.assertClean();
    } finally {
      await fakeLlm.close();
      await daemon.cleanup(testInfo);
    }
  });
});
