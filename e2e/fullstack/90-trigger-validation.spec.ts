import { expect, test } from "@playwright/test";
import type { RpcResult } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";

async function fixture({
  host,
  profileId,
}: Parameters<Parameters<typeof withChat>[1]>[0]) {
  const {
    worktrees: [tree],
  } = await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
  const rule = {
    name: "Inspect metrics",
    kind: "file_watch",
    spec: "README.md",
    prompt: "Summarize changes",
    repoId: tree.repoId,
    worktreeId: tree.id,
    model: "fixture",
    profileId,
    provider: "api",
    mode: "session",
  };
  const save = (input: object, options: object = {}) =>
    host.rpcCall<RpcResult<"automation.upsertTrigger">>(
      "automation.upsertTrigger",
      {
        trigger: { ...rule, ...input },
        ...options,
      },
    );
  const all = async () =>
    (
      await host.rpcCall<RpcResult<"automation.listTriggers">>(
        "automation.listTriggers",
      )
    ).triggers;
  return { save, all };
}

test("90 · unattended triggers need an explicit boolean and unambiguous target fields", async ({
  page,
}) => {
  await withChat(page, async (context) => {
    const { save, all } = await fixture(context);
    for (const bad of [
      {},
      { enabled: null },
      { enabled: "false" },
      { enabled: 0 },
      { enabled: 1 },
      { enabled: true, mode: ["tree"] },
      { enabled: true, kind: 4 },
      { enabled: true, scheduleOrPattern: "another.md" },
      { enabled: true, triggerKind: "git_hook" },
      { enabled: true, instanceId: false },
      { enabled: true, threadId: {} },
      { enabled: true, model: 55 },
    ])
      await expect(save(bad)).rejects.toThrow(/invalid|explicit|conflicting/i);
    expect(await all()).toHaveLength(0);
    const { trigger } = await save({ enabled: false });
    expect(trigger.enabled).toBe(false);
    expect(context.api.requests).toHaveLength(0);
  });
});

test("90 · an unenforceable currency cap cannot silently become an unlimited trigger", async ({
  page,
}) => {
  await withChat(page, async (context) => {
    const { save, all } = await fixture(context);
    for (const maxBudgetUsd of ["0.01", "not a number", 2, false])
      await expect(save({ enabled: true, maxBudgetUsd })).rejects.toThrow(
        /budget|cap/i,
      );
    // A paused older rule may retain cap metadata. Neither a quick resume nor
    // a routine edit with an older client is consent to drop that safeguard.
    const { trigger } = await save({ enabled: false, maxBudgetUsd: "0.01" });
    const patch = { id: trigger.id, revision: trigger.revision, enabled: true };
    await expect(save(patch, { confirmTarget: true })).rejects.toThrow(
      /budget|cap/i,
    );
    await expect(save({ ...patch, maxBudgetUsd: null })).rejects.toThrow(
      /budget|cap/i,
    );
    expect(await all()).toMatchObject([
      { enabled: false, maxBudgetUsd: "0.01" },
    ]);
    await page.getByTestId("nav-automations").click();
    await page.getByTestId("automations-subtab-triggers").click();
    const panel = page.getByTestId("trigger-panel");
    await expect(panel.getByRole("button", { name: "Resume" })).toHaveCount(0);
    await panel
      .getByRole("button", { name: "Rebind" })
      .click({ timeout: 2200 });
    const editor = panel.getByTestId("trigger-editor");
    const confirm = editor.getByRole("button", { name: "Save and enable" });
    await expect(confirm).toBeDisabled();
    const acknowledge=editor.getByRole("checkbox",{name:/Remove the old USD limit/});
    await acknowledge.check();
    await editor.getByLabel("Trigger name").fill("Updated scope");
    await expect(acknowledge).not.toBeChecked();
    await expect(confirm).toBeDisabled();
    await editor.getByRole("button",{name:"Undo"}).click();
    await expect(acknowledge).not.toBeChecked();
    await acknowledge.check();
    await confirm.click();
    await expect(editor).toHaveCount(0);
    const [active] = await all();
    expect(active.enabled).toBe(true);
    expect(active.maxBudgetUsd ?? null).toBeNull();
    expect(context.api.requests).toHaveLength(0);
  });
});
