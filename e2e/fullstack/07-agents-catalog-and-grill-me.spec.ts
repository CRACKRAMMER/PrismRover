import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { startFakeLlmServer } from "../fixtures/fakeLlmServer";
import { createTempGitRepo } from "../fixtures/gitRepo";
import { startIsolatedProverd } from "../fixtures/proverd";
import {
  attachBrowserErrorCollector,
  prepareFakeAcpBinary,
  seedLiveConnection,
  startWebPreview,
  type WebPreviewHandle,
} from "../fixtures/webServer";

test.describe("07 · Custom Agent CRUD, API Model Picker, Attachments, Token Meter & Grill-Me Interview", () => {
  let web: WebPreviewHandle;

  test.beforeAll(async () => {
    web = await startWebPreview();
  });

  test.afterAll(async () => {
    await web.close();
  });

  test("manages custom ACP agents, switches API profiles (api/<name>/<model>), verifies file attachments, token meter, structured prover-question cards, and turn diff layout toggle", async ({
    page,
  }, testInfo) => {
    const daemon = await startIsolatedProverd();
    const fakeLlm = await startFakeLlmServer();
    const errors = attachBrowserErrorCollector(page);

    try {
      const repo = await createTempGitRepo(daemon.home, "agents-grill-repo");
      await daemon.rpcCall("repo.add", { path: repo.path });
      const { worktrees } = await daemon.rpcCall<{
        worktrees: Array<{ id: string }>;
      }>("worktree.list");
      const mainWt = worktrees[0];

      const fakeAcpBin = await prepareFakeAcpBinary(daemon.home);

      // Register two named API profiles to verify `api/<name>/<model>` formatting and profile switching
      const { profile: alphaProfile } = await daemon.rpcCall<{ profile: { id: string } }>(
        "provider.upsertProfile",
        {
          name: "Alpha Gateway",
          protocol: "openai_compat",
          baseUrl: fakeLlm.baseUrl,
          apiKey: "fake-alpha-key",
          model: "alpha-model-1",
        },
      );
      await daemon.rpcCall("provider.upsertProfile", {
        name: "Beta Gateway",
        protocol: "openai_compat",
        baseUrl: fakeLlm.baseUrl,
        apiKey: "fake-beta-key",
        model: "beta-model-2",
      });

      await daemon.rpcCall("thread.create", {
        worktreeId: mainWt.id,
        provider: "api",
        profileId: alphaProfile.id,
        model: "alpha-model-1",
        title: "Agents & Grill-Me Session",
        policy: "auto",
      });

      await seedLiveConnection(page, {
        localHttpUrl: daemon.runtime.localHttpUrl,
        authToken: daemon.token,
        locale: "en",
      });
      await page.goto(web.url);
      await page.getByText("Agents & Grill-Me Session", { exact: true }).first().click();

      // =========================================================================
      // 1. Custom Agent CRUD via Settings -> Agents (save, edit, verify RPC, remove)
      // =========================================================================
      await page.keyboard.press("Control+,");
      const dialog = page.locator(".settings-center");
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "Agents", exact: true }).click();

      const cliSection = dialog.locator("#settings-cli-agents");
      await cliSection.getByRole("button", { name: "Add agent", exact: true }).click();
      await cliSection.getByPlaceholder("my-agent", { exact: true }).fill("e2e-custom-acp");
      await cliSection.getByPlaceholder("My Agent", { exact: true }).fill("E2E Custom ACP");
      await cliSection.getByPlaceholder("opencode", { exact: true }).fill(fakeAcpBin);
      await cliSection.locator("textarea").fill("acp");
      await cliSection
        .getByPlaceholder("provider/model-a, provider/model-b")
        .fill("custom/alpha, custom/beta");
      await cliSection.getByRole("button", { name: "Save", exact: true }).click();
      await expect(cliSection.getByText("E2E Custom ACP", { exact: true })).toBeVisible();

      const modelsAfterAdd = await daemon.rpcCall<{ models: Array<{ id: string }> }>(
        "agent.listModels",
        { provider: "e2e-custom-acp" },
      );
      expect(modelsAfterAdd.models.map((m) => m.id)).toEqual(["custom/alpha", "custom/beta"]);

      // Edit custom agent label
      await cliSection.getByRole("button", { name: "Edit", exact: true }).first().click();
      await cliSection.getByPlaceholder("My Agent", { exact: true }).fill("E2E Custom Edited");
      await cliSection.getByRole("button", { name: "Save", exact: true }).click();
      await expect(cliSection.getByText("E2E Custom Edited", { exact: true })).toBeVisible();

      // Remove custom agent (two-click confirm)
      await cliSection.getByRole("button", { name: "Remove", exact: true }).first().click();
      await cliSection.getByRole("button", { name: "Remove", exact: true }).first().click();
      await expect(cliSection.getByText("E2E Custom Edited", { exact: true })).toBeHidden();

      const providersAfterRemove = await daemon.rpcCall<{
        providers: Array<{ id: string }>;
      }>("agent.listProviders");
      expect(providersAfterRemove.providers.some((p) => p.id === "e2e-custom-acp")).toBe(false);

      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();

      // =========================================================================
      // 2. API Profile Model Picker (`api/<name>/<model>`) + Profile Switching
      // =========================================================================
      const agentChoice = page.locator(".agent-choice");
      await expect(agentChoice).toContainText("api/Alpha Gateway/alpha-model-1");

      await agentChoice.click();
      const menu = page.locator(".runtime-menu");
      await expect(menu).toBeVisible();
      await menu.locator(".model-row").filter({ hasText: /API Profile|Native API/i }).first().click();
      await expect(menu.getByLabel("Search models")).toBeVisible();
      await menu.getByLabel("Search models").fill("Beta Gateway");
      await menu.locator(".model-row").filter({ hasText: "beta-model-2" }).first().click();
      if (await menu.locator(".runtime-effort").isVisible({ timeout: 1_500 }).catch(() => false)) {
        await menu.locator(".runtime-effort").getByText("Default", { exact: true }).click();
      }
      await expect(menu).toBeHidden();
      await expect(agentChoice).toContainText("api/Beta Gateway/beta-model-2");

      // =========================================================================
      // 3. Multi-file upload attachment + Token Context Meter verification
      // =========================================================================
      fakeLlm.enqueue({
        kind: "sse_text",
        chunks: ["ATTACHMENTS_RECEIVED_OK"],
        promptTokens: 32_000,
        completionTokens: 320,
      });

      const box = page.locator(".prompt-box [role=textbox]");
      await box.click();
      await box.fill("Analyze attached files");
      await box.press("End");
      await page.locator(".prompt-box input[type=file]").setInputFiles([
        {
          name: "a.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("excerpt-one"),
        },
        {
          name: "b.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("excerpt-two"),
        },
      ]);
      await expect(box.locator("[data-rover-ref=external]")).toHaveCount(2);
      await expect(page.getByRole("button", { name: "Send" })).toBeEnabled();
      await box.press("Enter");

      await expect(page.getByText("ATTACHMENTS_RECEIVED_OK")).toBeVisible();
      const reqBody = fakeLlm.requests.at(-1)?.body ?? {};
      expect(reqBody.model).toBe("beta-model-2");
      expect(JSON.stringify(reqBody)).toContain("excerpt-one");
      expect(JSON.stringify(reqBody)).toContain("excerpt-two");

      // Verify ContextMeter reflects prompt & completion token totals
      await page.locator(".context-meter").click();
      await expect(page.locator(".context-popover")).toContainText("32,000 / 320");
      await page.keyboard.press("Escape");

      // =========================================================================
      // 4. Inline /grill-me + structured prover-question card + Turn Diff Unified/Split
      // =========================================================================
      fakeLlm.enqueue(
        {
          kind: "sse_text",
          chunks: [
            "Let's confirm the scope.\n\n```prover-question\n",
            JSON.stringify({
              prompt: "Continue reviewing docs?",
              options: [
                { id: "yes", label: "Review docs" },
                { id: "no", label: "Done for now" },
              ],
            }),
            "\n```",
          ],
        },
      );

      await box.click();
      await box.fill("Check docs ");
      await box.press("End");
      await page.keyboard.type("/grill-me");
      await page.getByRole("option", { name: "/grill-me" }).click();
      await expect(box.locator("[data-rover-ref=workbench]")).toBeVisible();
      await box.press("Enter");

      // Structured question bottom sheet appears and raw ```prover-question fence is hidden
      // The enclosing conversation is also named for screen readers. Its
      // title includes "Grill-Me" even after the decision has been answered.
      const questionRegion = page.getByRole("region", { name: "Grill-Me Interview", exact: true });
      await expect(questionRegion).toBeVisible();
      await expect(questionRegion.getByText("Continue reviewing docs?", { exact: true })).toBeVisible();
      expect(await page.locator(".thread-events").innerText()).not.toContain("```prover-question");

      // A selection is editable until submitted. A resolved card alone is not proof of delivery.
      fakeLlm.enqueue({
        kind: "sse_text",
        chunks: ["FOLLOWUP_DOCS_COMPLETE"],
      });
      await questionRegion.getByRole("button", { name: /Review docs/i }).click();
      await expect(questionRegion.getByRole("button", { name: /Review docs/i })).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator(".compose-wrap [contenteditable=true]")).toBeVisible();
      await expect(page.getByTestId("plan-document-view")).toHaveCount(0);
      const interview = fakeLlm.requests.at(-1)!.body;
      expect(JSON.stringify(interview.messages)).toContain("[Interview]");
      expect(JSON.stringify(interview.tools)).not.toContain("edit_file");
      if (process.env.PRISM_EVIDENCE) await page.screenshot({path: join(process.env.PRISM_EVIDENCE, "interview.png")});
      await questionRegion.getByRole("button", { name: "Submit" }).click();
      await expect(questionRegion).toBeHidden();
      await expect(page.locator(".thread-events")).toContainText("FOLLOWUP_DOCS_COMPLETE");

      expect(JSON.stringify(fakeLlm.requests.at(-1)!.body.messages)).toContain("Review docs");
      expect(JSON.stringify(fakeLlm.requests.at(-1)!.body.tools)).not.toContain("edit_file");
      await expect(page.getByTestId("plan-document-view")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
      fakeLlm.enqueue(
        {
          kind: "sse_tool_call",
          id: "call_readme_edit",
          name: "edit_file",
          args: {
            path: "README.md",
            content: "# PrismRover E2E Demo\n\nUpdated after confirmation.\n",
          },
        },
        {kind: "sse_text", chunks: ["Updated README documentation."]},
      );
      await box.fill("Apply the agreed README update.");
      await box.press("Enter");
      await expect(page.locator(".thread-events")).toContainText("Updated README documentation.");
      // Verify turn review summary & Unified / Split diff toggle + Cancel restore leaves disk intact
      const turnReview = page.locator(".turn-review").first();
      await expect(turnReview).toBeVisible();
      await turnReview.locator(".turn-open").click();

      const hunkHeaders = page.getByText(/^@@ -[0-9].*@@/);
      for (const layout of ["Unified", "Split"]) {
        const toggle = page.getByRole("button", { name: layout, exact: true });
        await toggle.click();
        await expect(toggle).toHaveAttribute("aria-pressed", "true");
        await expect(hunkHeaders.first()).toBeVisible();
        await expect(page.getByText("Updated after confirmation.").first()).toBeVisible();
      }

      // Opening restore preview and cancelling must NOT modify disk
      await page.getByRole("button", { name: "Restore files from this turn…" }).click();
      const restoreModal = page.locator("dialog[open]");
      await expect(restoreModal.getByRole("button", { name: "Back up and restore" })).toBeVisible();
      await restoreModal.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(restoreModal).toBeHidden();
      expect(repo.git(["for-each-ref", "--format=%(refname)", "refs/prover/backups/"]).trim()).toBe("");
      expect(await readFile(join(repo.path, "README.md"), "utf8")).toContain(
        "Updated after confirmation.",
      );

      errors.assertClean();
    } finally {
      await fakeLlm.close();
      await daemon.cleanup(testInfo);
    }
  });
});
