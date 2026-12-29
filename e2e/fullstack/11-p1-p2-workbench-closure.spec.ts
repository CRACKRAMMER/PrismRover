import { createHmac } from "node:crypto";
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

test.describe("11 · P1+P2 Workbench Closure (DnD/Batch, Virtualization, Queue/Presets, Bot Home/Webhook)", () => {
  let web: WebPreviewHandle;

  test.beforeAll(async () => {
    web = await startWebPreview();
  });

  test.afterAll(async () => {
    await web.close();
  });

  test("sidebar DnD reorder persists, batch multi-select archives, and Composer queue/presets work", async ({
    page,
  }, testInfo) => {
    const daemon = await startIsolatedProverd();
    const fakeLlm = await startFakeLlmServer();
    const errors = attachBrowserErrorCollector(page);
    let releaseGate: (() => void) | undefined;

    try {
      const repoA = await createTempGitRepo(daemon.home, "repo-alpha");
      const repoB = await createTempGitRepo(daemon.home, "repo-beta");
      await daemon.rpcCall("repo.add", { path: repoA.path });
      await daemon.rpcCall("repo.add", { path: repoB.path });
      const { worktrees } = await daemon.rpcCall<{
        worktrees: Array<{ id: string; path: string }>;
      }>("worktree.list");
      const wtA = worktrees.find((w) => w.path === repoA.path)!;

      const { profile } = await daemon.rpcCall<{ profile: { id: string } }>(
        "provider.upsertProfile",
        {
          name: "Closure Fake LLM",
          protocol: "openai_compat",
          baseUrl: fakeLlm.baseUrl,
          apiKey: "fake-key",
          model: "fake-model",
        },
      );

      const { thread: th1 } = await daemon.rpcCall<{ thread: { id: string } }>("thread.create", {
        worktreeId: wtA.id,
        provider: "api",
        profileId: profile.id,
        model: "fake-model",
        title: "Thread One",
        policy: "turbo",
      });
      await daemon.rpcCall("thread.create", {
        worktreeId: wtA.id,
        provider: "api",
        profileId: profile.id,
        model: "fake-model",
        title: "Thread Two",
        policy: "turbo",
      });

      await seedLiveConnection(page, {
        localHttpUrl: daemon.runtime.localHttpUrl,
        authToken: daemon.token,
        locale: "en",
      });
      await page.goto(web.url);

      // 1. Verify manual drag-and-drop reordering of repos persists across reload
      await expect(page.locator(".side-tree .side-repo")).toHaveCount(2);
      const initialRepos = await page.locator(".side-tree .side-repo").allInnerTexts();
      const srcRepo = page.locator(".side-tree").nth(1);
      const tgtRepo = page.locator(".side-tree").nth(0);
      await srcRepo.dragTo(tgtRepo);

      await expect
        .poll(async () => (await page.locator(".side-tree .side-repo").allInnerTexts())[0])
        .toBe(initialRepos[1]);

      await page.reload();
      await expect(page.locator(".side-tree .side-repo")).toHaveCount(2);
      await expect
        .poll(async () => (await page.locator(".side-tree .side-repo").allInnerTexts())[0])
        .toBe(initialRepos[1]);

      // 2. Composer queue MUST stay empty (0 .queue-row) while working with empty queue;
      //    hold th1 deterministically in `working` state to avoid scheduler drain races.
      await page.getByText("Thread One", { exact: true }).first().click();
      await expect(page.locator(".queue-row")).toHaveCount(0);

      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      fakeLlm.enqueue({
        kind: "sse_text",
        chunks: ["Working..."],
        waitBeforeFinish: gate,
      });
      await daemon.rpcCall("thread.prompt", {
        threadId: th1.id,
        text: "Hold turn open",
        mode: "execute",
      });
      await expect(page.locator(".streaming-reply")).toBeVisible();
      await expect(page.locator(".queue-row")).toHaveCount(0);

      await daemon.rpcCall("desk.edit", {
        action: "queue",
        threadId: th1.id,
        id: "q_one",
        text: "Queued First",
      });
      await daemon.rpcCall("desk.edit", {
        action: "queue",
        threadId: th1.id,
        id: "q_two",
        text: "Queued Second",
      });
      await expect(page.locator(".queue-row")).toHaveCount(2);
      await expect(page.locator(".queue-row").first()).toContainText("Queued First");

      // A protected thread must not be counted as archived by a batch.
      await page.getByRole("button", { name: "Select multiple" }).click();
      await page.locator(".session-row").filter({ hasText:"Thread One" }).first().click();
      const batch=page.getByRole("region",{name:"Batch actions"});
      await batch.getByRole("button",{name:"Archive"}).click();
      await expect(page.getByText("0 succeeded. 1 failed and remain selected.")).toBeVisible();
      await expect(batch).toContainText("1 selected");
      await batch.getByRole("button",{name:"Cancel"}).click();
      await expect(page.locator(".queue-row")).toHaveCount(2);

      // Move second row up
      await page.locator(".queue-row").nth(1).getByRole("button", { name: "Move up" }).click();
      await expect(page.locator(".queue-row").first()).toContainText("Queued Second");

      // Clear queue
      await page.getByRole("button", { name: "Clear queue" }).click();
      await expect(page.locator(".queue-row")).toHaveCount(0);

      releaseGate?.();
      await expect(page.locator(".streaming-reply")).toHaveCount(0);

      // 3. ModelPicker saves custom preset
      await page.locator("button.agent-choice").click();
      await page.getByRole("button", { name: "+ Save" }).click();
      await page.getByPlaceholder("Preset name…").fill("QuickE2E");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByRole("button", { name: "QuickE2E", exact: true })).toBeVisible();
      await page.keyboard.press("Escape");

      // 4. Batch multi-select pin & archive
      await page.getByRole("button", { name: "Select multiple" }).click();
      await page.locator(".session-row").filter({ hasText: "Thread Two" }).first().click();
      await expect(page.getByText("1 selected")).toBeVisible();
      await page.getByRole("region", { name: "Batch actions" }).getByRole("button", { name: "Pin" }).click();
      await expect(page.locator(".rover-side").getByText("Pinned", { exact: true })).toBeVisible();

      await page.getByRole("button", { name: "Select multiple" }).click();
      await page.locator(".session-row").filter({ hasText: "Thread Two" }).first().click();
      await page.getByRole("region", { name: "Batch actions" }).getByRole("button", { name: "Archive" }).click();
      await expect(page.getByRole("region", { name: "Batch actions" })).toBeHidden();

      errors.assertClean();
    } finally {
      releaseGate?.();
      await fakeLlm.close();
      await daemon.cleanup(testInfo);
    }
  });

  test("30-turn long transcript activates virtualization, keeps scroll steady, and Cmd+F jumps to Turn 1", async ({
    page,
  }, testInfo) => {
    const daemon = await startIsolatedProverd();
    const fakeLlm = await startFakeLlmServer();
    const errors = attachBrowserErrorCollector(page);
    let releaseGate: (() => void) | undefined;

    try {
      const repo = await createTempGitRepo(daemon.home, "virt-repo");
      await daemon.rpcCall("repo.add", { path: repo.path });
      const { worktrees } = await daemon.rpcCall<{
        worktrees: Array<{ id: string; path: string }>;
      }>("worktree.list");
      const wt = worktrees[0];

      const { profile } = await daemon.rpcCall<{ profile: { id: string } }>(
        "provider.upsertProfile",
        {
          name: "Virt Fake LLM",
          protocol: "openai_compat",
          baseUrl: fakeLlm.baseUrl,
          apiKey: "fake-key",
          model: "fake-model",
        },
      );

      const { thread } = await daemon.rpcCall<{ thread: { id: string } }>("thread.create", {
        worktreeId: wt.id,
        provider: "api",
        profileId: profile.id,
        model: "fake-model",
        title: "Long Virtual Thread",
        policy: "turbo",
      });

      // Seed 28 turns with WILDLY MIXED heights (alternating short 1-line turns and tall
      // 20-paragraph turns) so the 220px estimate is intentionally off by +400px / -120px
      // on every turn boundary — verifying DOM anchor preservation produces ZERO jumps!
      for (let i = 1; i <= 28; i += 1) {
        const marker = i === 1 ? "TURN_ONE_UNIQUE_MARKER" : `Turn number ${i}`;
        const body =
          i % 2 === 0
            ? Array.from(
                { length: 14 },
                (_, lineIdx) => `${marker} tall paragraph ${lineIdx + 1}: mixed-height anchor test.`,
              ).join("\n\n")
            : `${marker} short reply.`;
        fakeLlm.enqueue({ kind: "sse_text", chunks: [body] });
        await daemon.rpcCall("thread.prompt", {
          threadId: thread.id,
          text: i === 1 ? "Prompt one" : `Prompt ${i}`,
          mode: "execute",
        });
        await expect
          .poll(
            async () => {
              const got = await daemon.rpcCall<{ thread: { status: string; turnCount: number } }>(
                "thread.get",
                { threadId: thread.id },
              );
              return got.thread.status === "idle" && got.thread.turnCount >= i;
            },
            { timeout: 10_000 },
          )
          .toBe(true);
      }

      await seedLiveConnection(page, {
        localHttpUrl: daemon.runtime.localHttpUrl,
        authToken: daemon.token,
        locale: "en",
      });
      await page.goto(web.url);
      await page.getByText("Long Virtual Thread", { exact: true }).first().click();

      const scroller = page.locator(".thread-events");
      await expect(scroller).toHaveAttribute("data-virtualized", "true");
      const renderedTurns = Number(await scroller.getAttribute("data-rendered-turns"));
      const totalTurns = Number(await scroller.getAttribute("data-total-turns"));
      expect(totalTurns).toBeGreaterThan(24);
      expect(renderedTurns).toBeLessThan(totalTurns);

      // Should mount cleanly pinned at the bottom without mounting turn 1
      await expect
        .poll(async () =>
          scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
        )
        .toBeLessThan(12);

      // Scroll smoothly UPWARD across many mixed-height virtualized turn boundaries.
      // Every single wheel step of -160px MUST move the visible anchor turn DOWN by ~160px
      // (zero backward snap and zero +400px jump when newly mounted turns replace spacers!).
      const box = (await scroller.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      const seenTurns = new Set<string>();
      for (let step = 0; step < 22; step += 1) {
        const before = await scroller.evaluate((el) => {
          const viewTop = el.getBoundingClientRect().top;
          const nodes = Array.from(el.querySelectorAll<HTMLElement>("[data-turn-key]"));
          const anchor = nodes.find((n) => n.getBoundingClientRect().bottom > viewTop + 4);
          return {
            scrollTop: el.scrollTop,
            anchorKey: anchor?.dataset.turnKey ?? null,
            anchorTop: anchor ? anchor.getBoundingClientRect().top - viewTop : null,
          };
        });
        if (before.anchorKey) seenTurns.add(before.anchorKey);
        if (before.scrollTop <= 2) break;

        await page.mouse.wheel(0, -160);
        // Wait 2 animation frames so virtualizer window shift + useLayoutEffect anchor run
        await scroller.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            ),
        );

        if (before.anchorKey && before.anchorTop !== null) {
          const after = await scroller.evaluate((el, key) => {
            const viewTop = el.getBoundingClientRect().top;
            const node = el.querySelector<HTMLElement>(`[data-turn-key="${key}"]`);
            return {
              scrollTop: el.scrollTop,
              anchorTop: node ? node.getBoundingClientRect().top - viewTop : null,
            };
          }, before.anchorKey);

          if (after.anchorTop !== null && before.scrollTop > 160) {
            const visualShift = after.anchorTop - before.anchorTop;
            // Scrolling up by 160px must move content down smoothly (~+160px), NEVER jump!
            expect(visualShift).toBeGreaterThan(100);
            expect(visualShift).toBeLessThan(220);
          }
        }
      }
      // Confirm we actually traversed multiple unmounted historical turns smoothly
      expect(seenTurns.size).toBeGreaterThanOrEqual(4);

      // Cmd+F (Control+F on Linux) should force-mount and jump straight to Turn 1
      await page.keyboard.press("Control+f");
      await page
        .getByRole("search", { name: "Find in conversation" })
        .getByRole("searchbox")
        .fill("TURN_ONE_UNIQUE_MARKER");
      await expect(scroller).toContainText("TURN_ONE_UNIQUE_MARKER");

      errors.assertClean();
    } finally {
      releaseGate?.();
      await fakeLlm.close();
      await daemon.cleanup(testInfo);
    }
  });

  test("Bot Home view opens for Scout and loopback HMAC webhook enforces signature", async ({
    page,
  }, testInfo) => {
    const daemon = await startIsolatedProverd();
    const fakeLlm = await startFakeLlmServer();
    const errors = attachBrowserErrorCollector(page);
    let releaseGate: (() => void) | undefined;

    try {
      const repo = await createTempGitRepo(daemon.home, "bot-repo");
      await daemon.rpcCall("repo.add", { path: repo.path });
      const { worktrees } = await daemon.rpcCall<{
        worktrees: Array<{ id: string; repoId: string }>;
      }>("worktree.list");
      const wt = worktrees[0];

      const { profile } = await daemon.rpcCall<{ profile: { id: string } }>(
        "provider.upsertProfile",
        {
          name: "Bot Fake LLM",
          protocol: "openai_compat",
          baseUrl: fakeLlm.baseUrl,
          apiKey: "fake-key",
          model: "fake-model",
        },
      );

      const { bot } = await daemon.rpcCall<{ bot: { id: string } }>("bot.upsert", {
        name: "Scout",
        description: "Triage bot",
        repoId: wt.repoId,
        provider: "api",
        profileId: profile.id,
        model: "fake-model",
        policy: "turbo",
      });

      const { trigger } = await daemon.rpcCall<{ trigger: { id: string } }>(
        "automation.upsertTrigger",
        {
          id: "trg_e2e_hook",
          ownerId: bot.id,
          name: "Local CI Hook",
          triggerKind: "webhook",
          scheduleOrPattern: "local",
          prompt: "Inspect webhook failure",
          enabled: true,
        },
      );

      const { config } = await daemon.rpcCall<{
        config: { url: string; secret?: string; headerName: string };
      }>("bot.webhookConfig", { triggerId: trigger.id, action: "rotate" });
      expect(config.secret).toBeTruthy();

      // Bad signature -> 401
      const body = JSON.stringify({ event: "ci_failed", run: 77 });
      const badResp = await fetch(config.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [config.headerName]: "sha256=deadbeef",
        },
        body,
      });
      expect(badResp.status).toBe(401);

      // Valid HMAC signature -> 202 Accepted (emit a long reply so BotHomeView timeline overflows & scrolls)
      fakeLlm.enqueue({
        kind: "sse_text",
        chunks: [
          "Webhook received and analyzed.\n\n" +
            Array.from({ length: 30 }, (_, i) => `Bot Home line ${i + 1}: scrollability check.`).join(
              "\n\n",
            ),
        ],
      });
      const goodSig =
        "sha256=" + createHmac("sha256", config.secret!).update(body).digest("hex");
      const okResp = await fetch(config.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [config.headerName]: goodSig,
        },
        body,
      });
      expect(okResp.status).toBe(202);

      // UI opens dedicated Bot Home view
      await seedLiveConnection(page, {
        localHttpUrl: daemon.runtime.localHttpUrl,
        authToken: daemon.token,
        locale: "en",
      });
      await page.goto(web.url);
      await page.getByTestId("nav-automations").click();
      await page.getByTestId("automations-subtab-bots").click();
      await page.getByRole("button", { name: "Open Home" }).click();
      await expect(page.getByTestId("bot-home-view")).toBeVisible();
      await expect(page.getByTestId("bot-home-view")).toContainText("Scout");
      await expect(page.getByTestId("bot-home-view")).toContainText("Local CI Hook");

      // BotHomeView's embedded EventTimeline must be properly constrained and scrollable (not clipped)
      const botScroller = page.getByTestId("bot-home-view").locator(".thread-events");
      await expect(botScroller).toBeVisible();
      await expect
        .poll(async () =>
          botScroller.evaluate((el) => el.clientHeight > 100 && el.scrollHeight > el.clientHeight + 80),
        )
        .toBe(true);
      const botBox = (await botScroller.boundingBox())!;
      await page.mouse.move(botBox.x + botBox.width / 2, botBox.y + botBox.height / 2);
      await page.mouse.wheel(0, -300);
      await expect
        .poll(async () =>
          botScroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
        )
        .toBeGreaterThan(60);

      errors.assertClean();
    } finally {
      releaseGate?.();
      await fakeLlm.close();
      await daemon.cleanup(testInfo);
    }
  });
});
