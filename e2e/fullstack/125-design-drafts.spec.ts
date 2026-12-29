import { test, expect } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withChat } from "../fixtures/chat";
import type {
  ApiProfile,
  RacingSnapshot,
  Worktree,
  DurableWorkflowView,
  SwarmSession,
  SwarmSnapshot,
} from "../../packages/protocol/schema";

test("125 · undo, leave, resume and save an unfinished workflow without publishing or losing a conflicting edit", async ({
  page,
}) => {
  await withChat(page, async ({ host, api }) => {
    const {
      worktrees: [tree],
    } = await host.rpcCall<{ worktrees: Worktree[] }>("worktree.list");
    const workflows = async () =>
      (await host.rpcCall<{ workflows: DurableWorkflowView[] }>("workflow.list")).workflows;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await page.getByTestId("nav-automations").click();
    await page.getByTestId("orchestration-new").click();
    await page.getByTestId("create-workflows").click();
    const name = page.getByLabel("Workflow name");
    await name.fill("Only on my device");
    await name.fill("New decision");
    await button("Undo").click();
    await expect(name).toHaveValue("Only on my device");
    await button("Redo").click();
    await expect(name).toHaveValue("New decision");
    await expect(page.getByTestId("automations-subtabs")).toHaveCount(0);
    await button("Back to chat").click();
    await page.getByTestId("nav-automations").click();
    await page.getByTestId("automations-subtab-workflows").click();
    const drafts = page.getByTestId("design-drafts");
    await drafts.getByText("New decision", { exact: true }).click();
    await expect(name).toHaveValue("New decision");
    await button("Save draft").click();
    await expect(drafts).toContainText("This device");
    expect(await workflows()).toHaveLength(0);
    await drafts.getByText("New decision", { exact: true }).click();
    await button("Add step").click();
    await button("Add Review").click();
    await page.getByLabel("Review question").fill("Read changes?");
    await button("Save workflow").click();
    await expect(drafts).toHaveCount(0);
    const [flow] = await workflows();
    await button("Edit · New decision").click();
    await name.fill("Local rename");
    await host.rpcCall("workflow.upsert", {
      id: flow.id,
      expectedVersion: flow.version,
      steps: flow.steps,
      repoId: tree.repoId,
      name: "Another window",
    });
    await button("Save workflow").click();
    await expect(page.getByTestId("workflow-studio").getByRole("alert")).toBeVisible();
    await expect(name).toHaveValue("Local rename");
    await button("Make a copy").click();
    await button("Save workflow").click();
    await expect
      .poll(async () => (await workflows()).map((w) => w.name).sort())
      .toEqual(["Another window", "Local rename"]);
    expect((await host.rpcCall<{ runs: unknown[] }>("workflow.runs")).runs).toHaveLength(0);
    expect(api.requests).toHaveLength(0);
  });
});

test("125 · Swarm draft review pins the checkout, never starts on stale input, then launches the lead once", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, repoPath }) => {
    const list = async () => (await host.rpcCall<{ swarms: SwarmSession[] }>("swarm.list")).swarms;
    const file = join(repoPath, "README.md");
    await writeFile(file, "approved version\n");
    await writeFile(join(repoPath, "untracked.md"), "ask first\n");
    await writeFile(join(repoPath, ".env"), "E2E_DUMMY=private\n");
    await page.getByTestId("nav-automations").click();
    await page.getByTestId("orchestration-new").click();
    await page.getByTestId("create-swarm").click();
    const form = page.getByTestId("swarm-create-form");
    await form.getByLabel("Team name").fill("Compare leads");
    await form.getByLabel("Shared goal").fill("Read the fixture");
    await form.getByLabel("Turn limit").fill("1.5");
    const review = page.getByTestId("swarm-review");
    await expect(review).toBeDisabled();
    await form.getByLabel("Turn limit").fill("8");
    await form.getByRole("button", { name: "Save draft" }).click();
    await page.getByTestId("design-drafts").getByText("Compare leads").click();
    expect(await list()).toHaveLength(0);
    await review.click();
    const plan = page.getByTestId("swarm-preflight");
    await plan.getByText(/Include local changes/).click();
    await expect(plan).toContainText("README.md");
    await expect(plan).toContainText("untracked.md");
    await expect(plan).not.toContainText(".env");
    await writeFile(file, "newer content\n");
    const launch = page.getByTestId("swarm-launch");
    await launch.click();
    await expect(form.getByRole("alert")).toBeVisible();
    await expect(form.getByLabel("Team name")).toHaveValue("Compare leads");
    expect(await list()).toHaveLength(0);
    expect(api.requests).toHaveLength(0);
    await review.click();
    await expect(launch).toBeEnabled();
    await launch.click();
    await expect(page.getByTestId("swarm-member-lead")).toBeVisible();
    await expect.poll(() => api.requests.length).toBe(1);
    const sessions = await list();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].usedTurns).toBe(1);
    const { swarm } = await host.rpcCall<{ swarm: SwarmSnapshot }>("swarm.get", {
      swarmId: sessions[0].id,
    });
    const worker = swarm.members.find((m) => m.name === "worker-1")!;
    expect(worker.turnCount).toBe(0);
    const { worktrees } = await host.rpcCall<{ worktrees: Worktree[] }>("worktree.list");
    const dir = worktrees.find((w) => w.id === worker.worktreeId)!.path;
    expect(dir).not.toBe(repoPath);
    expect(await readFile(join(dir, "README.md"), "utf8")).toBe("newer content\n");
    for (const skipped of [".env", "untracked.md"])
      await expect(readFile(join(dir, skipped), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });
});

test("125 · changing a reviewed member's API endpoint cannot start a team or copy any files", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, profileId }) => {
    const listTrees = async () =>
      (await host.rpcCall<{ worktrees: Worktree[] }>("worktree.list")).worktrees;
    const [tree] = await listTrees();
    const { profiles } = await host.rpcCall<{ profiles: ApiProfile[] }>("provider.listProfiles");
    const old = profiles.find((p) => p.id === profileId)!;
    const { stamp } = await host.rpcCall<RacingSnapshot>("racing.snapshot", {
      repoId: tree.repoId,
      worktreeId: tree.id,
    });
    const { profile: fresh } = await host.rpcCall<{ profile: ApiProfile }>(
      "provider.upsertProfile",
      {
        id: profileId,
        name: "Primary",
        model: "fixture",
        apiKey: "dummy",
        protocol: "openai_compat",
        baseUrl: api.baseUrl + "/replacement",
      },
    );
    expect(fresh.updatedAt).not.toEqual(old.updatedAt);
    const leader = {
      name: "lead",
      provider: "api",
      model: "fixture",
      profileId,
      profileRevision: fresh.updatedAt,
    };
    const member = { ...leader, name: "dev", workspaceMode: "worktree", brief: "Run checks" };
    const draft = {
      baseWorktreeId: tree.id,
      includePaths: [],
      snapshotStamp: stamp,
      startCoordinator: true,
      goal: "Review",
      title: "A draft",
      coordinator: leader,
      members: [member],
    };
    await expect(host.rpcCall("swarm.create", { ...draft, maxTurns: 1 })).rejects.toThrow(
      /turn budget/i,
    );
    for (const profileRevision of [old.updatedAt, "", undefined]) {
      await expect(
        host.rpcCall("swarm.create", { ...draft, members: [{ ...member, profileRevision }] }),
      ).rejects.toThrow(/profile changed/i);
      await expect(
        host.rpcCall("swarm.create", { ...draft, coordinator: { ...leader, profileRevision } }),
      ).rejects.toThrow(/profile changed/i);
    }
    expect((await host.rpcCall<{ swarms: SwarmSession[] }>("swarm.list")).swarms).toEqual([]);
    expect((await listTrees()).map((t) => t.id)).toEqual([tree.id]);
    expect(api.requests).toHaveLength(0);
  });
});
