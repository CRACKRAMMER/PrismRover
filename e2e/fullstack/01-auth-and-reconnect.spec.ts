import { expect, test } from "@playwright/test";
import { startFakeLlmServer } from "../fixtures/fakeLlmServer";
import { createTempGitRepo } from "../fixtures/gitRepo";
import { startIsolatedProverd, type IsolatedProverd } from "../fixtures/proverd";
import {
  attachBrowserErrorCollector,
  seedLiveConnection,
  startWebPreview,
  type WebPreviewHandle,
} from "../fixtures/webServer";

test.describe("01 · Auth rejection, first-launch pairing & reconnect recovery", () => {
  let web: WebPreviewHandle;

  test.beforeAll(async () => {
    web = await startWebPreview();
  });

  test.afterAll(async () => {
    await web.close();
  });

  test("rejects invalid token, pairs cleanly with valid token, and auto-reconnects after daemon restart", async ({
    browser,
  }, testInfo) => {
    const daemon: IsolatedProverd = await startIsolatedProverd();
    const llm = await startFakeLlmServer();
    try {
      const repo = await createTempGitRepo(daemon.home, "auth-secret-repo");

      // --- Phase 1: Unauthorized connection must be rejected & cannot read daemon state ---
      // Seed a repo first via authenticated RPC to prove unauthorized clients cannot see it.
      const added = await daemon.rpcCall<{ repository: { id: string; name: string } }>(
        "repo.add",
        { path: repo.path },
      );
      expect(added.repository.name).toBe("auth-secret-repo");

      const badToken = "wrong-token-do-not-authorize";
      const authCheckResp = await fetch(
        `${daemon.runtime.localHttpUrl}/api/auth/check?token=${encodeURIComponent(badToken)}`,
      );
      expect(authCheckResp.status).toBe(401);

      // Direct WebSocket upgrade with wrong token must fail before opening.
      const wsRejected = await new Promise<boolean>((resolve) => {
        const badWsUrl = new URL(daemon.runtime.localWsUrl);
        badWsUrl.searchParams.set("token", badToken);
        const ws = new WebSocket(badWsUrl);
        ws.addEventListener("open", () => {
          ws.close();
          resolve(false);
        });
        ws.addEventListener("error", () => resolve(true));
        ws.addEventListener("close", () => resolve(true));
      });
      expect(wsRejected, "WebSocket with invalid token must be rejected").toBe(true);

      const unauthCtx = await browser.newContext({ viewport: { width: 1366, height: 860 } });
      const unauthPage = await unauthCtx.newPage();
      const unauthErrors = attachBrowserErrorCollector(unauthPage);
      await seedLiveConnection(unauthPage, {
        localHttpUrl: daemon.runtime.localHttpUrl,
        authToken: badToken,
        locale: "en",
      });
      await unauthPage.goto(`${web.url}/?token=${encodeURIComponent(badToken)}`);

      // Explicit unauthorized notice is surfaced and persisted repo is never exposed.
      await expect(
        unauthPage.locator('[role="status"]').filter({ hasText: /Unauthorized/i }),
      ).toBeVisible();
      await expect(unauthPage.getByText("auth-secret-repo")).toHaveCount(0);
      unauthErrors.assertClean([
        /WebSocket connection to .* failed/i,
        /401 \(Unauthorized\)/i,
        /Failed to load resource: the server responded with a status of 401/i,
      ]);
      await unauthCtx.close();

      // Remove seeded repo so we can verify pristine Onboarding on first valid pairing.
      await daemon.rpcCall("repo.remove", { id: added.repository.id });

      // A pristine runner has no CLI agents. Supply an explicit offline provider
      // so the editable starter is a real prerequisite on every machine.
      await daemon.rpcCall("provider.upsertProfile", {
        name: "Offline onboarding",
        protocol: "openai_compat",
        baseUrl: llm.baseUrl,
        apiKey: "fake-local-key",
        model: "fake-e2e-model",
      });

      // --- Phase 2: Valid token pairing, Onboarding & main workbench with zero console/pageerror ---
      const ctx = await browser.newContext({ viewport: { width: 1366, height: 860 } });
      const page = await ctx.newPage();
      const errors = attachBrowserErrorCollector(page);
      await seedLiveConnection(page, {
        localHttpUrl: daemon.runtime.localHttpUrl,
        authToken: daemon.token,
        locale: "en",
      });
      await page.goto(`${web.url}/?token=${encodeURIComponent(daemon.token)}`);

      // Pairing token must be scrubbed from browser address bar immediately.
      await expect
        .poll(() => new URL(page.url()).searchParams.has("token"))
        .toBe(false);

      // Onboarding view loads cleanly on an empty workspace.
      await expect(page.getByRole("heading", { name: /Welcome to/i })).toBeVisible();

      // Open the temp Git repo right through Onboarding UI into the main workbench.
      await page.locator("#local-repo-path").fill(repo.path);
      await page.getByRole("button", { name: "Open Folder", exact: true }).click();
      await expect(page.getByText("auth-secret-repo").first()).toBeVisible();
      await expect(page.locator(".prompt-box [role=textbox]")).toBeVisible();

      expect(await daemon.rpcCall("thread.list")).toMatchObject({ threads: [] });
      expect(llm.requests).toHaveLength(0);

      // Strictly zero console errors and zero page errors during clean boot & onboarding.
      errors.assertClean();

      // Create a persisted thread to verify survival across daemon restart.
      const { worktrees } = await daemon.rpcCall<{ worktrees: Array<{ id: string }> }>(
        "worktree.list",
      );
      expect(worktrees.length).toBeGreaterThan(0);
      const created = await daemon.rpcCall<{ thread: { id: string; title: string } }>(
        "thread.create",
        {
          worktreeId: worktrees[0].id,
          provider: "api",
          title: "Persisted Reconnect Session",
          policy: "auto",
        },
      );
      expect(created.thread.title).toBe("Persisted Reconnect Session");
      await expect(page.getByText("Persisted Reconnect Session").first()).toBeVisible();

      // --- Phase 3: Stop & restart proverd (same temp data_dir & port) -> auto-reconnect ---
      await daemon.restart();

      // Create another persisted thread on the restarted daemon to confirm live resync
      // without reloading the browser tab.
      await daemon.rpcCall("thread.create", {
        worktreeId: worktrees[0].id,
        provider: "api",
        title: "Post Restart Synced Session",
        policy: "auto",
      });

      await expect(page.getByText("Persisted Reconnect Session").first()).toBeVisible();
      await expect(page.getByText("Post Restart Synced Session").first()).toBeVisible({
        timeout: 20_000,
      });

      // Zero pageerrors even across daemon restart; only transient WS reconnect errors allowed.
      errors.assertClean([
        /WebSocket connection to .* failed/i,
        /ERR_CONNECTION_REFUSED/i,
        /Failed to fetch/i,
      ]);
      await ctx.close();
    } finally {
      await llm.close();
      await daemon.cleanup(testInfo);
    }
  });
});
