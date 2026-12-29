import { execFileSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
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

test.describe("12 · P0 Security Hardening, P1 Universal Skills/MCP Hub, P2 Cross-Framework Delegation & P3 Swarm", () => {
  let web: WebPreviewHandle;

  test.beforeAll(async () => {
    web = await startWebPreview();
  });

  test.afterAll(async () => {
    await web.close();
  });

  test("P0+P1: /api/info enforces auth, Skills & MCP Hub installs once and propagates to API + ACP frameworks", async ({
    page,
  }, testInfo) => {
    const daemon = await startIsolatedProverd();
    const fakeLlm = await startFakeLlmServer();
    const errors = attachBrowserErrorCollector(page);

    try {
      // P0: /api/info requires authentication even on loopback
      const unauthInfo = await fetch(`${daemon.runtime.localHttpUrl}/api/info`);
      expect(unauthInfo.status).toBe(401);
      const authInfo = await fetch(`${daemon.runtime.localHttpUrl}/api/info`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      expect(authInfo.status).toBe(200);

      const repo = await createTempGitRepo(daemon.home, "hub-e2e-repo");
      await daemon.rpcCall("repo.add", { path: repo.path });
      const { worktrees } = await daemon.rpcCall<{
        worktrees: Array<{ id: string; repoId: string; path: string }>;
      }>("worktree.list");
      const mainWt = worktrees[0];

      const { profile } = await daemon.rpcCall<{ profile: { id: string } }>(
        "provider.upsertProfile",
        {
          name: "Hub Fake LLM",
          protocol: "openai_compat",
          baseUrl: fakeLlm.baseUrl,
          apiKey: "fake-key",
          model: "fake-hub-model",
        },
      );

      const fakeAcpBin = await prepareFakeAcpBinary(daemon.home);
      await daemon.rpcCall("agent.setCliOverride", {
        providerId: "opencode",
        path: fakeAcpBin,
      });

      await seedLiveConnection(page, {
        localHttpUrl: daemon.runtime.localHttpUrl,
        authToken: daemon.token,
        locale: "en",
      });
      await page.goto(web.url);

      // Open Settings -> Skills & MCP tab and install a universal Skill via UI
      await page.getByRole("button", { name: /^Settings$/i }).click();
      await page.getByRole("button", { name: /^Skills & MCP$/i }).click();
      await expect(page.getByTestId("skills-mcp-hub")).toBeVisible();

      await page.getByTestId("skill-install-toggle").click();
      await page.getByTestId("skill-input-name").fill("Cross Framework Audit");
      await page.getByTestId("skill-input-id").fill("cross-framework-audit");
      await page
        .getByTestId("skill-input-description")
        .fill("Shared audit checklist across all PrismRover frameworks");
      await page
        .getByTestId("skill-input-content")
        .fill("# Cross Framework Audit\nAlways verify lock invariants before merging.");
      await page.getByTestId("skill-install-submit").click();

      await expect(page.getByTestId("skill-row-cross-framework-audit")).toBeVisible();

      // Switch to Managed MCP tab, add a stdio MCP server with a host-local 0600 secret
      await page.getByTestId("hub-tab-mcp").click();
      await page.getByTestId("mcp-add-toggle").click();
      await page.getByTestId("mcp-input-name").fill("Shared Tools MCP");
      await page.getByTestId("mcp-input-id").fill("shared-tools");
      await page.getByTestId("mcp-input-command").fill("node");
      await page.getByTestId("mcp-input-args").fill("-v");
      await page.getByTestId("mcp-add-secret").click();
      await page.getByTestId("mcp-secret-name-0").fill("HUB_SECRET_KEY");
      await page.getByTestId("mcp-secret-value-0").fill("super-secret-value-e2e");
      await page.getByTestId("mcp-upsert-submit").click();

      const mcpRow = page.getByTestId("mcp-row-shared-tools");
      await expect(mcpRow).toBeVisible();
      await expect(mcpRow).toContainText("HUB_SECRET_KEY");
      await expect(mcpRow).not.toContainText("super-secret-value-e2e");

      // Verify ALL frameworks discover the single PrismRover-hosted skill via agent.listCommands
      for (const provider of ["codex", "claude_code", "opencode", "api"]) {
        const cmds = await daemon.rpcCall<{
          commands: Array<{ name: string; provider: string }>;
        }>("agent.listCommands", { worktreeId: mainWt.id, provider });
        expect(
          cmds.commands.some(
            (c) => c.name === "/cross-framework-audit" && c.provider === "prismrover",
          ),
        ).toBe(true);
      }

      // Verify external ACP agent (opencode) receives the compact <prismrover_hub> catalog automatically
      const { thread: acpThread } = await daemon.rpcCall<{ thread: { id: string } }>(
        "thread.create",
        {
          worktreeId: mainWt.id,
          provider: "opencode",
          title: "ACP Hub Consumer",
          policy: "auto",
        },
      );
      await daemon.rpcCall("thread.prompt", {
        threadId: acpThread.id,
        text: "Acknowledge available PrismRover skills",
      });

      await expect
        .poll(async () => {
          const evs = await daemon.rpcCall<{
            events: Array<{ kind: string; payload?: { text?: string } }>;
          }>("thread.events", { threadId: acpThread.id, limit: 50 });
          const assistant = evs.events.find((e) => e.kind === "assistant_message");
          return assistant?.payload?.text ?? "";
        })
        .toContain("cross-framework-audit");

      // Verify built-in API framework also sees the progressive disclosure catalog in system prompt
      const { thread: apiThread } = await daemon.rpcCall<{ thread: { id: string } }>(
        "thread.create",
        {
          worktreeId: mainWt.id,
          provider: "api",
          profileId: profile.id,
          model: "fake-hub-model",
          title: "API Hub Consumer",
          policy: "turbo",
        },
      );
      fakeLlm.enqueue({
        kind: "sse_text",
        chunks: ["API_HUB_CONFIRMED"],
      });
      await daemon.rpcCall("thread.prompt", {
        threadId: apiThread.id,
        text: "Check hub",
      });
      await expect
        .poll(() =>
          fakeLlm.requests.some((r) =>
            JSON.stringify(r.body).includes("cross-framework-audit"),
          ),
        )
        .toBe(true);

      errors.assertClean();
    } finally {
      await fakeLlm.close();
      await daemon.cleanup(testInfo);
    }
  });

  test("P2: Built-in API consults ACP framework via agent_invoke, enforces read-only policy clamp, and renders DelegationCard", async ({
    page,
  }, testInfo) => {
    const daemon = await startIsolatedProverd();
    const fakeLlm = await startFakeLlmServer();
    const errors = attachBrowserErrorCollector(page);

    try {
      const repo = await createTempGitRepo(daemon.home, "delegation-e2e-repo");
      await daemon.rpcCall("repo.add", { path: repo.path });
      const { worktrees } = await daemon.rpcCall<{
        worktrees: Array<{ id: string }>;
      }>("worktree.list");
      const mainWt = worktrees[0];

      const { profile } = await daemon.rpcCall<{ profile: { id: string } }>(
        "provider.upsertProfile",
        {
          name: "Delegation Fake LLM",
          protocol: "openai_compat",
          baseUrl: fakeLlm.baseUrl,
          apiKey: "fake-key",
          model: "fake-deleg-model",
        },
      );
      const fakeAcpBin = await prepareFakeAcpBinary(daemon.home);
      await daemon.rpcCall("agent.setCliOverride", {
        providerId: "opencode",
        path: fakeAcpBin,
      });

      const { thread: parentThread } = await daemon.rpcCall<{
        thread: { id: string; title: string };
      }>("thread.create", {
        worktreeId: mainWt.id,
        provider: "api",
        profileId: profile.id,
        model: "fake-deleg-model",
        title: "API Parent Orchestrator",
        policy: "turbo",
      });

      await seedLiveConnection(page, {
        localHttpUrl: daemon.runtime.localHttpUrl,
        authToken: daemon.token,
        locale: "en",
      });
      await page.goto(web.url);
      await page.getByText("API Parent Orchestrator", { exact: true }).first().click();

      // Enqueue: API invokes ACP (opencode) in sync `consult` mode, then summarizes the ACP reply
      fakeLlm.enqueue(
        {
          kind: "sse_tool_call",
          id: "call_agent_consult_1",
          name: "agent_invoke",
          args: {
            mode: "consult",
            provider: "opencode",
            role: "security-reviewer",
            prompt: "Review app.ts lock safety",
            policy: "turbo",
          },
          preface: "Consulting OpenCode reviewer... ",
        },
        {
          kind: "sse_text",
          chunks: ["CONSULT_SUMMARY_COMPLETE: OpenCode review incorporated."],
        },
      );

      const box = page.locator(".prompt-box [role=textbox]");
      await expect(box).toBeVisible();
      await box.click();
      await box.fill("Consult OpenCode to audit app.ts");
      await box.press("Enter");

      // DelegationCard renders inline with API -> OpenCode route, Consult mode, and depth L1
      const card = page.getByTestId("delegation-card").first();
      await expect(card).toBeVisible({ timeout: 20_000 });
      await expect(card).toContainText("OpenCode");
      await expect(card).toContainText("Consult");
      await expect(page.locator(".thread-events")).toContainText("CONSULT_SUMMARY_COMPLETE", {
        timeout: 20_000,
      });

      // Verify child thread policy was strictly clamped to request_review (read-only consult)
      const childTid = await card.getAttribute("data-delegation-thread");
      expect(childTid).toBeTruthy();
      const { thread: childThread } = await daemon.rpcCall<{
        thread: { id: string; policy: string; provider: string; parentThreadId: string };
      }>("thread.get", { threadId: childTid });
      expect(childThread.provider).toBe("opencode");
      expect(childThread.policy).toBe("request_review");
      expect(childThread.parentThreadId).toBe(parentThread.id);

      // Verify SessionDag edge exists
      const dag = await daemon.rpcCall<{
        edges: Array<{ parentThreadId: string; childThreadId: string }>;
      }>("dag.tree", { threadId: parentThread.id });
      expect(
        dag.edges.some(
          (e) => e.parentThreadId === parentThread.id && e.childThreadId === childTid,
        ),
      ).toBe(true);

      // The original conversation, including its draft, stays mounted during inspection.
      await page.setViewportSize({width: 1480, height: 926});
      await box.fill("Keep this draft");
      await card.getByTestId("delegation-open-child-btn").click();
      const detail = page.getByTestId("delegation-document");
      await expect(detail).toContainText("FAKE_ACP_STREAM_PART_2");
      await expect(detail).not.toContainText("[Plan Mode]");
      await expect(detail.getByRole("textbox")).toHaveCount(0);
      await expect(detail.locator("[contenteditable=true]")).toHaveCount(0);
      await expect(box).toContainText("Keep this draft");
      await expect(page.locator(".thread-events")).toContainText("CONSULT_SUMMARY_COMPLETE");
      if (process.env.PRISM_EVIDENCE) await page.screenshot({path:join(process.env.PRISM_EVIDENCE,"delegation.png")});
      await card.getByTestId("delegation-open-child-btn").click();
      await expect(page.getByTestId("delegation-document")).toHaveCount(1);
      await page.locator(".document-tabs [aria-current=true] button").last().click();
      await expect(detail).toBeHidden();
      await expect(box).toContainText("Keep this draft");
      await expect(daemon.rpcCall("thread.prompt", {threadId:childTid, text:"Do not bypass the parent"}))
        .rejects.toThrow(/delegating session/);
      await expect(daemon.rpcCall("thread.create", {worktreeId:mainWt.id, roleId:"rover", provider:"api"}))
        .rejects.toThrow(/lineage/);
      await expect(daemon.rpcCall("thread.handoff", {threadId:childTid, toProvider:"api", toRoleId:"rover"}))
        .rejects.toThrow(/internal session role/);

      errors.assertClean();
    } finally {
      await fakeLlm.close();
      await daemon.cleanup(testInfo);
    }
  });

  test("P3: Heterogeneous API + ACP Swarm coordinates on Board, wakes idle worker, previews diff, and confirms merge", async ({
    page,
  }, testInfo) => {
    const daemon = await startIsolatedProverd();
    const fakeLlm = await startFakeLlmServer();
    const errors = attachBrowserErrorCollector(page);

    try {
      const repo = await createTempGitRepo(daemon.home, "swarm-e2e-repo");
      await daemon.rpcCall("repo.add", { path: repo.path });
      const { worktrees } = await daemon.rpcCall<{
        worktrees: Array<{ id: string; repoId: string; path: string }>;
      }>("worktree.list");
      const mainWt = worktrees[0];

      const { profile } = await daemon.rpcCall<{ profile: { id: string } }>(
        "provider.upsertProfile",
        {
          name: "Swarm Fake LLM",
          protocol: "openai_compat",
          baseUrl: fakeLlm.baseUrl,
          apiKey: "fake-key",
          model: "fake-swarm-model",
        },
      );
      const fakeAcpBin = await prepareFakeAcpBinary(daemon.home);
      await daemon.rpcCall("agent.setCliOverride", {
        providerId: "opencode",
        path: fakeAcpBin,
      });

      const { swarm } = await daemon.rpcCall<{
        swarm: {
          session: { id: string; title: string };
          members: Array<{ id: string; name: string; worktreeId: string; threadId: string }>;
        };
      }>("swarm.create", {
        baseWorktreeId: mainWt.id,
        title: "Cross-Framework Release Swarm",
        goal: "Ship swarm_e2e.txt via OpenCode worker and confirm merge",
        maxTurns: 12,
        maxTokens: 200_000,
        coordinator: {
          name: "architect",
          role: "Architect",
          provider: "api",
          profileId: profile.id,
          model: "fake-swarm-model",
          policy: "auto",
        },
        members: [
          {
            name: "coder",
            role: "Implementer",
            provider: "opencode",
            workspaceMode: "worktree",
            policy: "auto",
          },
        ],
      });

      const coder = swarm.members.find((m) => m.name === "coder")!;
      expect(coder.worktreeId).not.toBe(mainWt.id);

      await seedLiveConnection(page, {
        localHttpUrl: daemon.runtime.localHttpUrl,
        authToken: daemon.token,
        locale: "en",
      });
      await page.goto(web.url);

      // Open Swarm workspace from sidebar
      await page.getByTestId("nav-automations").click();
      await page.getByTestId("automations-subtab-swarm").click();
      await expect(page.getByTestId("swarm-workspace")).toBeVisible();
      await expect(page.getByTestId("swarm-member-architect")).toBeVisible();
      await expect(page.getByTestId("swarm-member-coder")).toBeVisible();

      // Post @coder message via Board composer -> wakes idle OpenCode worker & returns to waiting
      await page.getByTestId("swarm-board-input").fill("@coder please verify branch readiness");
      await page.getByTestId("swarm-board-send").click();
      await expect(page.getByTestId("swarm-workspace")).toContainText(
        "please verify branch readiness",
      );

      // Wait for woken @coder turn to finish and settle back to zero-token waiting state
      await expect
        .poll(async () => {
          const got = await daemon.rpcCall<{
            swarm: { members: Array<{ name: string; state: string; turnCount: number }> };
          }>("swarm.get", { swarmId: swarm.session.id });
          const m = got.swarm.members.find((x) => x.name === "coder");
          return m ? `${m.state}:${m.turnCount}` : "";
        })
        .toBe("waiting:1");

      // Commit a file inside @coder's isolated worktree branch & request merge
      const { worktrees: allWts } = await daemon.rpcCall<{
        worktrees: Array<{ id: string; path: string }>;
      }>("worktree.list");
      const coderWt = allWts.find((w) => w.id === coder.worktreeId)!;
      await writeFile(
        join(coderWt.path, "swarm_e2e.txt"),
        "merged from heterogeneous opencode swarm worker\n",
        "utf8",
      );
      execFileSync("git", ["add", "swarm_e2e.txt"], { cwd: coderWt.path });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Swarm E2E",
          "-c",
          "user.email=swarm@prismrover.local",
          "commit",
          "-m",
          "feat: add swarm_e2e.txt",
        ],
        { cwd: coderWt.path },
      );
      await daemon.rpcCall("swarm.post", {
        swarmId: swarm.session.id,
        fromMember: "coder",
        kind: "merge_request",
        text: "swarm_e2e.txt committed and ready for review",
      });

      // Preview diff in Right Pane Merge Readiness Queue, then click Confirm Merge
      const mergeQueue = page.getByTestId("swarm-merge-queue");
      await expect(mergeQueue).toContainText("coder");
      const preview = page.getByTestId("swarm-merge-preview-coder");
      const confirm = page.getByTestId("swarm-merge-confirm-coder");
      await expect(confirm).toHaveCount(0);
      for (const [dir, label] of [[mainWt.path, "Target"], [coderWt.path, "Source"]]) {
        const draft = join(dir, "pending.txt");
        await writeFile(draft, "must not merge this draft");
        await preview.click();
        await expect(mergeQueue).toContainText(label + " has local changes");
        await expect(confirm).toHaveCount(0);
        await expect(readFile(draft, "utf8")).resolves.toBe("must not merge this draft");
        await unlink(draft);
      }
      // One non-deliverable file must block the whole commit without exposing its body.
      const candidate = { cwd: coderWt.path };
      await writeFile(join(coderWt.path, ".env.test"), "excluded fixture value");
      execFileSync("git", ["add", "-f", ".env.test"], candidate);
      execFileSync("git", ["commit", "--amend", "--no-edit"], candidate);
      await preview.click();
      await expect(mergeQueue).toContainText("Review locally with Git");
      await expect(mergeQueue).not.toContainText("excluded fixture value");
      await expect(confirm).toHaveCount(0);
      execFileSync("git", ["rm", ".env.test"], candidate);
      execFileSync("git", ["commit", "--amend", "--no-edit"], candidate);
      await preview.click();
      await expect(mergeQueue).toContainText("swarm_e2e.txt");
      await expect(confirm).toBeVisible();

      await writeFile(join(coderWt.path, "later.txt"), "a new candidate change\n");
      execFileSync("git", ["add", "later.txt"], { cwd: coderWt.path });
      execFileSync("git", ["commit", "-qm", "Update after preview"], { cwd: coderWt.path });
      await confirm.click();
      await expect(mergeQueue).toContainText("Preview expired");
      await expect(confirm).toHaveCount(0);
      await expect(readFile(join(mainWt.path, "later.txt"))).rejects.toMatchObject({code:"ENOENT"});
      await page.getByTestId("swarm-merge-preview-coder").click();
      await expect(mergeQueue).toContainText("later.txt");
      await expect(mergeQueue).toContainText("Tests not run");
      await expect(mergeQueue).toContainText("Creates a merge commit");
      await mergeQueue.getByText("Review changes", { exact: true }).click();
      await expect(mergeQueue).toContainText("+a new candidate change");
      if (process.env.PRISM_EVIDENCE) {
        await page.screenshot({ path: join(process.env.PRISM_EVIDENCE, "swarm-review.png") });
      }
      await confirm.click();
      await expect
        .poll(async () => {
          try {
            return await readFile(join(mainWt.path, "swarm_e2e.txt"), "utf8");
          } catch {
            return "";
          }
        })
        .toContain("merged from heterogeneous opencode swarm worker");

      errors.assertClean();
    } finally {
      await fakeLlm.close();
      await daemon.cleanup(testInfo);
    }
  });
});
