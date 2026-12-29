import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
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

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

test.describe("02 · Repo -> Isolated Worktree -> Diff Inline Comment -> Fail-Closed Cleanup", () => {
  let web: WebPreviewHandle;

  test.beforeAll(async () => {
    web = await startWebPreview();
  });

  test.afterAll(async () => {
    await web.close();
  });

  test("creates isolated worktree, reviews diff with inline comment, enforces fail-closed dirty cleanup, then cleans up safely", async ({
    page,
  }, testInfo) => {
    const daemon = await startIsolatedProverd();
    const fakeLlm = await startFakeLlmServer();
    const errors = attachBrowserErrorCollector(page);

    try {
      const repo = await createTempGitRepo(daemon.home, "wt-journey-repo");
      const { profile } = await daemon.rpcCall<{ profile: { id: string } }>(
        "provider.upsertProfile",
        {
          name: "E2E Diff Agent",
          protocol: "openai_compat",
          baseUrl: fakeLlm.baseUrl,
          apiKey: "fake-diff-key",
          model: "fake-e2e-model",
        },
      );

      await seedLiveConnection(page, {
        localHttpUrl: daemon.runtime.localHttpUrl,
        authToken: daemon.token,
        locale: "en",
      });
      await page.goto(web.url);

      // 1. Add isolated temp Git repository via Onboarding UI
      await expect(page.getByRole("heading", { name: /Welcome to/i })).toBeVisible();
      await page.locator("#local-repo-path").fill(repo.path);
      await page.getByRole("button", { name: "Open Folder", exact: true }).click();
      await expect(page.getByText("wt-journey-repo").first()).toBeVisible();

      // 2. Create isolated Git worktree via UI (Command Palette -> New Worktree)
      await page.keyboard.press("Control+k");
      const palette = page.locator("dialog[open]");
      await expect(palette).toBeVisible();
      await palette.getByText("New Worktree").first().click();

      const wtModal = page.locator("dialog[open]");
      await expect(wtModal.getByLabel("New Branch")).toBeVisible();
      await wtModal.getByLabel("New Branch").fill("wt/e2e-isolated");
      await wtModal.getByRole("button", { name: "Create", exact: true }).click();
      await expect(wtModal).toBeHidden();

      // Verify branch and filesystem path isolation
      const { worktrees } = await daemon.rpcCall<{
        worktrees: Array<{ id: string; repoId: string; branch: string; path: string; isMain: boolean }>;
      }>("worktree.list");
      const isolatedWt = worktrees.find((w) => w.branch === "wt/e2e-isolated");
      expect(isolatedWt, "isolated worktree wt/e2e-isolated should exist").toBeTruthy();
      expect(isolatedWt!.isMain).toBe(false);
      expect(isolatedWt!.path).not.toBe(repo.path);

      // Attach an API thread to the isolated worktree so Diff inline comments can be sent to Agent
      const { thread } = await daemon.rpcCall<{ thread: { id: string; title: string } }>(
        "thread.create",
        {
          worktreeId: isolatedWt!.id,
          provider: "api",
          profileId: profile.id,
          model: "fake-e2e-model",
          title: "Diff Review Session",
          policy: "auto",
        },
      );
      await expect(page.getByText("Diff Review Session").first()).toBeVisible();
      await page.getByText("Diff Review Session").first().click();

      // 3. Mutate a file inside the isolated worktree (leaving main checkout completely clean)
      const mutatedContent = [
        "export function greet(name: string): string {",
        "  return `Hello, ${name}!`;",
        "}",
        "",
        "export const VERSION = '2.0.0-e2e-diff';",
        "",
      ].join("\n");
      await writeFile(join(isolatedWt!.path, "src/app.ts"), mutatedContent, "utf8");
      expect(repo.statusPorcelain(repo.path)).toBe("");

      // Open Diff Reviewer pane and verify diff renders
      await page.getByRole("button", { name: /^Diff/ }).first().click();
      await expect(page.getByText("src/app.ts").first()).toBeVisible();
      const addedLineBtn = page
        .getByRole("button")
        .filter({ hasText: "2.0.0-e2e-diff" })
        .first();
      await expect(addedLineBtn).toBeVisible();

      // 4. Add line-level Inline Comment -> Queue -> Send Batch to Agent
      fakeLlm.enqueue({
        kind: "sse_text",
        chunks: ["INLINE_COMMENT_RECEIVED: ", "Will rename VERSION constant."],
      });

      await addedLineBtn.click();
      const commentBox = page.getByPlaceholder(/Describe the fix for this line/i);
      await expect(commentBox).toBeVisible();
      await commentBox.fill("Please rename VERSION to RELEASE_TAG");
      await page.getByRole("button", { name: "Queue for Batch", exact: true }).click();
      await expect(page.getByTestId("inline-queue").getByText("1 comment", { exact: true })).toBeVisible();

      await page.getByRole("button", { name: "Send batch", exact: true }).click();
      await expect(
        page.getByText("INLINE_COMMENT_RECEIVED: Will rename VERSION constant."),
      ).toBeVisible();
      // Confirm Fake LLM received the inline comment payload
      expect(
        JSON.stringify(fakeLlm.requests.at(-1)?.body ?? {}),
      ).toContain("Please rename VERSION to RELEASE_TAG");

      // 5. Fail-Closed Cleanup Protection on Dirty Worktree
      // Unacknowledged removal of dirty worktree must be rejected by daemon (never silently deleted).
      const {reports} = await daemon.rpcCall<{reports:{entries:{worktreeId:string;revision:string}[]}[]}>(
        "worktree.spaceAnalysis", {repoId:isolatedWt!.repoId}
      );
      const expectedRevision = reports.flatMap(r=>r.entries).find(e=>e.worktreeId===isolatedWt!.id)?.revision;
      expect(expectedRevision).toBeTruthy();
      await expect(
        daemon.rpcCall("worktree.cleanupExecute", {
          expectedRevision,
          worktreeId: isolatedWt!.id,
          mode: "remove_worktree",
          acknowledgedHolds: [],
        }),
      ).rejects.toThrow(/hold|dirty|uncommitted|acknowledge|blocked|持锁/i);
      expect(await pathExists(isolatedWt!.path)).toBe(true);

      // Open Space Analysis & Safe Cleanup modal via Cmd/Ctrl+K and verify dirty hold is surfaced
      await page.keyboard.press("Control+k");
      await page
        .locator("dialog[open]")
        .getByText(/Worktree Disk Space & Safe Cleanup/i)
        .first()
        .click();

      const cleanupDialog = page.locator("dialog[open]");
      await expect(cleanupDialog).toBeVisible();
      await expect(cleanupDialog.getByText("wt/e2e-isolated")).toBeVisible();
      // Dirty working tree warning hold must be shown (cannot silently delete without acknowledgement)
      await expect(cleanupDialog.getByText(/未提交修改|dirty/i).first()).toBeVisible();

      // Close modal, commit changes in the isolated worktree so dirty hold clears cleanly
      await page.keyboard.press("Escape");
      repo.git(["add", "src/app.ts"], isolatedWt!.path);
      repo.git(["commit", "-q", "-m", "feat: update version in isolated worktree"], isolatedWt!.path);
      expect(repo.statusPorcelain(isolatedWt!.path)).toBe("");

      // Reopen cleanup modal: dirty hold is gone; explicitly acknowledge unmerged branch hold & remove
      await page.keyboard.press("Control+k");
      await page
        .locator("dialog[open]")
        .getByText(/Worktree Disk Space & Safe Cleanup/i)
        .first()
        .click();
      const cleanupDialog2 = page.locator("dialog[open]");
      await expect(
        cleanupDialog2.getByText("wt/e2e-isolated", { exact: true }).first(),
      ).toBeVisible();
      await expect(cleanupDialog2.getByText(/未提交修改/)).toHaveCount(0);

      const removeBtn = cleanupDialog2
        .getByRole("button", { name: /Acknowledge & remove|Remove worktree/i })
        .first();
      await expect(removeBtn).toBeVisible();
      await removeBtn.click();
      expect(await pathExists(isolatedWt!.path)).toBe(true);
      await cleanupDialog2.getByRole("button",{name:"Confirm removal",exact:true}).click();

      // Verify worktree was removed from both daemon and filesystem
      await expect
        .poll(async () => {
          const list = await daemon.rpcCall<{
            worktrees: Array<{ id: string; branch: string }>;
          }>("worktree.list");
          return list.worktrees.some((w) => w.id === isolatedWt!.id);
        })
        .toBe(false);
      await expect.poll(() => pathExists(isolatedWt!.path)).toBe(false);

      // Thread reference cleanup check: keep variable used cleanly
      expect(thread.id).toBeTruthy();
      errors.assertClean();
    } finally {
      await fakeLlm.close();
      await daemon.cleanup(testInfo);
    }
  });
});
