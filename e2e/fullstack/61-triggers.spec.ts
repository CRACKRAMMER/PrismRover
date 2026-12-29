import { expect, test, type Page } from "@playwright/test";
import type {
  AutomationTrigger,
  RpcResult,
} from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";
import { pairDevice } from "../fixtures/proverd";
import {
  attachBrowserErrorCollector,
  seedLiveConnection,
} from "../fixtures/webServer";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";

async function open(page: Page) {
  await page.getByTestId("nav-automations").click();
  await page.getByTestId("automations-subtab-triggers").click();
  return page.getByTestId("trigger-panel");
}

test("61 · a published trigger keeps the selected checkout and API profile, only the host can resume", async ({
  page,
  browser,
}) => {
  await withChat(page, async ({ host, profileId, api }) => {
    const all = async () =>
      (
        await host.rpcCall<RpcResult<"automation.listTriggers">>(
          "automation.listTriggers",
        )
      ).triggers;
    const panel = await open(page);
    await page.getByTestId("orchestration-new").click();
    await page.getByTestId("create-triggers").click();
    const form = panel.getByTestId("trigger-editor");
    await form.getByLabel("Trigger name").fill("Daily summary");
    await form.getByLabel("Cron UTC").fill("77 42 30 2 *");
    const text = form.getByPlaceholder("What should the assistant do?");
    await text.fill("Summarize release blockers");
    const save = form.getByRole("button", { name: "Save and enable" });
    await expect(form).toContainText("fixture");
    await save.click();
    await expect(form.getByRole("alert")).toBeVisible();
    await expect(text).toHaveValue("Summarize release blockers");
    expect(await all()).toHaveLength(0);
    await form.getByLabel("Cron UTC").fill("0 0 30 11 *");
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "trigger-editor.png"),
      });
    await save.click();
    await expect(form).toHaveCount(0);
    const {
      worktrees: [tree],
    } = await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
    const [entry] = await all();
    expect(entry).toMatchObject({
      provider: "api",
      model: "fixture",
      mode: "session",
      repoId: tree.repoId,
      worktreeId: tree.id,
      enabled: true,
      profileId,
    });
    expect(entry.nextDue).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(entry.createdAt).toBeTruthy();
    expect(entry.lastRunAt).toBeFalsy();
    expect(JSON.stringify(entry)).not.toMatch(
      /receiverDigest|sourceCursor|baseUrl/,
    );
    const remote = await browser.newPage();
    const errors = attachBrowserErrorCollector(remote);
    try {
      const peer = await pairDevice(host, "Control");
      await seedLiveConnection(remote, {
        localHttpUrl: host.runtime.localHttpUrl,
        authToken: peer.token,
      });
      await remote.goto(new URL(page.url()).origin);
      const other = await open(remote);
      await expect(
        other.getByRole("button", { name: "New Trigger" }),
      ).toHaveCount(0);
      await expect(other.getByRole("button", { name: "Edit" })).toHaveCount(0);
      await remote.setViewportSize({ width: 390, height: 800 });
      await other.getByRole("button", { name: "Pause" }).click();
      await expect(other).toContainText("Paused");
      await expect(other.getByRole("button", { name: "Resume" })).toHaveCount(
        0,
      );
      await expect(panel).toContainText("Paused");
      await panel.getByRole("button", { name: "Resume" }).click();
      await expect(other).toContainText("Active");
      await panel.getByRole("button", { name: "Edit" }).click();
      await form.getByLabel("Trigger name").fill("Weekly summary");
      await save.click();
      await expect(other).toContainText("Weekly summary");
      expect((await all())[0].createdAt).toBe(entry.createdAt);
      await panel
        .getByRole("button", { name: "Remove Weekly summary" })
        .click();
      expect(await all()).toHaveLength(1);
      await panel.getByRole("button", { name: "Confirm removal" }).click();
      await expect(other).not.toContainText("Weekly summary");
      expect(await all()).toEqual([]);
      expect(api.requests).toHaveLength(0);
      errors.assertClean();
    } finally {
      await remote.close();
    }
  });
});

test("61 · a root file change starts exactly one new session in the selected checkout", async ({
  page,
}) => {
  test.setTimeout(48000);
  await withChat(page, async ({ host, api, repoPath, profileId, threadId }) => {
    await writeFile(join(repoPath, "metrics.csv"), "sales\n12\n");
    const {
      worktrees: [tree],
    } = await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
    const data = {
      kind: "file_watch",
      name: "Review metrics",
      worktreeId: tree.id,
      model: "fixture",
      profileId,
      provider: "api",
      prompt: "Review only the latest total",
      enabled: true,
      mode: "session",
    };
    const insert = async (spec: string) =>
      host.rpcCall<{ trigger: AutomationTrigger }>("automation.upsertTrigger", {
        trigger: { ...data, spec },
      });
    await expect(insert("../metrics.csv")).rejects.toThrow();
    await expect(insert(".env.json")).rejects.toThrow();
    await page
      .getByRole("button", { name: "Workspace overview", exact: true })
      .click();
    await page
      .getByRole("menu", { name: "Workspace overview" })
      .getByRole("menuitem", { name: "PR / CI" })
      .click();
    const panel = page.getByTestId("trigger-panel");
    await panel.getByRole("button", { name: "New Trigger" }).click();
    const editor = panel.getByTestId("trigger-editor");
    await editor.getByLabel("Trigger name").fill(data.name);
    await editor
      .locator(".rover-choice")
      .filter({ hasText: "Schedule · UTC" })
      .click();
    await page.getByText("File changes", { exact: true }).last().click();
    await editor.getByPlaceholder("report.csv").fill("metrics.csv");
    await editor
      .getByPlaceholder("What should the assistant do?")
      .fill(data.prompt);
    await editor.getByRole("button", { name: "Save and enable" }).click();
    await expect(editor).toHaveCount(0);
    const row = panel.locator(".trigger-row");
    await expect(row).toContainText("metrics.csv");
    expect(api.requests).toHaveLength(0);
    api.enqueue({ kind: "sse_text", chunks: ["Verified locally"] });
    await writeFile(join(repoPath, "metrics.csv"), "sales\n11\n");
    await expect.poll(() => api.requests.length, { timeout: 22000 }).toBe(1);
    const list = async () =>
      (await host.rpcCall<RpcResult<"thread.list">>("thread.list")).threads;
    const created = (await list()).find(
      (t) => t.id !== threadId && t.title.includes("Review metrics"),
    );
    expect(created).toMatchObject({
      provider: "api",
      profileId,
      model: "fixture",
      worktreeId: tree.id,
      policy: "auto",
    });
    expect(JSON.stringify(api.requests[0])).toContain(data.prompt);
    expect(JSON.stringify(api.requests[0])).not.toContain("sales\\n11");
    await row.getByRole("button", { name: "Pause" }).click();
    await expect(row).toContainText("Paused");
    expect(api.requests).toHaveLength(1);
  });
});

test("61 · signed loopback deliveries are deduplicated before session creation and keys retire with the rule", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, profileId }) => {
    const { createHmac } = await import("node:crypto");
    const {
      worktrees: [tree],
    } = await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
    const template = {
      id: "delivery-test",
      name: "Digest",
      kind: "webhook",
      spec: "local",
      repoId: tree.repoId,
      worktreeId: tree.id,
      prompt: "Classify this event",
      enabled: true,
      mode: "session",
      provider: "api",
      profileId,
      model: "fixture",
    };
    const save = async (t: object, confirmTarget = false) =>
      (
        await host.rpcCall<RpcResult<"automation.upsertTrigger">>(
          "automation.upsertTrigger",
          { trigger: t, confirmTarget },
        )
      ).trigger;
    const rule = await save(template);
    const key = async (action: string, expectedRevision = rule.revision) =>
      (
        await host.rpcCall<RpcResult<"bot.webhookConfig">>(
          "bot.webhookConfig",
          { triggerId: rule.id, action, expectedRevision },
        )
      ).config;
    await expect(key("rotate", "stale")).rejects.toThrow();
    const auth = await key("rotate");
    if (!auth.secret) throw Error("Failed to activate local webhook");
    const secret = auth.secret;
    const post = async (body: string, delivery?: string) => {
      const proof = createHmac("sha256", secret).update(body).digest("hex");
      const res = await fetch(auth.url, {
        method: "POST",
        headers: {
          [auth.headerName]: delivery ? "SHA256=" + proof.toUpperCase() : proof,
          ...(delivery ? { "X-PrismRover-Delivery": delivery } : {}),
        },
        body,
      });
      await res.arrayBuffer();
      return res.status;
    };
    const threads = async () =>
      (await host.rpcCall<RpcResult<"thread.list">>("thread.list")).threads
        .length;
    const before = await threads();
    const body = JSON.stringify({ event: "metric", id: "request-A" });
    api.enqueue({ kind: "sse_text", chunks: ["Event received"] });
    const statuses = await Promise.all([post(body), post(body, "another-id")]);
    expect(statuses.sort()).toEqual([202, 409]);
    await expect.poll(() => api.requests.length).toBe(1);
    expect(await threads()).toBe(before + 1);
    const latest = (
      await host.rpcCall<RpcResult<"automation.listTriggers">>(
        "automation.listTriggers",
      )
    ).triggers[0];
    expect(latest.lastRunAt).toBeTruthy();
    const renamed = await save({ ...rule, name: "Renamed" });
    expect(renamed).toMatchObject({
      createdAt: rule.createdAt,
      lastRunAt: latest.lastRunAt,
      lastStatus: latest.lastStatus,
    });
    expect((await key("get", renamed.revision)).enabled).toBe(true);
    await host.rpcCall("automation.pauseTrigger", {
      id: rule.id,
      expectedRevision: renamed.revision,
    });
    const [paused] = (
      await host.rpcCall<RpcResult<"automation.listTriggers">>(
        "automation.listTriggers",
      )
    ).triggers;
    await host.rpcCall("provider.upsertProfile", {
      id: profileId,
      name: "Changed",
      protocol: "openai_compat",
      baseUrl: api.baseUrl,
      model: "fixture-2",
      apiKey: "dummy",
    });
    await expect(save({ ...paused, enabled: true })).rejects.toThrow(
      /target changed/i,
    );
    const rebound = await save({ ...paused, enabled: true }, true);
    expect((await key("get", rebound.revision)).enabled).toBe(false);
    await key("rotate", rebound.revision);
    await host.rpcCall("automation.deleteTrigger", {
      id: rule.id,
      expectedRevision: rebound.revision,
    });
    const replacement = await save(template);
    expect((await key("get", replacement.revision)).enabled).toBe(false);
    expect(await post("event-B")).toBe(404);
    expect(await threads()).toBe(before + 1);
    expect(api.requests).toHaveLength(1);
  });
});
