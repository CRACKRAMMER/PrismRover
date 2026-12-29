import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect } from "@playwright/test";
import type { RpcResult } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@test.invalid",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: "file",
      },
    },
  ).trim();
}

test("66 · commit bound to the reviewed tree, branch and head, single delivery even with repeated requests", async ({
  page,
}) => {
  await withChat(page, async ({ host, repoPath }) => {
    const {
      worktrees: [wt],
    } = await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
    const worktreeId = wt.id,
      path = join(repoPath, "README.md");
    const head = () => git(repoPath, "rev-parse", "HEAD");
    const inspect = async () => {
      const { branch, headSha, indexTree } = await host.rpcCall<
        RpcResult<"git.status">
      >("git.status", { worktreeId });
      return { branch, headSha, indexTree };
    };
    const commit = (expected: unknown, operationId = randomUUID()) =>
      host.rpcCall<RpcResult<"git.commit">>("git.commit", {
        worktreeId,
        operationId,
        expected,
        message: "Reviewed only",
      });
    await writeFile(path, "planned\n");
    git(repoPath, "add", "README.md");
    const approved = await inspect();
    await writeFile(path, "newer edit\n");
    git(repoPath, "add", "README.md");
    await expect(commit(approved)).rejects.toThrow(/changed|review/);
    expect(head()).toBe(approved.headSha);
    const revised = await inspect();
    await expect(commit(undefined)).rejects.toThrow(/required|review/);
    git(repoPath, "switch", "-c", "other");
    await expect(commit(revised)).rejects.toThrow(/changed|review/);
    const moved = await inspect();
    git(
      repoPath,
      "commit",
      "--allow-empty",
      "--only",
      "-m",
      "external approval",
    );
    expect((await inspect()).indexTree).toBe(moved.indexTree);
    await expect(commit(moved)).rejects.toThrow(/changed|review/);
    const before = await inspect();
    const results = await Promise.allSettled([commit(before), commit(before)]);
    expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(git(repoPath, "rev-parse", "HEAD^")).toBe(before.headSha);
    expect(git(repoPath, "rev-parse", "HEAD^{tree}")).toBe(before.indexTree);
    await writeFile(path, "last\n");
    git(repoPath, "add", "README.md");
    const final = await inspect(),
      operationId = randomUUID();
    const original = await commit(final, operationId);
    expect(await commit(final, operationId)).toEqual(original);
    expect(await host.rpcCall("git.operation", { operationId })).toMatchObject({
      state: "done",
      result: { commitSha: head() },
    });
    await expect(commit(approved, operationId)).rejects.toThrow(
      /reserved|reuse|conflict/,
    );
    expect(git(repoPath, "rev-parse", "HEAD^")).toBe(final.headSha);
  });
});

test("66 · push only the reviewed commit to a named fixture remote, never the new tip on a retry", async ({
  page,
}) => {
  await withChat(page, async ({ host, repoPath }) => {
    const {
      worktrees: [wt],
    } = await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
    const worktreeId = wt.id;
    const remote = join(host.home, "local.git");
    git(repoPath, "init", "--bare", "-b", "main", remote);
    git(repoPath, "remote", "add", "origin", remote);
    const old = git(repoPath, "rev-parse", "HEAD");
    const push = (change: object = {}) =>
      host.rpcCall<RpcResult<"git.push">>("git.push", {
        worktreeId,
        branch: "main",
        commitSha: old,
        operationId: randomUUID(),
        ...change,
      });
    for (const param of [
      { remote },
      { remote: "unconfigured" },
      { branch: "different" },
      { commitSha: "" },
      { forceWithLease: true },
    ]) {
      await expect(push(param)).rejects.toThrow();
    }
    expect(git(remote, "for-each-ref")).toBe("");
    const operationId = randomUUID();
    const res = await push({ operationId });
    expect(res.pushed).toBe(true);
    expect(await host.rpcCall("git.operation", { operationId })).toMatchObject({
      state: "done",
      result: { pushed: true },
    });
    git(
      repoPath,
      "commit",
      "--allow-empty",
      "-m",
      "not part of the reviewed push",
    );
    expect(await push({ operationId })).toEqual(res);
    await expect(push()).rejects.toThrow(/HEAD changed/);
    expect(git(remote, "rev-parse", "main")).toBe(old);
  });
});

test("66 · staged rename resets both paths, push retries do not repeat the commit", async ({
  page,
}) => {
  test.setTimeout(45000);
  await withChat(page, async ({ host, repoPath }) => {
    const button = (name: string | RegExp) =>
      page.getByRole("button", { name, exact: true });
    git(repoPath, "mv", "README.md", "Guide.md");
    await page.getByRole("button", { name: /^Diff/ }).first().click();
    await button("Staged").click();
    await expect(page.getByText("Guide.md", { exact: true })).toBeVisible();
    await button("Unstage").click();
    await expect
      .poll(() => git(repoPath, "diff", "--cached", "--name-only"))
      .toBe("");
    expect(await readFile(join(repoPath, "Guide.md"), "utf8")).toContain(
      "PrismRover",
    );
    await button("Stage All").click();
    await expect(button("Unstage")).toBeVisible();
    await page.locator("textarea").last().fill("Move readme");
    await button(/Commit [^ ]+ Push/i).click();
    await button("Confirm staged changes").click();
    const retry = page.getByRole("button", { name: /Retry push only/ });
    await expect(retry).toBeVisible();
    const sha = git(repoPath, "rev-parse", "HEAD");
    expect(git(repoPath, "log", "-1", "--format=%s")).toBe("Move readme");
    const remote = join(host.home, "test.git");
    git(repoPath, "init", "--bare", "-b", "main", remote);
    git(repoPath, "remote", "add", "origin", remote);
    await expect(retry).toBeEnabled();
    await retry.click();
    await expect(retry).toHaveCount(0);
    expect(git(remote, "rev-parse", "main")).toBe(sha);
    expect(git(repoPath, "rev-list", "--count", "HEAD")).toBe("2");
  });
});

test("66 · unresolved conflicts have an explicit editor link and block bulk index actions", async ({
  page,
}) => {
  await withChat(page, async ({ host, repoPath }) => {
    const {
      worktrees: [wt],
    } = await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
    const worktreeId = wt.id;
    git(repoPath, "switch", "-c", "candidate");
    await writeFile(join(repoPath, "README.md"), "Candidate\n");
    git(repoPath, "commit", "-am", "alternate");
    git(repoPath, "switch", "main");
    await writeFile(join(repoPath, "README.md"), "Workspace\n");
    git(repoPath, "commit", "-am", "base");
    expect(() => git(repoPath, "merge", "candidate")).toThrow();
    const pending = git(repoPath, "ls-files", "--unmerged");
    const status = await host.rpcCall<RpcResult<"git.status">>("git.status", {
      worktreeId,
    });
    expect(status).toMatchObject({
      clean: false,
      files: [{ path: "README.md", conflict: "UU" }],
    });
    await page.getByRole("button", { name: /^Diff/ }).first().click();
    const conflicts = page.getByTestId("git-conflicts");
    await expect(conflicts).toContainText("README.md");
    await expect(
      page.getByRole("button", { name: "Stage All", exact: true }),
    ).toBeDisabled();
    await expect(
      host.rpcCall("git.stage", { worktreeId, all: true }),
    ).rejects.toThrow(/conflict/);
    expect(git(repoPath, "ls-files", "--unmerged")).toBe(pending);
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "git-conflict.png"),
        animations: "disabled",
      });
    await conflicts.getByRole("button", { name: "Mark resolved" }).click();
    await conflicts.getByRole("button", { name: "Confirm stage" }).click();
    await expect(
      page.getByText(/conflict markers remain/i).first(),
    ).toBeVisible();
    expect(git(repoPath, "ls-files", "--unmerged")).toBe(pending);
    await conflicts.getByRole("button", { name: /Open README/ }).click();
    await expect(
      page.getByText("<<<<<<< HEAD", { exact: false }).first(),
    ).toBeVisible();
  });
});

test("66 · dismiss a failed push after checkout drift without dropping the local commit", async ({
  page,
}) => {
  await withChat(page, async ({ repoPath }) => {
    await writeFile(join(repoPath, "note.md"), "my work");
    git(repoPath, "add", "--", "note.md");
    await page.getByRole("button", { name: /^Diff/ }).first().click();
    await expect(page.getByText("note.md", { exact: true })).toBeVisible();
    await page.locator("textarea").last().fill("Keep local");
    await page.getByRole("button", { name: /Commit [^ ]+ Push/i }).click();
    await page.getByRole("button", { name: "Confirm staged changes" }).click();
    const pending = page.getByTestId("pending-push");
    const retry = pending.getByRole("button", { name: /Retry push only/ });
    await expect(retry).toBeEnabled();
    const tip = git(repoPath, "rev-parse", "main");
    git(repoPath, "switch", "-c", "different");
    await page.getByRole("button", { name: "Unstaged", exact: true }).click();
    await expect(retry).toBeDisabled();
    await expect(pending).toContainText("branch or tip changed");
    await pending
      .getByRole("button", { name: "Dismiss push reminder" })
      .click();
    await expect(pending).toHaveCount(0);
    expect(git(repoPath, "rev-parse", "main")).toBe(tip);
    expect(git(repoPath, "show", "main:note.md")).toBe("my work");
  });
});
