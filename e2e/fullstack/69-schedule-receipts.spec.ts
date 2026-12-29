import { test, expect } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import { pairDevice } from "../fixtures/proverd";
import type { RpcResult } from "../../packages/protocol/schema";

test("69 · manual schedule receipts survive retries without advancing the clock or giving control devices run access", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, create, profileId }) => {
    const peer = await pairDevice(host, "On call");
    const source = await create("Daily notes", {
      policy: "auto",
      model: "fixture",
    });
    const job = {
      id: "summary",
      threadId: source,
      name: "Morning update",
      text: "Update the notes",
      mode: "session",
      every: "daily",
      next: Math.floor(Date.now() / 1000) + 20000,
    };
    const desk = (params: object) =>
      host.rpcCall<RpcResult<"desk.edit">>("desk.edit", params);
    const target = { action: "job.review", threadId: source, scheduleMode: job.mode };
    await expect(peer.call("desk.edit", target)).rejects.toThrow();
    const { receiverHash, scheduleDestination } = await desk(target);
    expect(scheduleDestination).toMatchObject({
      threadId: source,
      profileId,
      profileRevision: expect.any(String),
      instanceId: "",
      provider: "api",
      model: "fixture",
    });
    expect(receiverHash).toMatch(/^[a-f0-9]{64}$/);
    const { desk: initial } = await desk({ action: "job.save", job, receiverHash });
    const run = {
      action: "job.run",
      id: job.id,
      expectedRevision: initial!.jobs[0].revision,
      commandId: "host-run",
    };
    await expect(peer.call("desk.edit", run)).rejects.toThrow();
    await expect(desk({ ...run, commandId: "" })).rejects.toThrow();
    await expect(desk({ ...run, expectedRevision: 0 })).rejects.toThrow(
      /changed/,
    );
    api.enqueue({ kind: "sse_text", chunks: ["Morning digest"] });
    const calls = await Promise.all([desk(run), desk(run)]);
    expect(calls.filter((c) => c.idempotentReplay)).toHaveLength(1);
    await expect.poll(() => api.requests.length).toBe(1);
    const receipt = await desk(run);
    const saved = receipt.desk!.jobs[0];
    expect(receipt.idempotentReplay).toBe(true);
    expect(saved.next).toBe(job.next);
    expect(saved.history).toHaveLength(1);
    expect(saved.history![0]).toMatchObject({
      manual: true,
      result: "accepted",
    });
    expect(saved.history![0].threadId).not.toBe(source);
    await expect(desk({ ...run, id: "different" })).rejects.toThrow(
      /bound|different/,
    );
    await page.getByTestId("nav-automations").click();
    await page.getByTestId("automations-subtab-triggers").click();
    const row = page.locator(".schedule-row").filter({ hasText: job.name });
    await expect(row).toContainText("Run history");
    await row.locator("summary").click();
    await expect(row).toContainText("Manual");
    api.enqueue({ kind: "sse_text", chunks: ["Second digest"] });
    await row.getByRole("button", { name: "Run now", exact: true }).click();
    const confirm = row.getByRole("button", { name: "Confirm run" });
    await expect(confirm).toBeVisible();
    expect(api.requests).toHaveLength(1);
    await confirm.click();
    await expect.poll(() => api.requests.length).toBe(2);
    await expect(row.locator("summary")).toContainText("2");
    const again = await desk(run);
    expect(again.desk!.jobs[0].next).toBe(job.next);
    expect(again.desk!.jobs[0].history).toHaveLength(2);
    const groups = await host.rpcCall<RpcResult<"group.list">>("group.list");
    expect(groups.groups.map((g) => g.name)).toEqual(["Morning update"]);
    expect(groups.members.map((m) => m.threadId).sort()).toEqual(
      again.desk!.jobs[0].history!.map((e) => e.threadId).sort(),
    );
    expect(new Set(again.desk!.jobs[0].history!.map((e) => e.runId)).size).toBe(
      2,
    );
    await host.rpcCall("provider.upsertProfile", {
      id: profileId,
      name: "Different",
      model: "other",
      protocol: "openai_compat",
      baseUrl: api.baseUrl,
      apiKey: "dummy",
    });
    const rotated = await desk(target);
    expect(rotated.receiverHash).not.toEqual(receiverHash);
    expect(rotated.scheduleDestination!.profileRevision).not.toEqual(scheduleDestination!.profileRevision);
    await expect(desk({
      action: "job.save", id: job.id, job, receiverHash,
      expectedRevision: again.desk!.jobs[0].revision,
    })).rejects.toThrow(/target changed/);
    await row.getByRole("button", { name: "Run now", exact: true }).click();
    await confirm.click();
    await expect(row).toContainText("Review target");
    await expect(
      row.getByRole("button", { name: "Run now", exact: true }),
    ).toHaveCount(0);
    const last = (await desk(run)).desk!.jobs[0];
    expect(last.history).toHaveLength(3);
    expect(last.history![0].result).toMatch(/^requires_binding/);
    expect(last.enabled).toBe(false);
    await page.getByTestId("automations-subtab-runs").click();
    const receipts = page.getByTestId("run-history").locator('[data-kind="job"]');
    await expect(receipts).toHaveCount(3);
    await expect(receipts.first()).toHaveAttribute("data-status","waiting");
    await expect(receipts.first()).toContainText("Review target");
    await expect(receipts.locator(".activity-status")).toHaveText(["Review target","Accepted","Accepted"]);
    await expect(page.locator('[data-kind="job"][data-status="sent"]')).toHaveCount(2);
    expect(api.requests).toHaveLength(2);
  });
});
