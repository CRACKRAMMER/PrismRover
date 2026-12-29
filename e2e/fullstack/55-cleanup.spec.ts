import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import type { RpcResult } from "../../packages/protocol/schema";

test("55 · cleanup shows only safe targets, confirms once and refuses changed previews", async ({
  page,
}) => {
  await withChat(page, async ({ host, repoPath }) => {
    const write = async (name: string, content = name) => {
      const file = join(repoPath, name);
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, content);
    };
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: repoPath,
        env: {
          HOME: host.home,
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: "1",
        },
      });
    await write("build/source.ts");
    await write("dist/branch/.git", "gitdir: missing");
    await write("target/output.bin");
    await write("dist/kept");
    git("add", "build/source.ts");
    git("commit", "-qm", "tracked directory");
    git("rm", "--cached", "build/source.ts");
    const analysis = async () =>
      (
        await host.rpcCall<RpcResult<"worktree.spaceAnalysis">>(
          "worktree.spaceAnalysis",
        )
      ).reports.flatMap((r) => r.entries)[0];
    const item = await analysis();
    expect(item.artifacts.map((p) => p.relPath)).toEqual(["target"]);
    for (const args of [
      { mode: "prune_artifacts" },
      { expectedRevision: item.revision },
      { expectedRevision: item.revision, mode: "" },
    ]) {
      await expect(
        host.rpcCall("worktree.cleanupExecute", {
          worktreeId: item.worktreeId,
          ...args,
        }),
      ).rejects.toThrow();
    }
    await page.keyboard.press("Control+k");
    const dialog = page.locator("dialog[open]");
    await dialog
      .getByText(/Worktree Disk Space & Safe Cleanup/i)
      .first()
      .click();
    const prune = dialog.getByRole("button", { name: /Prune artifacts/ });
    await prune.click();
    const preview = page.getByTestId("cleanup-confirm");
    await expect(preview.getByText("target/", { exact: true })).toBeVisible();
    await expect(preview.getByText(/build\/|dist\//)).toHaveCount(0);
    if (process.env.PRISM_EVIDENCE)
      await dialog.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "cleanup.png"),
      });
    await preview.getByRole("button", { name: "Back" }).click();
    await prune.click();
    await write("target/later.txt");
    const confirm = preview.getByRole("button", { name: "Confirm cleanup" });
    await confirm.click();
    await expect(dialog.getByRole("alert")).toContainText(/expired/i);
    expect(await readFile(join(repoPath, "target/later.txt"), "utf8")).toBe(
      "target/later.txt",
    );
    await dialog.getByRole("button", { name: "Refresh" }).click();
    await prune.click();
    await expect(preview.getByText(/2 files/)).toBeVisible();
    await confirm.click();
    await expect(preview).toBeHidden();
    await expect(dialog.getByText("Primary", { exact: true })).toBeVisible();
    await expect(prune).toHaveCount(0);
    for (const file of ["build/source.ts", "dist/kept"]) {
      expect(await readFile(join(repoPath, file), "utf8")).toBe(file);
    }
    await expect(
      readFile(join(repoPath, "target/output.bin")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect((await analysis()).artifactBytes).toBe(0);
  });
});

test("55 · an armed automation prevents removal and pruning until disabled", async ({
  page,
}) => {
  await withChat(page, async ({ host, profileId }) => {
    const {
      worktrees: [primary],
    } = await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
    const { worktree: wt } = await host.rpcCall<RpcResult<"worktree.create">>(
      "worktree.create",
      { repoId: primary.repoId, branch: "hold-trigger", baseBranch: "main" },
    );
    await mkdir(join(wt.path, "target"));
    await writeFile(join(wt.path, "target", "saved.txt"), "keep me");
    const find = async () =>
      (
        await host.rpcCall<RpcResult<"worktree.spaceAnalysis">>(
          "worktree.spaceAnalysis",
        )
      ).reports[0].entries.find((e) => e.worktreeId === wt.id)!;
    const before = await find();
    const trigger = {
      name: "Guard active binding",
      id: "cleanup-binding",
      worktreeId: wt.id,
      repoId: wt.repoId,
      mode: "session",
      provider: "api",
      profileId,
      model: "fixture",
      triggerKind: "webhook",
      scheduleOrPattern: "local",
      prompt: "Inspect changes",
    };
    const saved = await host.rpcCall<{ trigger: { revision: string } }>(
      "automation.upsertTrigger",
      {
        trigger: { ...trigger, enabled: true },
      },
    );
    const blocked = await find();
    expect(blocked.canPruneArtifacts).toBe(false);
    expect(blocked.holds.map((h) => h.code)).toContain("pending_workflow_hold");
    await expect(
      host.rpcCall("worktree.cleanupExecute", {
        worktreeId: wt.id,
        mode: "prune_artifacts",
        expectedRevision: before.revision,
      }),
    ).rejects.toThrow(/hold/i);
    const remove = () =>
      host.rpcCall("worktree.remove", { worktreeId: wt.id, force: true });
    await expect(remove()).rejects.toThrow(/workflow|schedule/i);
    expect(await readFile(join(wt.path, "target/saved.txt"), "utf8")).toBe(
      "keep me",
    );
    await host.rpcCall("automation.upsertTrigger", {
      trigger: { ...trigger, revision: saved.trigger.revision, enabled: false },
    });
    expect((await find()).canPruneArtifacts).toBe(true);
    expect(await remove()).toMatchObject({ removed: true });
  });
});

test("55 · manual removal refuses a switched checkout, preserves unrelated records and unmerged branches", async ({
  page,
}) => {
  await withChat(page, async ({ host, repoPath }) => {
    const {
      worktrees: [primary],
    } = await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
    const branch = "remove-after-review";
    const { worktree: wt } = await host.rpcCall<RpcResult<"worktree.create">>(
      "worktree.create",
      {
        repoId: primary.repoId,
        branch,
        baseBranch: "main",
      },
    );
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
          HOME: host.home,
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: "1",
        },
      }).trim();
    const remove = (force = false, deleteBranch = true) =>
      host.rpcCall("worktree.remove", {
        worktreeId: wt.id,
        force,
        deleteBranch,
      });
    git(wt.path, "switch", "-c", "different-checkout");
    const data = join(wt.path, "active.md");
    await writeFile(data, "branch changed");
    await expect(remove(true)).rejects.toThrow(/branch|checkout/);
    expect(await readFile(data, "utf8")).toBe("branch changed");
    expect(git(repoPath, "rev-parse", "--verify", branch)).toBe(
      git(repoPath, "rev-parse", "main"),
    );
    git(wt.path, "switch", branch);
    git(wt.path, "add", "active.md");
    git(wt.path, "commit", "-qm", "not merged");
    await expect(remove()).rejects.toThrow(/merge|branch/i);
    const tip = git(wt.path, "rev-parse", "HEAD");
    git(repoPath, "config", "gc.worktreePruneExpire", "now");
    const other = join(host.home, "offline");
    git(repoPath, "worktree", "add", "-q", "-b", "elsewhere-work", other);
    await rename(other, other + "-offline");
    expect(await remove(false, false)).toMatchObject({ removed: true });
    expect(git(repoPath, "rev-parse", "--verify", branch)).toBe(tip);
    expect(git(repoPath, "worktree", "list", "--porcelain")).toContain(
      "refs/heads/elsewhere-work",
    );
  });
});
