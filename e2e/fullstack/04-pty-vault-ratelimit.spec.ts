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

test.describe("04 · Built-in PTY Terminal, AI Vault FTS5 Search & HTTP 429 Passive Rate Limit", () => {
  let web: WebPreviewHandle;

  test.beforeAll(async () => {
    web = await startWebPreview();
  });

  test.afterAll(async () => {
    await web.close();
  });

  test("runs command in PTY terminal, finds historical thread via Cmd/Ctrl+K AI Vault FTS5, and handles HTTP 429 Retry-After without retry loops", async ({
    page,
  }, testInfo) => {
    const daemon = await startIsolatedProverd();
    const fakeLlm = await startFakeLlmServer();
    const errors = attachBrowserErrorCollector(page);

    try {
      const repo = await createTempGitRepo(daemon.home, "pty-vault-repo");
      await daemon.rpcCall("repo.add", { path: repo.path });
      const { worktrees } = await daemon.rpcCall<{
        worktrees: Array<{ id: string }>;
      }>("worktree.list");
      const mainWt = worktrees[0];

      const { profile } = await daemon.rpcCall<{ profile: { id: string } }>(
        "provider.upsertProfile",
        {
          name: "Local Fake RateLimit LLM",
          protocol: "openai_compat",
          baseUrl: fakeLlm.baseUrl,
          apiKey: "fake-rl-key",
          model: "fake-e2e-model",
        },
      );

      // Seed a historical thread with a unique searchable keyword for AI Vault FTS5
      const { thread: vaultThread } = await daemon.rpcCall<{
        thread: { id: string; title: string };
      }>("thread.create", {
        worktreeId: mainWt.id,
        provider: "api",
        profileId: profile.id,
        model: "fake-e2e-model",
        title: "Vault Archive Session",
        policy: "auto",
      });

      const uniqueVaultKeyword = "QUANTUM_PRISM_VAULT_9472";
      fakeLlm.enqueue({
        kind: "sse_text",
        chunks: [`Recorded architectural note: ${uniqueVaultKeyword} is verified.`],
      });
      await daemon.rpcCall("thread.prompt", {
        threadId: vaultThread.id,
        text: `Remember keyword ${uniqueVaultKeyword}`,
        mode: "execute",
      });
      await expect
        .poll(async () => {
          const detail = await daemon.rpcCall<{ thread: { status: string } }>("thread.get", {
            threadId: vaultThread.id,
          });
          return detail.thread.status;
        })
        .toBe("idle");

      // Ensure FTS5 index is up to date (deterministic, zero blind sleep)
      await daemon.rpcCall("vault.reindex", { force: true, deadlineMs: 5000 });

      // Create a second active thread for PTY + 429 testing
      await daemon.rpcCall("thread.create", {
        worktreeId: mainWt.id,
        provider: "api",
        profileId: profile.id,
        model: "fake-e2e-model",
        title: "PTY & RateLimit Session",
        policy: "auto",
      });

      await seedLiveConnection(page, {
        localHttpUrl: daemon.runtime.localHttpUrl,
        authToken: daemon.token,
        locale: "en",
      });
      await page.goto(`${web.url}/?token=${encodeURIComponent(daemon.token)}`);

      await page.getByText("PTY & RateLimit Session", { exact: true }).first().click();

      // =========================================================================
      // 1. Built-in PTY Terminal: run deterministic echo and assert rendered output
      // =========================================================================
      await page.keyboard.press("Control+Backquote");
      const newShellBtn = page.getByRole("button", { name: "New Shell", exact: true });
      if (await newShellBtn.isVisible({ timeout: 2_000 }).catch(() => false)) {
        await newShellBtn.click();
      }

      const xtermInput = page.locator(".xterm-helper-textarea").first();
      await expect(xtermInput).toBeVisible();
      await expect
        .poll(async () => xtermInput.evaluate((el) => (el as HTMLTextAreaElement).readOnly))
        .toBe(false);
      await xtermInput.focus();
      await page.keyboard.type("echo PRISM_E2E_PTY_OK");
      await page.keyboard.press("Enter");

      await expect(
        page.locator(".xterm-rows").filter({ hasText: "PRISM_E2E_PTY_OK" }).first(),
      ).toBeVisible();

      // Close terminal drawer so focus returns cleanly to main workspace shortcuts
      await page.keyboard.press("Control+Backquote");

      // =========================================================================
      // 2. Cmd/Ctrl+K -> AI Vault (FTS5) search -> jump to historical thread
      // =========================================================================
      await page.keyboard.press("Control+k");
      const palette = page.locator("dialog[open]");
      await expect(palette).toBeVisible();
      await palette.getByText(/AI Vault Full-Text Search/i).first().click();

      const vaultDialog = page.locator("dialog[open]");
      await expect(vaultDialog).toBeVisible();
      const searchBox = vaultDialog.getByPlaceholder(/Search threads, memories/i);
      await expect(searchBox).toBeVisible();
      await searchBox.fill(uniqueVaultKeyword);

      const hitButton = vaultDialog
        .getByRole("button")
        .filter({ hasText: "Vault Archive Session" })
        .first();
      await expect(hitButton).toBeVisible();
      await hitButton.click();

      // Assert navigation jumped to Vault Archive Session and displays its content
      await expect(vaultDialog).toBeHidden();
      await expect(
        page.locator("header.thread-head").getByRole("heading", { name: "Vault Archive Session" }),
      ).toBeVisible();
      await expect(page.getByText(new RegExp(uniqueVaultKeyword)).first()).toBeVisible();

      // =========================================================================
      // 3. HTTP 429 with Retry-After header -> passive alert & ZERO infinite retries
      // =========================================================================
      await page.getByText("PTY & RateLimit Session", { exact: true }).first().click();

      fakeLlm.resetRequests();
      fakeLlm.setHandler(() => ({
        kind: "rate_limit_429",
        retryAfterSec: 45,
        message: "Synthetic upstream 429 Too Many Requests",
      }));

      const box = page.locator(".prompt-box [role=textbox]");
      await expect(box).toBeVisible();
      await box.click();
      await box.fill("Trigger deterministic HTTP 429 rate limit");
      await box.press("Enter");

      // Assert UI renders passive 429 Quota Exhausted banner with retry-after hint
      await expect(page.getByText("Provider Quota Exhausted (HTTP 429)")).toBeVisible();
      await expect(page.getByText(/retry-after:\s*45s/i)).toBeVisible();

      // Verify daemon passively recorded cooldown state and did NOT enter a background retry loop
      expect(fakeLlm.requests.length).toBe(1);
      const rlStatus = await daemon.rpcCall<{
        entries?: Array<{ targetId?: string; status?: string; cooldownSec?: number }>;
      }>("rateLimit.status");
      expect(JSON.stringify(rlStatus)).toContain("45");

      // Confirm request count stays strictly 1 across subsequent event-loop ticks / heartbeat window
      await expect
        .poll(
          async () => {
            await daemon.rpcCall("node.telemetry");
            return fakeLlm.requests.length;
          },
          { intervals: [200, 400, 600], timeout: 1_800 },
        )
        .toBe(1);

      errors.assertClean();
    } finally {
      await fakeLlm.close();
      await daemon.cleanup(testInfo);
    }
  });
});
