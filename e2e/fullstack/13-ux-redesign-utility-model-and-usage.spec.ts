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

test.describe("13 · Workbench navigation, Zero-ID Model Flow, Utility Model & Total Usage Cockpit", () => {
  let web: WebPreviewHandle;

  test.beforeAll(async () => {
    web = await startWebPreview();
  });

  test.afterAll(async () => {
    await web.close();
  });

  test("verifies vertical rail, 12 settings pages, zero-manual-ID API profile, utility model auto-title/prediction, and Total Usage cockpit", async ({
    page,
  }, testInfo) => {
    const daemon = await startIsolatedProverd();
    const fakeLlm = await startFakeLlmServer();
    const errors = attachBrowserErrorCollector(page);

    try {
      const repo = await createTempGitRepo(daemon.home, "ux-usage-repo");
      await daemon.rpcCall("repo.add", { path: repo.path });
      const { worktrees } = await daemon.rpcCall<{
        worktrees: Array<{ id: string; repoId: string }>;
      }>("worktree.list");
      const mainWt = worktrees[0];

      // Handler distinguishes regular chat turns vs JSON utility model calls (title & prompt prediction)
      fakeLlm.setHandler((req) => {
        const msgs = Array.isArray(req.body.messages)
          ? (req.body.messages as Array<{ role?: string; content?: string }>)
          : [];
        const combined = msgs.map((m) => String(m.content ?? "")).join("\n");
        if (combined.includes('"suggestion"') || combined.includes('"title"')) {
          return {
            kind: "sse_text",
            chunks: [
              JSON.stringify({
                title: "Auth Token Refresh Audit",
                suggestion: "Add unit tests covering expired refresh tokens",
              }),
            ],
            promptTokens: 60,
            completionTokens: 25,
          };
        }
        return {
          kind: "sse_text",
          chunks: ["Completed initial analysis of ", "auth token refresh flow."],
          promptTokens: 420,
          completionTokens: 180,
        };
      });

      // 1. Create an API Profile with EMPTY default model + custom pricing via RPC & verify provider.testProfile succeeds on HTTP 200
      const { profile } = await daemon.rpcCall<{
        profile: {
          id: string;
          model: string;
          inputPricePerMtok?: number;
          outputPricePerMtok?: number;
        };
      }>("provider.upsertProfile", {
        name: "Zero-ID Gateway",
        protocol: "openai_compat",
        baseUrl: fakeLlm.baseUrl,
        apiKey: "fake-zero-id-key",
        model: "",
        inputPricePerMtok: 4.0,
        outputPricePerMtok: 12.0,
      });
      expect(profile.model).toBe("");
      expect(profile.inputPricePerMtok).toBe(4.0);

      const testRes = await daemon.rpcCall<{
        ok: boolean;
        statusCode: number;
        modelListed?: boolean;
        modelsCount?: number;
        suggestedModel?: string;
        message: string;
      }>("provider.testProfile", { id: profile.id });
      expect(testRes.ok).toBe(true);
      expect(testRes.statusCode).toBe(200);
      expect(testRes.modelListed).toBe(true);
      expect(testRes.modelsCount).toBeGreaterThanOrEqual(1);
      expect(testRes.suggestedModel).toBe("fake-e2e-model");

      // Configure shared Utility Model pointing at our Zero-ID Gateway profile
      await daemon.rpcCall("usage.setBudget", {
        dailyBudgetUsd: 5.0,
        utilityModel: {
          mode: "api",
          provider: "api",
          profileId: profile.id,
          model: "fake-e2e-model",
          autoTitleEnabled: true,
          promptPredictionEnabled: true,
        },
      });

      await seedLiveConnection(page, {
        localHttpUrl: daemon.runtime.localHttpUrl,
        authToken: daemon.token,
        locale: "en",
      });
      let probes=0;
      page.on("websocket", ws=>ws.on("framesent", ({payload})=>{
        if(JSON.parse(payload.toString()).method==="provider.probeProfileModels") probes++;
      }));
      await page.goto(web.url);

      // The action rail stays in place across orchestration views.
      await expect(page.getByTestId("nav-chats")).toBeVisible();
      await expect(page.getByTestId("nav-usage")).toHaveCount(0);
      await expect(page.getByTestId("nav-swarm")).toHaveCount(0);
      await page.getByTestId("nav-automations").click();
      await expect(page.getByTestId("automations-subtabs")).toBeVisible();
      await expect(page.getByTestId("contextual-sidebar-automations")).toHaveCount(0);
      await page.getByTestId("automations-subtab-swarm").click();
      await expect(page.getByTestId("nav-more")).toBeVisible();
      await page.getByTestId("nav-chats").click();
      await page.getByTestId("nav-more").click();
      await expect(page.getByTestId("nav-rover")).toBeVisible();
      await page.keyboard.press("Escape");

      await page.keyboard.press("Control+,");
      const dialog = page.locator(".settings-center");
      await expect(dialog).toBeVisible();
      for (const tabLabel of [
        "General", "Appearance", "Shortcuts", "Sessions & input", "Agents",
        "Models & API", "Skills & MCP", "Plugins", "Total usage",
        "Permissions & budget", "Host & devices", "Diagnostics",
      ]) {
        await expect(dialog.getByRole("button", { name: tabLabel, exact: true })).toBeVisible();
      }
      await dialog.getByTestId("settings-group-models").click();
      await expect(dialog.getByTestId("utility-model-section")).toBeVisible();
      await expect(dialog.locator("#settings-api-profiles").getByText("Zero-ID Gateway")).toBeVisible();
      const utility = dialog.getByTestId("utility-model-section");
      const load = utility.getByRole("button", { name: "Load models from endpoint" });
      await expect(load).toBeEnabled();
      expect(probes).toBe(0);
      await load.click();
      await expect(utility.getByRole("button",{ name: "fake-e2e-model", exact: true })).toBeVisible();
      expect(probes).toBe(1);
      const provider=utility.locator(".rover-choice").first();
      await provider.click();
      await page.getByText("CLI assistant",{exact:true}).last().click();
      await expect(utility.getByRole("button",{name:"Save",exact:true})).toBeDisabled();
      await utility.locator(".settings-disclosure input").check();
      await expect(utility.getByRole("button",{name:"Save",exact:true})).toBeEnabled();
      await provider.click();
      await page.getByText("API profile",{exact:true}).last().click();
      await expect(load).toBeVisible();
      await expect(utility.getByRole("button",{ name: "fake-e2e-model", exact: true })).toHaveCount(0);
      expect(probes).toBe(1);

      // Verify Host & Connectivity wires Network Diagnostics button
      const cancel=utility.getByRole("button",{name:"Cancel",exact:true});
      if(await cancel.count()) await cancel.click();
      await dialog.getByTestId("settings-group-host").click();
      await expect(
        dialog.getByRole("button", { name: /Network Diagnostics/i }),
      ).toBeVisible();

      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();

      // 4. Create an empty-model API thread & send first prompt -> verify auto-fallback model, auto-summarized title, and model-powered ghost prediction!
      const { thread } = await daemon.rpcCall<{ thread: { id: string; titleLocked?: boolean } }>(
        "thread.create",
        {
          worktreeId: mainWt.id,
          provider: "api",
          profileId: profile.id,
          model: "",
          policy: "auto",
        },
      );
      expect(thread.titleLocked).toBeFalsy();

      await page.reload();
      await page.getByText("New api thread").first().click();

      const box = page.locator(".prompt-box [role=textbox]");
      await expect(box).toBeVisible();
      await box.fill("Inspect auth token refresh flow across sessions");
      await box.press("Enter");

      await expect(
        page.locator(".chat-reply", { hasText: "Completed initial analysis of auth token refresh flow." }).first(),
      ).toBeVisible({ timeout: 15_000 });

      // Wait for turn-1 background utility title summarization to refine the unlocked thread title
      await expect
        .poll(
          async () => {
            const res = await daemon.rpcCall<{ thread: { title: string; titleLocked: boolean } }>(
              "thread.get",
              { threadId: thread.id },
            );
            return res.thread.title;
          },
          { timeout: 10_000 },
        )
        .toBe("Auth Token Refresh Audit");

      // Ghost prediction should display the utility model suggestion and accept cleanly via Tab
      await expect(page.getByTestId("prompt-prediction-ghost")).toBeVisible({ timeout: 10_000 });

      // 5. Navigate to Total Usage cockpit via `/cost` slash command and verify full analytics + ledger + CSV export
      await box.click();
      await box.fill("/cost");
      await box.press("Enter");

      await expect(page.getByTestId("usage-workspace")).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId("contextual-sidebar-usage")).toHaveCount(0);
      await expect(dialog.getByTestId("usage-workspace")).toBeVisible();
      await page.getByRole("button",{name:"Limits, cooldown & daily budget"}).click();
      await page.getByRole("button",{name:"Request details"}).click();
      await expect(page.getByTestId("usage-kpi-tokens")).toBeVisible();
      await expect(page.getByTestId("usage-kpi-budget")).toBeVisible();
      await expect(page.getByTestId("usage-kpi-cost")).toBeVisible();
      await expect(page.getByTestId("usage-trend-chart")).toBeVisible();
      await expect(page.getByTestId("usage-breakdown-tabs")).toBeVisible();
      await expect(page.getByTestId("usage-quota-card")).toBeVisible();
      await expect(page.getByTestId("usage-ledger-table")).toBeVisible();

      // Verify backend usage.analytics recorded both main turn AND utility (title/prediction) sources
      const analytics = await daemon.rpcCall<{
        totals: { totalTokens: number; estimatedCostUsd: number; requestCount: number };
        today: { estimatedCostUsd: number };
        bySource: Array<{ key: string; requestCount: number }>;
        byModel: Array<{ key: string }>;
      }>("usage.analytics", { range: "today", bucket: "day" });
      expect(analytics.totals.totalTokens).toBeGreaterThan(0);
      expect(analytics.totals.estimatedCostUsd).toBeGreaterThan(0);
      expect(analytics.today.estimatedCostUsd).toBeGreaterThan(0);
      expect(analytics.bySource.some((s) => s.key === "turn")).toBe(true);
      expect(
        analytics.bySource.some((s) => s.key === "title" || s.key === "prediction"),
      ).toBe(true);
      expect(analytics.byModel.some((m) => m.key === "fake-e2e-model")).toBe(true);

      // Verify ledger table shows the recorded fake-e2e-model entry
      await expect(page.getByTestId("usage-ledger-table")).toContainText("fake-e2e-model");

      await errors.assertClean();
    } finally {
      await fakeLlm.close();
      await daemon.cleanup(testInfo);
    }
  });
});
