import { expect, test, type Page } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import type { RpcResult } from "../../packages/protocol/schema";

async function start(page: Page, id: string) {
  await page.getByTestId("orchestration-new").click();
  await page.getByTestId("create-" + id).click();
}

test("130 · role and trigger edits survive a detour without activating a rule or launching a session", async ({
  page,
}) => {
  await withChat(page, async ({ host, api }) => {
    await page.getByTestId("nav-automations").click();
    for (const [kind, formId, name] of [
      ["bots", "bot-definition", "Auditor"],
      ["triggers", "trigger-editor", "Weekly checks"],
    ]) {
      await start(page, kind);
      const form = page.getByTestId(formId);
      const title =
        kind === "bots"
          ? form.getByPlaceholder("e.g., Security Auditor")
          : form.getByLabel("Trigger name");
      await title.fill(name);
      await form.getByRole("button", { name: "Undo" }).click();
      await expect(title).toHaveValue("");
      await form.getByRole("button", { name: "Redo" }).click();
      await expect(title).toHaveValue(name);
      await form.getByRole("button", { name: "Back to list" }).click();
      const drafts = page.getByTestId("design-drafts");
      await expect(drafts).toContainText("This window");
      await drafts.getByRole("button", { name: new RegExp(name) }).click();
      await form.getByRole("button", { name: "Save draft" }).click();
      await page.getByRole("button", { name: "Back to chat" }).click();
      await page.getByTestId("nav-automations").click();
      await expect(drafts).toContainText("This device");
      await drafts.getByRole("button", { name: new RegExp(name) }).click();
      await expect(title).toHaveValue(name);
      await form.getByRole("button", { name: "Back to list" }).click();
      await drafts.getByRole("button", { name: "Remove draft" }).click();
      await drafts.getByRole("button", { name: "Remove draft" }).click();
      await expect(drafts).toHaveCount(0);
    }
    expect((await host.rpcCall<RpcResult<"bot.list">>("bot.list")).bots).toHaveLength(0);
    expect(
      (await host.rpcCall<RpcResult<"automation.listTriggers">>("automation.listTriggers"))
        .triggers,
    ).toHaveLength(0);
    expect((await host.rpcCall<RpcResult<"thread.list">>("thread.list")).threads).toHaveLength(1);
    expect(api.requests).toHaveLength(0);
  });
});

test("130 · a chat schedule cannot silently retarget; enabling requires the original revision", async ({
  page,
}) => {
  await withChat(
    page,
    async ({ host, api, threadId }) => {
      const jobs = async () =>
        (await host.rpcCall<RpcResult<"thread.list">>("thread.list")).desk!.jobs;
      await page.getByTestId("nav-automations").click();
      await start(page, "schedule");
      const form = page.getByTestId("schedule-editor");
      const button = (name: string) => form.getByRole("button", { name, exact: true });
      const save = button("Save and enable");
      await expect(form).toContainText("Interaction tests");
      await expect(form).toContainText("New session");
      await expect(form).toContainText("Skip and record");
      await expect(form).toContainText(
        await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
      );
      await expect(page.getByTestId("trigger-panel")).toHaveCount(0);
      await form.getByPlaceholder("Task name").fill("Send status");
      await form.getByPlaceholder("Instructions").fill("Prepare status report.");
      await button("Save draft").click();
      expect(await jobs()).toEqual([]);
      const drafts = page.getByTestId("chat-schedules").getByTestId("design-drafts");
      await host.rpcCall("thread.setPolicy", { threadId, policy: "request_review" });
      await page.getByRole("button", { name: "Refresh triggers" }).click();
      await drafts.getByRole("button", { name: /Send status/ }).click();
      await expect(form).toContainText("Request approval");
      await expect(save).toBeDisabled();
      await button("Confirm destination").click();
      await save.click();
      const row = page.locator(".schedule-row");
      await expect(row).toContainText("Send status");
      const [j] = await jobs();
      expect(j).toMatchObject({
        mode: "session",
        threadId,
        every: "once",
        enabled: true,
        targetStatus: "bound",
        catchUp: false,
      });
      await row.getByRole("button", { name: "Run now" }).click();
      await row.getByRole("button", { name: "Cancel" }).click();
      await row.getByRole("button", { name: "Edit" }).click();
      await form.getByPlaceholder("Task name").fill("Edited offline");
      await host.rpcCall("desk.edit", {
        action: "job.pause",
        id: j.id,
        expectedRevision: j.revision,
      });
      await expect(save).toBeDisabled();
      await expect(form.getByRole("alert")).toContainText("schedule changed");
      await button("Save draft").click();
      expect((await jobs())[0]).toMatchObject({ name: "Send status", enabled: false });
      await expect(drafts).toContainText("Edited offline");
      await row.getByRole("button", { name: "Remove" }).click();
      await row.getByRole("button", { name: "Confirm removal" }).click();
      await expect(row).toHaveCount(0);
      await drafts.getByRole("button", { name: /Edited offline/ }).click();
      await expect(save).toBeDisabled();
      expect(await jobs()).toEqual([]);
      expect(api.requests).toHaveLength(0);
    },
    { policy: "auto" },
  );
});

test("130 · ineligible sources do not quietly fall back to another project or session", async ({
  page,
}) => {
  await withChat(page, async ({ api, create }) => {
    await create("Do not select me", { policy: "auto" });
    await page.getByTestId("nav-automations").click();
    await start(page, "schedule");
    const form = page.getByTestId("schedule-editor");
    await expect(form).toContainText("Choose an available session");
    await form.getByPlaceholder("Task name").fill("Empty");
    await form.getByPlaceholder("Instructions").fill("Keep in drafts");
    await expect(form.getByRole("button", { name: "Save and enable" })).toBeDisabled();
    await form.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByTestId("design-drafts")).toContainText("Empty");
    expect(api.requests).toHaveLength(0);
  });
});

test("130 · a rotated profile invalidates a saved schedule even if its ID and model stay the same", ({ page }) =>
  checkScheduleRecovery(page, "retry"));

test("130 · a delayed catalog notification can restore schedule review but cannot confirm or save", ({ page }) =>
  checkScheduleRecovery(page, "notification"));

async function checkScheduleRecovery(page: Page, recovery: "retry" | "notification") {
  let failReview = false;
  let holdNotifications = false;
  const delayed: (() => void)[] = [];
  let notify: (() => void) | undefined;
  let reviews = 0;
  let writes = 0;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const server = client.connectToServer();
    server.onMessage((raw) => {
      const event = JSON.parse(raw.toString());
      // A single profile write can emit profile_upsert, cache_refresh and
      // fs_watch. Only control the timing of the secondary notifications.
      if (holdNotifications && event.method === "providers.updated" &&
          ["cache_refresh", "fs_watch"].includes(event.params?.reason)) {
        delayed.push(() => client.send(raw));
        return;
      }
      client.send(raw);
    });
    client.onMessage((raw) => {
      const req = JSON.parse(raw.toString());
      if (req.method === "desk.edit") {
        if (req.params?.action === "job.save") writes++;
        if (req.params?.action === "job.review") {
          reviews++;
          // A warm cache may not emit a refresh. Deliver the same notification
          // on the reviewing connection without depending on the host cache.
          notify = () => client.send(JSON.stringify({
            jsonrpc: "2.0", method: "providers.updated",
            params: { reason: "cache_refresh", catalogOnly: true, instanceId: "" },
          }));
        }
        if (req.params?.action === "job.review" && failReview) {
          client.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              error: { code: -32603, message: "review unavailable" },
            }),
          );
          return;
        }
      }
      server.send(raw);
    });
  });
  await withChat(
    page,
    async ({ host, api, profileId }) => {
      await page.getByTestId("nav-automations").click();
      await start(page, "schedule");
      const form = page.getByTestId("schedule-editor");
      const button = (name: string) => form.getByRole("button", { name, exact: true });
      const enable = button("Save and enable");
      await form.getByPlaceholder("Task name").fill("Guard this");
      await form.getByPlaceholder("Instructions").fill("Summarize.");
      await expect(enable).toBeEnabled();
      await expect(form.locator(".trigger-destination")).toContainText("Primary");
      await button("Save draft").click();
      holdNotifications = true;
      failReview = true;
      await host.rpcCall("provider.upsertProfile", {
        id: profileId,
        name: "Different deployment",
        model: "fixture",
        protocol: "openai_compat",
        baseUrl: api.baseUrl + "/different",
        apiKey: "dummy",
      });
      await page
        .getByTestId("design-drafts")
        .getByRole("button", { name: /Guard this/ })
        .click();
      // The invalidation event and listProfiles response are separate frames.
      // Keep review unavailable until the editor is bound to the new revision.
      await expect(form.locator(".trigger-destination")).toContainText("Different deployment");
      await expect(form.getByRole("alert")).toContainText("cannot verify");
      await expect(enable).toBeDisabled();
      await expect(button("Confirm destination")).toHaveCount(0);
      await expect(button("Retry")).toBeVisible();
      const priorReviews = reviews;
      failReview = false;
      if (recovery === "retry") {
        await button("Retry").click();
      } else {
        if (!notify) throw new Error("Missing schedule review connection");
        notify();
      }
      await expect.poll(() => reviews).toBeGreaterThan(priorReviews);
      await expect(button("Retry")).toHaveCount(0);
      await expect(form.getByRole("alert")).toContainText("destination changed");
      await expect(form.locator(".trigger-destination")).toContainText("Different deployment");
      await expect(enable).toBeDisabled();
      expect(writes).toBe(0);
      expect(api.requests).toHaveLength(0);
      await button("Confirm destination").click();
      await expect(enable).toBeEnabled();
      holdNotifications = false;
      for (const send of delayed.splice(0)) send();
      // Re-key the live editor between review and submission, without changing sessions.
      await host.rpcCall("provider.upsertProfile", {
        id: profileId,
        name: "New deployment",
        model: "fixture",
        protocol: "openai_compat",
        baseUrl: api.baseUrl,
        apiKey: "dummy",
      });
      await expect(form.locator(".trigger-destination")).toContainText("New deployment");
      await expect(button("Confirm destination")).toBeVisible();
      await expect(enable).toBeDisabled();
      await expect(form.getByPlaceholder("Instructions")).toHaveValue("Summarize.");
      expect(writes).toBe(0);
      expect(api.requests).toHaveLength(0);
      await button("Confirm destination").click();
      await enable.click();
      await expect(page.locator(".schedule-row")).toContainText("Guard this");
      expect(writes).toBe(1);
    },
    { policy: "auto" },
  );
}

test("130 · a fresh schedule review cannot authorize a destination under a stale profile label", async ({
  page,
}) => {
  const held: (() => void)[] = [];
  let delaying = false;
  let reviews = 0;
  let writes = 0;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const server = client.connectToServer();
    const profiles = new Set<number>();
    const previews = new Set<number>();
    client.onMessage((raw) => {
      const req = JSON.parse(raw.toString());
      if (delaying && req.method === "provider.listProfiles") profiles.add(req.id);
      if (req.method === "desk.edit") {
        if (delaying && req.params?.action === "job.review") previews.add(req.id);
        if (req.params?.action === "job.save") writes++;
      }
      server.send(raw);
    });
    server.onMessage((raw) => {
      const res = JSON.parse(raw.toString());
      if (delaying && profiles.delete(res.id)) {
        held.push(() => client.send(raw));
        return;
      }
      if (previews.delete(res.id)) reviews++;
      client.send(raw);
    });
  });
  await withChat(
    page,
    async ({ host, api, profileId }) => {
      await page.getByTestId("nav-automations").click();
      await start(page, "schedule");
      const form = page.getByTestId("schedule-editor");
      const destination = form.locator(".trigger-destination");
      const enable = form.getByRole("button", { name: "Save and enable" });
      const confirm = form.getByRole("button", { name: "Confirm destination" });
      await form.getByPlaceholder("Task name").fill("Read back");
      await form.getByPlaceholder("Instructions").fill("Stay here.");
      await expect(destination).toContainText("Primary");
      await expect(enable).toBeEnabled();
      delaying = true;
      await host.rpcCall("provider.upsertProfile", {
        id: profileId,
        name: "New destination",
        model: "fixture",
        protocol: "openai_compat",
        baseUrl: api.baseUrl + "/other",
        apiKey: "dummy",
      });
      await expect.poll(() => held.length).toBeGreaterThan(0);
      await expect.poll(() => reviews).toBeGreaterThan(0);
      await expect(destination).toContainText("Primary");
      await expect(form.getByRole("alert")).toContainText("cannot verify");
      await expect(confirm).toHaveCount(0);
      await expect(enable).toBeDisabled();
      delaying = false;
      for (const send of held) send();
      await expect(destination).toContainText("New destination");
      await expect(confirm).toBeVisible();
      await expect(enable).toBeDisabled();
      await confirm.click();
      await expect(enable).toBeEnabled();
      expect(writes).toBe(0);
      expect(api.requests).toHaveLength(0);
    },
    { policy: "auto" },
  );
});
