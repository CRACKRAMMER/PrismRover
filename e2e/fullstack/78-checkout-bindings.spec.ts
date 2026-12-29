import { execFileSync } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect } from "@playwright/test";
import type { Desk, RpcResult } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  }).trim();

for (const fault of ["branch", "replacement", "tree creation"] as const) {
  test(
    "78 · a schedule holds the actual checkout and never falls through on " +
      fault,
    async ({ page }) => {
      await withChat(page, async ({ host, api, repoPath, create }) => {
        const threadId = await create("Daily checks", {
          policy: "auto",
          model: "fixture",
        });
        const run = (p: object) =>
          host.rpcCall<RpcResult<"desk.edit">>("desk.edit", p);
        const modes =
          fault === "tree creation" ? ["tree"] : ["reuse", "session", "tree"];
        const claims = [];
        for (const mode of modes) {
          const job = {
            mode,
            threadId,
            name: "Daily checks " + mode,
            id: "check_" + mode,
            text: "Check latest changes",
            every: "daily",
            next: Math.floor(Date.now() / 1000) + 28800,
          };
          const { desk } = await run({ action: "job.save", job });
          const expectedRevision = desk!.jobs.find(
            (j) => j.id === job.id,
          )!.revision;
          claims.push({
            action: "job.run",
            id: job.id,
            expectedRevision,
            commandId: "verify_" + mode,
          });
        }
        if (fault === "branch")
          git(repoPath, "switch", "-q", "-c", "unreviewed");
        else if (fault === "replacement") {
          const moved = repoPath + "-original";
          await rename(repoPath, moved);
          git(moved, "clone", "--no-local", "-q", moved, repoPath);
        } else {
          await writeFile(
            join(repoPath, "prover.yaml"),
            "worktree:\n  baseDir: ../outside\n",
          );
          await writeFile(join(repoPath, "README.md"), "staged only\n");
          git(repoPath, "add", "README.md");
          await writeFile(join(repoPath, "README.md"), "uncommitted changes\n");
        }
        const state = async () => ({
          branch: git(repoPath, "symbolic-ref", "HEAD"),
          head: git(repoPath, "rev-parse", "HEAD"),
          index: await readFile(join(repoPath, ".git", "index")),
          body: await readFile(join(repoPath, "README.md")),
          trees: git(repoPath, "worktree", "list", "--porcelain"),
          threads: (
            await host.rpcCall<{ threads: { id: string }[] }>("thread.list")
          ).threads
            .map((th) => th.id)
            .sort(),
        });
        const before = await state();
        for (const claim of claims) {
          const result = await run(claim);
          const job = result.desk!.jobs.find((j) => j.id === claim.id)!;
          expect(job.history![0].result).toBe(
            fault === "tree creation" ? "tree_error" : "requires_binding",
          );
          if (fault !== "tree creation") expect(job.enabled).toBe(false);
          expect(await state()).toEqual(before);
          expect(api.requests).toHaveLength(0);
        }
      });
    },
  );
}

test("78 · changing branches while a message waits never delivers it to the other checkout", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, threadId, repoPath }) => {
    let release!: () => void;
    const waitBeforeFinish = new Promise<void>((r) => {
      release = r;
    });
    api.enqueue({ kind: "sse_text", chunks: ["Started"], waitBeforeFinish });
    api.enqueue({ kind: "sse_text", chunks: ["Manually confirmed"] });
    try {
      await host.rpcCall("thread.prompt", {
        threadId,
        text: "First message",
        requestId: "first-turn",
      });
      await expect.poll(() => api.requests.length).toBe(1);
      await host.rpcCall("desk.edit", {
        action: "queue",
        threadId,
        id: "on-main",
        commandId: "hold",
        prompt: { threadId, text: "Queued in main", mode: "execute" },
      });
      await expect(page.locator(".queue-row")).toHaveCount(1);
      git(repoPath, "switch", "-q", "-c", "other");
    } finally {
      release();
    }
    const state = async () =>
      (await host.rpcCall<{ desk: Desk }>("thread.list")).desk.sessions[
        threadId
      ].queue[0];
    await expect
      .poll(async () => (await state())?.state ?? "gone", { timeout: 12000 })
      .toBe("blocked");
    expect(api.requests).toHaveLength(1);
    const paused = page.getByRole("group", { name: "Queue paused" });
    await expect(paused).toContainText(/checkout|workspace/i);
    const review = paused.getByRole("button", { name: "Review destination" });
    const confirm = paused.getByRole("button", { name: "Confirm and resume" });
    await review.click();
    await expect(paused.locator("bdi")).toHaveText("other");
    git(repoPath, "switch", "-q", "main");
    await confirm.click();
    await expect(review).toBeVisible();
    expect((await state()).state).toBe("blocked");
    expect(api.requests).toHaveLength(1);
    await review.click();
    await expect(paused.locator("bdi")).toHaveText("main");
    await confirm.click();
    await expect(
      page.getByText("Manually confirmed", { exact: true }),
    ).toBeVisible();
    expect(api.requests).toHaveLength(2);
  });
});
