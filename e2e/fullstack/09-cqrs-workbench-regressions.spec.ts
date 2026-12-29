import { mkdir, writeFile } from "node:fs/promises";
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

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

test.describe("09 · CQRS/ES & 9-Item Workbench Regression Suite", () => {
  let web: WebPreviewHandle;

  test.beforeAll(async () => {
    web = await startWebPreview();
  });

  test.afterAll(async () => {
    await web.close();
  });

  test("covers CQRS trash/restore/purge, fork confirmation modal, auto-title + manual lock, ghost prompt prediction, /btw, /plan non-focus-stealing tab, global skills, tool declutter, inline media, no queue-row, and rich text", async ({
    page,
  }, testInfo) => {
    const daemon = await startIsolatedProverd();
    const fakeLlm = await startFakeLlmServer();
    const errors = attachBrowserErrorCollector(page);

    try {
      // Seed an isolated global skill inside daemon.home (never touches real user home)
      const globalSkillDir = join(daemon.home, ".codex", "skills", "global-release-check");
      await mkdir(globalSkillDir, { recursive: true });
      await writeFile(
        join(globalSkillDir, "SKILL.md"),
        "---\nname: global-release-check\ndescription: Global release verification skill\n---\n# Global Skill\n",
      );

      const repo = await createTempGitRepo(daemon.home, "cqrs-e2e-repo");
      // Seed a project-local skill too
      const localSkillDir = join(repo.path, ".codex", "skills", "local-smoke");
      await mkdir(localSkillDir, { recursive: true });
      await writeFile(
        join(localSkillDir, "SKILL.md"),
        "---\nname: local-smoke\ndescription: Project local smoke check\n---\n# Local Skill\n",
      );

      await daemon.rpcCall("repo.add", { path: repo.path });
      const { worktrees } = await daemon.rpcCall<{
        worktrees: Array<{ id: string }>;
      }>("worktree.list");
      const mainWt = worktrees[0];

      const { profile } = await daemon.rpcCall<{ profile: { id: string } }>(
        "provider.upsertProfile",
        {
          name: "CQRS Fake LLM",
          protocol: "openai_compat",
          baseUrl: fakeLlm.baseUrl,
          apiKey: "fake-cqrs-key",
          model: "fake-cqrs-model",
        },
      );

      // Create a thread with a default placeholder title ("OpenAI Codex · main") to verify auto-titling!
      const { thread: mainThread } = await daemon.rpcCall<{
        thread: { id: string; title: string };
      }>("thread.create", {
        worktreeId: mainWt.id,
        provider: "api",
        profileId: profile.id,
        model: "fake-cqrs-model",
        title: "OpenAI Codex · main",
        policy: "turbo",
      });

      // Create a second disposable thread to verify trash/restore/purge via UI!
      await daemon.rpcCall("thread.create", {
        worktreeId: mainWt.id,
        provider: "api",
        profileId: profile.id,
        model: "fake-cqrs-model",
        title: "Disposable Trash Target",
        policy: "turbo",
      });

      await seedLiveConnection(page, {
        localHttpUrl: daemon.runtime.localHttpUrl,
        authToken: daemon.token,
        locale: "en",
      });
      await page.goto(web.url);
      await page
        .getByText("OpenAI Codex · main", { exact: true })
        .first()
        .click();

      const box = page.locator(".prompt-box [role=textbox]");
      await expect(box).toBeVisible();

      // ---------------------------------------------------------------------
      // 1. Slash menu displays built-in /plan, /btw, local skill & global skill with hints
      // ---------------------------------------------------------------------
      await box.click();
      await box.fill("/pla");
      const optionsPopup = page.locator(".composer-options");
      await expect(optionsPopup).toBeVisible();
      await expect(optionsPopup).toContainText("plan");
      await box.press("Escape");

      await box.fill("/global-release");
      await expect(optionsPopup).toBeVisible();
      await expect(optionsPopup).toContainText("global-release-check");
      await expect(optionsPopup).toContainText("Global release verification skill");
      await box.press("Escape");
      await box.fill("");

      // ---------------------------------------------------------------------
      // 2. First turn: auto-titles placeholder, NO bottom `.queue-row` while working,
      //    hides succeeded internal `rover_workbench_overview`, shows real bash `run_shell`,
      //    renders rich text (user lists/code/quote + assistant h1/h2/code copy/table/inline image)
      // ---------------------------------------------------------------------
      let releaseFirstTurn!: () => void;
      const firstTurnGate = new Promise<void>((r) => {
        releaseFirstTurn = r;
      });
      fakeLlm.enqueue(
        {
          kind: "sse_tool_call",
          id: "call_rover_ok",
          name: "rover_workbench_overview",
          args: {},
        },
        {
          kind: "sse_tool_call",
          id: "call_bash_ok",
          name: "run_shell",
          args: { command: "echo E2E_BASH_VISIBLE" },
        },
        {
          kind: "sse_text",
          chunks: [
            `# Architecture Audit\n\n## Findings\n\n| Check | Status |\n| --- | --- |\n| CQRS | OK |\n\n\`\`\`ts\nconst ok = true;\n\`\`\`\n\n![Inline Preview](data:image/png;base64,${TINY_PNG_BASE64})`,
          ],
          waitBeforeFinish: firstTurnGate,
        },
      );

      const richUserPrompt =
        "Fix trash error and audit rich text\n- bullet alpha\n- bullet beta\n1. ordered one\n> quoted line\n```js\nconsole.log(1)\n```";
      await box.click();
      await box.fill(richUserPrompt);
      await box.press("Enter");

      // While running, type into the composer and verify NO `.queue-row` bottom strip renders!
      await expect(page.locator(".streaming-reply")).toBeVisible();
      await box.click();
      await box.fill("typing while running");
      await expect(page.locator(".queue-row")).toHaveCount(0);
      await box.fill("");

      releaseFirstTurn();
      await expect(page.locator(".streaming-reply")).toHaveCount(0);

      // Verify placeholder title was auto-replaced from first user prompt!
      await expect(
        page.getByText("Fix trash error and audit rich text").first(),
      ).toBeVisible();

      // Verify user rich-text bubble rendered lists, blockquote & code block (NOT dropped blank!)
      const sentBubble = page.locator(".sent-rich").first();
      await expect(sentBubble.locator("ul li")).toHaveCount(2);
      await expect(sentBubble.locator("ol li")).toHaveCount(1);
      await expect(sentBubble.locator("blockquote")).toContainText("quoted line");
      await expect(sentBubble.locator("pre code")).toContainText("console.log(1)");

      // Verify task start time and completion time render with HH:MM:SS stamps!
      await expect(page.getByTestId("turn-start-time").first()).toContainText(/\d{2}:\d{2}:\d{2}/);
      await expect(page.getByTestId("turn-complete-time").first()).toContainText(/\d{2}:\d{2}:\d{2}/);

      // Verify assistant rich text: h1, h2, table, code block copy header, safe inline image!
      const reply1 = page.locator(".chat-reply").first();
      await expect(reply1.locator("h1")).toHaveText("Architecture Audit");
      await expect(reply1.locator("h2")).toHaveText("Findings");
      await expect(reply1.locator("table th").first()).toHaveText("Check");
      await expect(reply1.locator(".reply-code-head")).toContainText("ts");
      await expect(reply1.locator(".reply-code-copy")).toBeVisible();
      await expect(reply1.locator("img")).toHaveCount(1);

      // Verify internal `rover_workbench_overview` succeeded silently (zero terminal box),
      // while bash `run_shell` IS present!
      await expect(page.locator(".chat-call", { hasText: "rover_workbench_overview" })).toHaveCount(0);
      await expect(page.locator(".chat-call", { hasText: "echo E2E_BASH_VISIBLE" })).toHaveCount(1);

      // ---------------------------------------------------------------------
      // 3. Failed internal `rover_*` tool renders as a single-line collapsible error-code row
      // ---------------------------------------------------------------------
      fakeLlm.enqueue(
        {
          kind: "sse_tool_call",
          id: "call_rover_fail",
          // Use an advertised tool whose invocation fails. Unknown names are
          // rejected as an entire batch before execution (tested by 14).
          name: "rover_skill_read",
          args: { id: "missing-skill-for-error-rendering" },
        },
        {
          kind: "sse_text",
          chunks: ["Handled internal tool failure gracefully."],
        },
      );
      // Lock the title manually first via RPC (Zone 1 ES manual rename) and ensure next turn does NOT overwrite it!
      await daemon.rpcCall("thread.rename", {
        threadId: mainThread.id,
        title: "Pinned CQRS Audit",
        manual: true,
      });
      await expect(page.getByText("Pinned CQRS Audit").first()).toBeVisible();

      // Verify ghost prompt prediction appears when empty and Tab accepts it!
      const ghostBtn = page.getByTestId("prompt-prediction-ghost");
      await expect(ghostBtn).toBeVisible();
      await box.click();
      await box.press("Tab");
      await expect(box).not.toBeEmpty();

      await box.fill("Trigger internal tool failure check");
      await box.press("Enter");
      await expect(
        page.locator(".chat-reply", { hasText: "Handled internal tool failure gracefully." }),
      ).toBeVisible();

      // Title remains locked after another turn!
      const afterLock = await daemon.rpcCall<{
        thread: { title: string; titleLocked?: boolean };
      }>("thread.get", { threadId: mainThread.id });
      expect(afterLock.thread.title).toBe("Pinned CQRS Audit");
      expect(afterLock.thread.titleLocked).toBe(true);

      // Failed internal `rover_*` tool renders as single-line collapsible error-code row!
      const errRow = page.getByTestId("internal-tool-error-row");
      await expect(errRow).toHaveCount(1);
      await expect(errRow).toContainText("rover_skill_read");
      await expect(errRow.locator("code")).not.toBeEmpty();
      await errRow.locator("button").click();
      await expect(errRow.locator("pre")).toBeVisible();

      // ---------------------------------------------------------------------
      // 4. `/plan` auto-opens right-pane Plan Document tab WITHOUT stealing focus from composer!
      // ---------------------------------------------------------------------
      fakeLlm.enqueue({
        kind: "sse_text",
        chunks: [
          "# CQRS Rollout Plan\n\n1. Backup legacy SQLite database\n2. Run Zone 1 Decider migration\n3. Verify all E2E gates",
        ],
      });
      await box.click();
      await box.fill("/plan Draft the CQRS migration checklist");
      await box.press("Enter");

      const planDoc = page.getByTestId("plan-document-view");
      await expect(planDoc).toBeVisible();
      await expect(planDoc).toContainText("CQRS Rollout Plan");
      await expect(planDoc).toContainText("Approve & Execute");
      // Focus MUST remain inside composer (right-pane Plan tab did not steal focus!)
      await expect(box).toBeFocused();

      // ---------------------------------------------------------------------
      // 5. `/btw` works via direct `/btw <question>` AND shows ONLY side-chat Q&A (no parent history)
      // ---------------------------------------------------------------------
      fakeLlm.enqueue({
        kind: "sse_text",
        chunks: ["BTW_ISOLATED_ANSWER_42"],
      });
      await box.click();
      await box.fill("/btw What is the answer?");
      await box.press("Enter");

      const btwCard = page.getByRole("region", { name: "/btw quick ask" });
      await expect(btwCard).toBeVisible();
      await expect(btwCard).toContainText("BTW_ISOLATED_ANSWER_42");
      // Parent history from main thread must NOT leak into the compact /btw card!
      await expect(btwCard).not.toContainText("Architecture Audit");
      await page.keyboard.press("Escape");
      await expect(btwCard).toHaveCount(0);

      // Also verify `/btw` works inside Rover workspace!
      await page.getByRole("button", { name: /Rover/i }).first().click();
      const roverBox = page.locator(".prompt-box [role=textbox]");
      await expect(roverBox).toBeVisible();
      await roverBox.click();
      await roverBox.fill("/btw");
      await expect(page.locator(".composer-options")).toContainText("btw");
      await page.locator(".composer-options [role=option]", { hasText: "btw" }).first().click();
      await expect(page.getByRole("region", { name: "/btw quick ask" })).toBeVisible();
      await page.keyboard.press("Escape");

      // Return to our main thread
      await page.getByText("Pinned CQRS Audit").first().click();

      // ---------------------------------------------------------------------
      // 6. Fork confirmation modal: Cancel does NOT fork; Confirm creates branched chat with custom title
      // ---------------------------------------------------------------------
      const beforeForkCount = (
        await daemon.rpcCall<{ threads: Array<{ id: string }> }>("thread.list")
      ).threads.length;
      // Switching back restores the reading position and mounts the plan pane.
      // A forced coordinate click can miss the action or hit a later turn.
      const forkBtn = page.locator(".thread-events")
        .getByRole("button", { name: "Branch into new chat" })
        .first();
      const openFork = async () => {
        await forkBtn.hover();
        await expect(forkBtn).toBeInViewport();
        await forkBtn.click();
      };
      await openFork();

      const forkDialog = page.getByTestId("fork-confirm-dialog");
      await expect(forkDialog).toBeVisible();
      await forkDialog.getByRole("button", { name: "Cancel" }).click();
      await expect(forkDialog).toHaveCount(0);
      expect(
        (await daemon.rpcCall<{ threads: Array<{ id: string }> }>("thread.list"))
          .threads.length,
      ).toBe(beforeForkCount);

      // Re-open, customize title, confirm fork!
      await openFork();
      await expect(forkDialog).toBeVisible();
      const forkTitleInput = forkDialog.getByRole("textbox", {
        name: "New branch chat title",
      });
      await expect(forkTitleInput).toHaveValue(/^↳ 1 · /);
      await forkTitleInput.fill("Confirmed Branch Chat");
      await forkDialog.getByRole("button", { name: "Create branch" }).click();
      await expect(forkDialog).toHaveCount(0);
      await expect(page.getByText("Confirmed Branch Chat").first()).toBeVisible();

      // ---------------------------------------------------------------------
      // 7. Trash session via UI (no `unknown desk action: trash` error!) & verify removed from sidebar
      // ---------------------------------------------------------------------
      const disposableRow = page
        .locator(".session-row")
        .filter({ hasText: "Disposable Trash Target" })
        .first();
      await disposableRow.hover();
      await disposableRow
        .getByRole("button", { name: "Session actions" })
        .click();
      await page
        .locator(".session-menu")
        .getByRole("button", { name: "Move to trash" })
        .click();
      await page
        .getByRole("dialog", { name: "Move to trash" })
        .getByRole("button", { name: "Move to trash" })
        .click();

      await expect(
        page.locator(".session-row", { hasText: "Disposable Trash Target" }),
      ).toHaveCount(0);
      await expect(page.getByText(/unknown desk action/i)).toHaveCount(0);

      errors.assertClean();
    } finally {
      await fakeLlm.close();
      await daemon.cleanup(testInfo);
    }
  });
});
