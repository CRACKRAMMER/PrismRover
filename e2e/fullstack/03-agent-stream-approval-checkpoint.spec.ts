import { access, readFile } from "node:fs/promises";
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

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

test.describe("03 · Fake API Profile & ACP Agent Streaming, Approval Gate & Hidden Checkpoint Rollback", () => {
  let web: WebPreviewHandle;

  test.beforeAll(async () => {
    web = await startWebPreview();
  });

  test.afterAll(async () => {
    await web.close();
  });

  test("verifies built-in API SSE streaming, supervised deny/allow approvals, hidden checkpoint rollback, and external ACP via cli_overrides", async ({
    page,
  }, testInfo) => {
    const daemon = await startIsolatedProverd();
    const fakeLlm = await startFakeLlmServer();
    const errors = attachBrowserErrorCollector(page);

    try {
      const repo = await createTempGitRepo(daemon.home, "agent-journey-repo");
      await daemon.rpcCall("repo.add", { path: repo.path });
      const { worktrees } = await daemon.rpcCall<{
        worktrees: Array<{ id: string; path: string }>;
      }>("worktree.list");
      const mainWt = worktrees[0];

      // Configure built-in API profile pointing strictly to our local Fake LLM HTTP server
      const { profile } = await daemon.rpcCall<{ profile: { id: string } }>(
        "provider.upsertProfile",
        {
          name: "Local Fake OpenAI",
          protocol: "openai_compat",
          baseUrl: fakeLlm.baseUrl,
          apiKey: "fake-local-key",
          model: "fake-e2e-model",
        },
      );

      // Inject cross-platform Node Fake ACP binary via standard cli_overrides (no test backdoors)
      const fakeAcpBin = await prepareFakeAcpBinary(daemon.home);
      await daemon.rpcCall("agent.setCliOverride", {
        providerId: "opencode",
        path: fakeAcpBin,
      });

      const { thread: apiThread } = await daemon.rpcCall<{
        thread: { id: string; title: string };
      }>("thread.create", {
        worktreeId: mainWt.id,
        provider: "api",
        profileId: profile.id,
        model: "fake-e2e-model",
        title: "API Supervised Session",
        policy: "request_review",
      });

      const { thread: acpThread } = await daemon.rpcCall<{
        thread: { id: string; title: string };
      }>("thread.create", {
        worktreeId: mainWt.id,
        provider: "opencode",
        title: "ACP External Session",
        policy: "request_review",
      });

      await seedLiveConnection(page, {
        localHttpUrl: daemon.runtime.localHttpUrl,
        authToken: daemon.token,
        locale: "en",
      });
      await page.goto(web.url);

      const sendPrompt = async (text: string) => {
        const box = page.locator(".prompt-box [role=textbox]");
        await expect(box).toBeVisible();
        await box.click();
        await box.fill(text);
        await box.press("Enter");
      };

      // =========================================================================
      // PART A: Built-in API Profile (SSE Streaming + Approvals + Hidden Checkpoints)
      // =========================================================================
      await page.getByText("API Supervised Session", { exact: true }).first().click();

      // Turn 1: SSE stream + supervised edit_file -> Allow Once -> creates Checkpoint 1 (1.1.0-cp1)
      fakeLlm.enqueue(
        {
          kind: "sse_tool_call",
          id: "call_edit_1",
          name: "edit_file",
          args: {
            path: "src/app.ts",
            oldText: "export const VERSION = '1.0.0';",
            newText: "export const VERSION = '1.1.0-cp1';",
          },
          preface: "SSE_PREFACE_TURN1 ",
        },
        {
          kind: "sse_text",
          chunks: ["SSE_TURN1_PART_A ", "SSE_TURN1_PART_B 中文🚀"],
          chunkDelayMs: 25,
        },
      );

      await sendPrompt("Bump version to 1.1.0-cp1");

      const approvalSheet = page.getByRole("region", { name: "Approval Required" });
      await expect(approvalSheet).toBeVisible();
      const {permissions:[{threadId}]} = await daemon.rpcCall<{permissions:{threadId:string}[]}>("permission.list",{status:"pending"});
      const events = () => daemon.rpcCall<{events:{kind:string}[]}>("thread.events",{threadId})
        .then(r => r.events.filter(x => x.kind === "user_message").length);
      const count = await events();
      await expect(daemon.rpcCall("thread.prompt",{threadId,text:"must not run"})).rejects.toThrow(/active turn/);
      expect(await events()).toBe(count);
      await approvalSheet.getByRole("button", { name: /Allow Once/i }).click();

      await expect(page.getByText(/SSE_TURN1_PART_A SSE_TURN1_PART_B 中文🚀/)).toBeVisible();
      expect(await readFile(join(repo.path, "src/app.ts"), "utf8")).toContain("1.1.0-cp1");
      // Verify Turn 1 created a hidden checkpoint ref without polluting git log
      await expect.poll(() => repo.listCheckpointRefs().length).toBeGreaterThanOrEqual(1);
      expect(repo.logCount()).toBe(1);

      // Turn 2: supervised run_shell -> DENY with reason -> command must NOT execute & reason fed back
      fakeLlm.enqueue(
        {
          kind: "sse_tool_call",
          id: "call_shell_deny",
          name: "run_shell",
          args: { command: "echo SHOULD_NOT_RUN > denied-artifact.txt" },
        },
        {
          kind: "sse_text",
          chunks: ["DENIAL_ACKNOWLEDGED_", "SAFE"],
        },
      );

      await sendPrompt("Run a shell command that I will deny");
      await expect(approvalSheet).toBeVisible();
      await expect(approvalSheet.getByText(/denied-artifact\.txt/)).toBeVisible();

      await approvalSheet.getByRole("button", { name: /Deny/i }).first().click();
      const reasonInput = approvalSheet.getByPlaceholder(/denial reason/i);
      await expect(reasonInput).toBeVisible();
      await reasonInput.fill("Do not write denied-artifact.txt");
      await approvalSheet.getByRole("button", { name: "Confirm Deny", exact: true }).click();

      await expect(page.getByText("DENIAL_ACKNOWLEDGED_SAFE")).toBeVisible();
      expect(await pathExists(join(repo.path, "denied-artifact.txt"))).toBe(false);
      // Confirm the denial reason reached the Fake LLM in the follow-up tool message
      const followUpBody = JSON.stringify(fakeLlm.requests.at(-1)?.body ?? {});
      expect(followUpBody).toContain("Do not write denied-artifact.txt");

      // Turn 3: edit_file to 2.0.0-later -> Allow Once -> creates newer checkpoint, then rollback to Turn 1!
      fakeLlm.enqueue(
        {
          kind: "sse_tool_call",
          id: "call_edit_3",
          name: "edit_file",
          args: {
            path: "src/app.ts",
            oldText: "export const VERSION = '1.1.0-cp1';",
            newText: "export const VERSION = '2.0.0-later';",
          },
        },
        {
          kind: "sse_text",
          chunks: ["UPDATED_TO_2_0_0"],
        },
      );

      await sendPrompt("Bump version to 2.0.0-later");
      await expect(approvalSheet).toBeVisible();
      await approvalSheet.getByRole("button", { name: /Allow Once/i }).click();
      await expect(page.getByText("UPDATED_TO_2_0_0")).toBeVisible();
      expect(await readFile(join(repo.path, "src/app.ts"), "utf8")).toContain("2.0.0-later");

      // Confirm hidden checkpoints never polluted git log
      const cpRefs = repo.listCheckpointRefs();
      expect(cpRefs.some((r) => r.startsWith(`refs/prover/checkpoints/${apiThread.id}/`))).toBe(true);
      expect(repo.logCount()).toBe(1);

      // Roll back via UI to Turn 1's checkpoint (restoring 1.1.0-cp1)
      const firstTurnReviewBtn = page.locator(".turn-review .turn-open").first();
      await expect(firstTurnReviewBtn).toBeVisible();
      await firstTurnReviewBtn.click();

      const restoreBtn = page.getByRole("button", { name: "Restore files from this turn…" });
      await expect(restoreBtn).toBeVisible();
      await restoreBtn.click();

      const restoreDialog = page.getByRole("dialog", { name: "Restore files after turn 1?" });
      const confirmRestoreBtn = restoreDialog.getByRole("button", { name: "Back up and restore", exact: true });
      const backupRefs = () => repo.git(["for-each-ref", "--format=%(refname)", "refs/prover/backups/"]).trim();
      expect(backupRefs()).toBe("");
      await expect(confirmRestoreBtn).toBeVisible();
      await confirmRestoreBtn.click();

      await expect
        .poll(() => readFile(join(repo.path, "src/app.ts"), "utf8"))
        .toContain("1.1.0-cp1");
      expect(await readFile(join(repo.path, "src/app.ts"), "utf8")).not.toContain("2.0.0-later");
      const backup = backupRefs();
      expect(backup).toMatch(/^refs\/prover\/backups\/[^\s]+$/);
      expect(repo.git(["show", backup + ":src/app.ts"])).toContain("2.0.0-later");
      expect(repo.logCount()).toBe(1);

      // =========================================================================
      // PART B: External ACP Agent via cli_overrides (stream, deny, allow, error)
      // =========================================================================
      await page.getByText("ACP External Session", { exact: true }).first().click();

      // B1. Streaming text chunks from Fake ACP
      await sendPrompt("hello-acp-stream");
      await expect(
        page.getByText("FAKE_ACP_STREAM_PART_1 FAKE_ACP_STREAM_PART_2 (hello-acp-stream)"),
      ).toBeVisible();

      await expect(page.locator(".thread-events")).not.toContainText("<prismrover_hub>");

      // B2. ACP permission request -> DENY -> acp-marker.txt must NOT be written
      await sendPrompt("[ACP_APPROVE] please deny");
      await expect(approvalSheet).toBeVisible();
      await expect(approvalSheet.getByText("fake_acp_write_marker")).toBeVisible();
      await approvalSheet.getByRole("button", { name: /Deny/i }).first().click();
      await approvalSheet.getByRole("button", { name: "Confirm Deny", exact: true }).click();

      await expect(page.getByText(/FAKE_ACP_DECISION:REJECT_ONCE/)).toBeVisible();
      expect(await pathExists(join(repo.path, "acp-marker.txt"))).toBe(false);

      // B3. ACP permission request -> ALLOW ONCE -> acp-marker.txt IS written
      await sendPrompt("[ACP_APPROVE] please allow");
      await expect(approvalSheet).toBeVisible();
      await approvalSheet.getByRole("button", { name: /Allow Once/i }).click();

      await expect(page.getByText(/FAKE_ACP_DECISION:ALLOW_ONCE/)).toBeVisible();
      expect(await pathExists(join(repo.path, "acp-marker.txt"))).toBe(true);

      // B4. ACP non-zero exit / JSON-RPC error -> clean error card surfaced
      await sendPrompt("[ACP_ERROR] trigger error");
      await expect(page.getByText(/ACP request failed.*-32000/)).toBeVisible();
      await expect(page.getByText(/FAKE_ACP_SCRIPTED_ERROR|PROBE_TOKEN/)).toHaveCount(0);
      const failed=await daemon.rpcCall("thread.events",{threadId:acpThread.id});
      expect(JSON.stringify(failed)).not.toMatch(/FAKE_ACP_SCRIPTED_ERROR|PROBE_TOKEN|private\/test-file/);

      expect(acpThread.id).toBeTruthy();
      const node = await daemon.rpcCall<{id:string}>("node.info");
      const queued = {threadId:apiThread.id, mode:"execute", text:"queued once",
        expectedNodeId:node.id, expectedWorktreeId:mainWt.id, requestId:"retry-after-ack-loss"};
      await expect(daemon.rpcCall("thread.prompt",{...queued,expectedNodeId:"other"})).rejects.toThrow();
      await expect(daemon.rpcCall("thread.prompt",{...queued,expectedWorktreeId:"other"})).rejects.toThrow();
      fakeLlm.enqueue({kind:"sse_text", chunks:["ack"]});
      const replies=await Promise.all([daemon.rpcCall("thread.prompt",queued),daemon.rpcCall("thread.prompt",queued)]);
      expect(replies).toEqual([expect.objectContaining({accepted:true}),expect.objectContaining({accepted:true})]);
      await expect(daemon.rpcCall("thread.prompt",{...queued,text:"different"})).rejects.toThrow(/already used/);
      const history = await daemon.rpcCall<{events:{kind:string;payload:{text:string}}[]}>("thread.events",{threadId:apiThread.id});
      expect(history.events.filter(ev=>ev.kind==="user_message"&&ev.payload.text===queued.text)).toHaveLength(1);

      errors.assertClean();
    } finally {
      await fakeLlm.close();
      await daemon.cleanup(testInfo);
    }
  });
});
