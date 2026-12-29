import { test, expect } from "@playwright/test";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pairDevice } from "../fixtures/proverd";
import { withChat } from "../fixtures/chat";
import type {
  AutomationTrigger,
  RpcResult,
} from "../../packages/protocol/schema";

test("60 · paired controllers may pause schedules but cannot install or reactivate unattended actions", async ({
  page,
}) => {
  await withChat(page, async ({ host, profileId }) => {
    const control = await pairDevice(host, "Control");
    const reader = await pairDevice(host, "Read", "view");
    const {
      worktrees: [tree],
    } = await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
    const trigger = {
      id: "scope-trigger",
      repoId: tree.repoId,
      worktreeId: tree.id,
      kind: "cron",
      spec: "1 2 3 4 *",
      name: "Only on host",
      provider: "api",
      model: "fixture",
      profileId,
      prompt: "Local fixture",
      enabled: true,
      mode: "session",
    };
    const save = async (body: object) =>
      (
        await host.rpcCall<{ trigger: AutomationTrigger }>(
          "automation.upsertTrigger",
          { trigger: body },
        )
      ).trigger;
    const a = await save(trigger);
    const current = await save({ ...a, name: "Audit on host" });
    expect(current.revision).toBeTruthy();
    expect(current.revision).not.toBe(a.revision);
    for (const device of [reader, control]) {
      expect(
        (
          await device.call<{ triggers: AutomationTrigger[] }>(
            "automation.listTriggers",
          )
        ).triggers[0].name,
      ).toBe("Audit on host");
      for (const [method, params] of [
        ["automation.upsertTrigger", { trigger: current }],
        [
          "automation.deleteTrigger",
          { id: a.id, expectedRevision: current.revision },
        ],
        ["repo.trustSetup", { repoId: tree.repoId, sha256: "no" }],
        [
          "worktree.create",
          { repoId: tree.repoId, branch: "deny-setup", runSetupCommands: true },
        ],
        [
          "worktree.create",
          { repoId: tree.repoId, branch: "deny-legacy", trustSetup: true },
        ],
        ["bot.upsert", { name: "long-lived", provider: "api", profileId }],
        ["bot.delete", { id: "any" }],
        ["desk.edit", { action: "job.save", job: { name: "unauthorized" } }],
        ["desk.edit", { action: "job.resume", id: "unauthorized" }],
        ["desk.edit", { action: "job.delete", id: "unauthorized" }],
      ] as const) {
        await expect(device.call(method, params), method).rejects.toThrow(
          /-3200[13]|permission|not allowed|denied|local owner|forbidden/i,
        );
      }
    }
    const pause = { id: a.id, expectedRevision: current.revision };
    await expect(
      reader.call("automation.pauseTrigger", pause),
    ).rejects.toThrow();
    await expect(
      control.call("automation.pauseTrigger", {
        ...pause,
        expectedRevision: a.revision,
      }),
    ).rejects.toThrow(/changed/);
    expect(
      await control.call("automation.pauseTrigger", {
        ...pause,
        enabled: true,
        prompt: "ignored",
      }),
    ).toMatchObject({ paused: true });
    const [{ revision, enabled, prompt }] = (
      await host.rpcCall<RpcResult<"automation.listTriggers">>(
        "automation.listTriggers",
      )
    ).triggers;
    expect(enabled).toBe(false);
    expect(prompt).toBe("Local fixture");
    await expect(
      control.call("automation.pauseTrigger", pause),
    ).rejects.toThrow(/changed/);
    await expect(save(current)).rejects.toThrow(/changed/);
    expect(await save({ ...current, revision })).toMatchObject({
      enabled: true,
    });
    expect(
      (await host.rpcCall<RpcResult<"worktree.list">>("worktree.list"))
        .worktrees,
    ).toHaveLength(1);
  });
});

test("60 · tool-created schedules require a single explicit owner decision, including full access", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId }) => {
    const control = await pairDevice(host, "Control");
    const request = () =>
      host
        .rpcCall("rover.metaTool", {
          threadId,
          tool: "rover_create_schedule",
          args: { name: "Hourly report", prompt: "test", spec: "5 6 7 8 *" },
        })
        .then(
          () => true,
          () => false,
        );
    const actions = async () =>
      (
        await host.rpcCall<{
          permissions: {
            id: string;
            single: boolean;
            status: string;
            actionKind: string;
          }[];
        }>("permission.list", { status: "pending" })
      ).permissions.filter((p) => p.status === "pending");
    for (const decision of ["deny", "allow_once"]) {
      const result = request();
      await expect.poll(async () => (await actions()).length).toBe(1);
      const [action] = await actions();
      expect(action).toMatchObject({
        single: true,
        actionKind: "host_automation",
      });
      const params = { permissionId: action.id, decision: "allow_once" };
      await expect(control.call("permission.resolve", params)).rejects.toThrow(
        /host/,
      );
      await expect(
        host.rpcCall("permission.resolve", {
          ...params,
          decision: "allow_always",
        }),
      ).rejects.toThrow();
      expect((await actions())[0].id).toBe(action.id);
      await host.rpcCall("permission.resolve", { ...params, decision });
      expect(await result).toBe(decision === "allow_once");
      expect(
        (
          await host.rpcCall<RpcResult<"automation.listTriggers">>(
            "automation.listTriggers",
          )
        ).triggers.length,
      ).toBe(decision === "allow_once" ? 1 : 0);
    }
  });
});

test("60 · paired desk pause is revision bound, job scope is checked and changed profiles need fresh local review", async ({
  page,
  browser,
}) => {
  await withChat(page, async ({ host, api, create, profileId, threadId }) => {
    const peer = await pairDevice(host, "Companion");
    const read = await pairDevice(host, "Reader", "view");
    const source = await create("Planning", {
      policy: "auto",
      model: "fixture",
      reasoningEffort: "medium",
    });
    const readJob = async () =>
      (await host.rpcCall<RpcResult<"thread.list">>("thread.list")).desk!
        .jobs[0];
    const job = {
      id: "revision-aware",
      threadId: source,
      name: "Follow up",
      text: "Inspect",
      mode: "session",
      every: "once",
      next: Math.floor(Date.now() / 1000) + 700,
    };
    const edit = (extra: object) => host.rpcCall("desk.edit", extra);
    await expect(
      edit({ action: "job.save", job: { ...job, threadId } }),
    ).rejects.toThrow(/full access|session/);
    await expect(
      edit({ action: "job.save", job: { ...job, worktreeId: "stale" } }),
    ).rejects.toThrow();
    await edit({ action: "job.save", job });
    const saved = await readJob();
    expect(saved).toMatchObject({
      enabled: true,
      targetStatus: "bound",
      profileId,
      model: "fixture",
      provider: "api",
      reasoningEffort: "medium",
    });
    await expect(edit({ action: "job.save", job })).rejects.toThrow(
      /duplicate/,
    );
    const pause = {
      action: "job.pause",
      id: job.id,
      expectedRevision: saved.revision,
    };
    await expect(read.call("desk.edit", pause)).rejects.toThrow();
    await edit({
      ...pause,
      action: "job.save",
      job: { ...job, name: "After review" },
    });
    await expect(peer.call("desk.edit", pause)).rejects.toThrow(/changed/);
    expect((await readJob()).enabled).toBe(true);
    const remote = await browser.newPage();
    const { seedLiveConnection, attachBrowserErrorCollector } = await import(
      "../fixtures/webServer"
    );
    const errors = attachBrowserErrorCollector(remote);
    try {
      await seedLiveConnection(remote, {
        localHttpUrl: host.runtime.localHttpUrl,
        authToken: peer.token,
      });
      await remote.goto(new URL(page.url()).origin);
      for (const p of [page, remote]) {
        await p.getByTestId("nav-automations").click();
        await p.getByTestId("automations-subtab-triggers").click();
        await expect(p.locator(".schedule-row")).toContainText("After review");
      }
      const r = remote.locator(".schedule-row");
      await expect(r.getByRole("button", { name: "Edit" })).toHaveCount(0);
      await r.getByRole("button", { name: "Pause", exact: true }).click();
      await expect(r).toContainText("Paused");
      await expect(r.getByRole("button", { name: "Resume" })).toHaveCount(0);
      await expect(page.locator(".schedule-row")).toContainText("Paused");
      const resume = {
        action: "job.resume",
        id: job.id,
        expectedRevision: (await readJob()).revision,
      };
      await expect(peer.call("desk.edit", resume)).rejects.toThrow();
      await host.rpcCall("provider.upsertProfile", {
        id: profileId,
        name: "Changed",
        protocol: "openai_compat",
        baseUrl: api.baseUrl,
        model: "fixture-2",
        apiKey: "dummy",
      });
      await expect(edit(resume)).rejects.toThrow(/changed|review/i);
      await edit({ ...resume, action: "job.save", job });
      expect((await readJob()).enabled).toBe(true);
      expect(api.requests).toHaveLength(0);
      errors.assertClean();
    } finally {
      await remote.close();
    }
  });
});

test("60 · host setup approval runs the reviewed command and reaps redirected helpers", async ({
  page,
}) => {
  test.skip(process.platform === "win32", "The fixture uses a POSIX shell");
  await withChat(page, async ({ host, repoPath }) => {
    const { worktrees: [base] } =
      await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
    // Redirect both pipes. The command can complete successfully while a
    // background helper still lives. Release that helper only after the RPC.
    const command = [
      "(touch ready; for i in 1 2 3 4 5 6 7 8; do",
      "if test -e release; then touch escaped; exit; fi; sleep 0.1;",
      "done) </dev/null >/dev/null 2>&1 &",
      "while ! test -e ready; do sleep 0.02; done; printf setup-complete",
    ].join(" ");
    await writeFile(
      join(repoPath, "prover.yaml"),
      JSON.stringify({ worktree: { setupCommands: [command] } }),
    );
    const { worktree, setupTrustRequired } = await host.rpcCall<
      RpcResult<"worktree.create">
    >("worktree.create", {
      repoId: base.repoId,
      branch: "check-setup-owner",
      runSetupCommands: true,
    });
    expect(setupTrustRequired?.commands).toEqual([command]);
    const ready = join(worktree.path, "ready");
    await expect(access(ready)).rejects.toMatchObject({ code: "ENOENT" });
    const approval = {
      repoId: base.repoId,
      worktreeId: worktree.id,
      sha256: setupTrustRequired!.sha256,
    };
    const controller = await pairDevice(host, "Controller");
    await expect(controller.call("repo.trustSetup", approval)).rejects.toThrow(
      /-3200[13]|permission|not allowed|denied|local owner|forbidden/i,
    );
    await expect(access(ready)).rejects.toMatchObject({ code: "ENOENT" });
    const outcome = await host.rpcCall<RpcResult<"repo.trustSetup">>(
      "repo.trustSetup", approval,
    );
    expect(outcome.trusted).toBe(true);
    expect(outcome.setupLogs?.[0]).toMatch(/\nsetup-complete\s*$/);
    await access(ready);
    await writeFile(join(worktree.path, "release"), "");
    await new Promise((resolve) => setTimeout(resolve, 950));
    await expect(access(join(worktree.path, "escaped"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});
