import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import {
  startIsolatedProverd,
  type IsolatedProverd as Host,
} from "../fixtures/proverd";
import { createTempGitRepo } from "../fixtures/gitRepo";
import type { RpcMethodMap } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";

type Out<K extends keyof RpcMethodMap> = RpcMethodMap[K]["result"];
async function workspace(host: Host, title: string) {
  const repo = await createTempGitRepo(host.home, title);
  await host.rpcCall("repo.add", { path: repo.path });
  const {
    worktrees: [wt],
  } = await host.rpcCall<Out<"worktree.list">>("worktree.list");
  return { worktreeId: wt.id, repoId: wt.repoId };
}

test("86 · a portable conversation has independent authorization, persistent source lock and monotonic local replay", async () => {
  const src = await startIsolatedProverd();
  const dest = await startIsolatedProverd();
  try {
    const first = await workspace(src, "origin");
    const second = await workspace(dest, "destination");
    const items = [
      { role: "user", text: "Keep the March totals." },
      { role: "assistant", text: "March is final." },
    ];
    await expect(
      src.rpcCall("thread.import", {
        ...first,
        repoId: "unrelated",
        messages: items,
      }),
    ).rejects.toThrow(/repository/i);
    const { thread } = await src.rpcCall<Out<"thread.import">>(
      "thread.import",
      { ...first, title: "portable", provider: "codex", messages: items },
    );
    const threadId = thread.id;
    const snapshot = () =>
      src.rpcCall<Out<"thread.handoffExport">>("thread.handoffExport", {
        threadId,
        targetNode: "workstation",
        includeGitChanges: false,
      });
    const status = () =>
      src.rpcCall<Out<"thread.handoffStatus">>("thread.handoffStatus", {
        threadId,
      });
    const { bundle } = await snapshot();
    const locked = await status();
    expect(locked.state).toBe("locked_read_only");
    await src.restart();
    expect(await status()).toEqual(locked);
    await expect(
      src.rpcCall("thread.prompt", { threadId, text: "premature" }),
    ).rejects.toThrow(/handoff|read-only/i);
    await expect(
      src.rpcCall("desk.edit", {
        action: "queue",
        threadId,
        id: "entry",
        commandId: "hold",
        prompt: { threadId, text: "later", mode: "execute" },
      }),
    ).rejects.toThrow(/handoff|locked/i);
    expect(bundle.thread.policy).toBe("request_review");
    expect(bundle.gitBundle).toBeFalsy();
    expect(JSON.stringify(bundle)).not.toContain(src.home);
    expect(bundle.events.map((e) => e.kind)).toEqual([
      "user_message",
      "assistant_message",
    ]);
    expect(
      bundle.events.every((e) =>
        Object.keys(e.payload).every((k) => ["text", "imported"].includes(k)),
      ),
    ).toBe(true);
    await expect(
      dest.rpcCall("thread.handoffImport", {
        ...second,
        bundle: { ...bundle, sourceNode: "other" },
      }),
    ).rejects.toThrow(/checksum/i);
    const result = await dest.rpcCall<Out<"thread.handoffImport">>(
      "thread.handoffImport",
      { ...second, bundle },
    );
    expect(result.thread).toMatchObject({
      ...second,
      status: "idle",
      policy: "request_review",
      turnCount: 1,
      stateVersion: 1,
    });
    expect(result.thread.id).not.toBe(threadId);
    expect(result.thread.instanceId).toBeFalsy();
    expect(result.thread.profileId).toBeFalsy();
    const imported = await dest.rpcCall<Out<"thread.get">>("thread.get", {
      threadId: result.thread.id,
    });
    expect(imported.events.map((e) => e.kind)).toEqual([
      "user_message",
      "assistant_message",
      "system",
      "status_changed",
    ]);
    const replayed = await dest.rpcCall<Out<"thread.handoffImport">>(
      "thread.handoffImport",
      { ...second, bundle },
    );
    expect(replayed.replayed).toBe(true);
    expect(replayed.thread.id).toBe(result.thread.id);
    const cursors = imported.events.map((e) => e.eventId);
    expect(cursors.every((id, i) => id! > (i ? cursors[i - 1]! : 0))).toBe(
      true,
    );
    const resume = () =>
      src.rpcCall("thread.handoffAbort", {
        threadId,
        lockedAt: locked.lockedAt,
      });
    await resume();
    const next = await snapshot();
    expect(next.bundle.sourceNode).toBe(bundle.sourceNode);
    await expect(resume()).rejects.toThrow(/changed|refresh/i);
    const current = await status();
    expect(current.state).toBe("locked_read_only");
    await src.rpcCall("thread.handoffAbort", {
      threadId,
      lockedAt: current.lockedAt,
      markTransferred: true,
    });
    expect((await status()).state).toBe("transferred");
    await expect(snapshot()).rejects.toThrow(/lock/i);
    await src.rpcCall("thread.handoffAbort", {
      threadId,
      lockedAt: current.lockedAt,
    });
    expect((await status()).state).toBe("idle");
  } finally {
    await Promise.all([src.cleanup(), dest.cleanup()]);
  }
});

test("86 · moving a conversation never transfers prompt handles, provider profiles or host paths", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, threadId, profileId }) => {
    api.enqueue({ kind: "sse_text", chunks: ["Cache entry 53"] });
    await host.rpcCall("thread.prompt", {
      threadId,
      text: "Remember cache entry",
      requestId: "origin-receipt-49",
    });
    await expect(page.locator(".thread-events")).toContainText(
      "Cache entry 53",
    );
    await expect
      .poll(
        async () =>
          (await host.rpcCall<Out<"thread.get">>("thread.get", { threadId }))
            .thread.status,
      )
      .toBe("idle");
    const { bundle } = await host.rpcCall<Out<"thread.handoffExport">>(
      "thread.handoffExport",
      { threadId, includeGitChanges: false },
    );
    for (const value of [
      profileId,
      host.home,
      "origin-receipt-49",
      threadId,
      api.baseUrl,
    ]) {
      expect(JSON.stringify(bundle)).not.toContain(value);
    }
    expect(bundle.events[1]?.payload).toMatchObject({ text: "Cache entry 53" });
  });
});

test("86 · download, recover the source lock after reopening and review before importing as a separate session", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId, api }) => {
    api.enqueue({ kind: "sse_text", chunks: ["There were three regions."] });
    await host.rpcCall("thread.prompt", {
      threadId,
      text: "Which regions reported?",
    });
    await expect(page.locator(".thread-events")).toContainText(
      "There were three regions.",
    );
    const panel = page.getByTestId("peer-transfer");
    const open = async () => {
      await page.locator(".prompt-box [role=textbox]").first().fill("!handoff");
      await page.getByRole("option", { name: "!handoff", exact: true }).click();
      await page.getByRole("button", { name: "Transfer session" }).click();
      await expect(panel).toBeVisible();
    };
    const action = (name: string) =>
      panel.getByRole("button", { name, exact: true });
    await open();
    await action("Prepare transfer").click();
    await expect(action("Save file")).toBeVisible();
    const ready = page.waitForEvent("download");
    await action("Save file").click();
    const download = await ready;
    expect(download.suggestedFilename()).toMatch(
      /^prismrover-[a-f0-9]{12}\.json$/,
    );
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(page.getByTestId("handoff-lock")).toContainText("Read-only");
    await page.reload();
    await page.getByRole("button", { name: "Manage transfer" }).click();
    await expect(action("Resume here")).toBeVisible();
    await action("Resume here").click();
    await expect(page.getByTestId("handoff-lock")).toHaveCount(0);
    await expect(action("Prepare transfer")).toBeEnabled();
    await action("Import here").click();
    const file = panel.locator("input[type=file]");
    await file.setInputFiles({
      name: "sample.json",
      mimeType: "application/json",
      buffer: Buffer.from("{}"),
    });
    await expect(panel.getByRole("alert")).toBeVisible();
    await expect(action("Import session")).toBeDisabled();
    await file.setInputFiles(await download.path());
    await expect(panel).toContainText("Conversation only");
    await expect(panel).toContainText("Request review");
    await page.setViewportSize({ width: 390, height: 812 });
    await expect(action("Import session")).toBeInViewport();
    expect(
      await panel.evaluate((e) => e.scrollWidth - e.clientWidth),
    ).toBeLessThanOrEqual(1);
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: process.env.PRISM_EVIDENCE + "/peer-review.png",
      });
    await action("Import session").click();
    await expect(panel).toHaveCount(0);
    await expect(page.locator(".thread-events")).not.toHaveAttribute(
      "data-timeline-for",
      threadId,
    );
    await expect(page.locator(".thread-events")).toContainText(
      "There were three regions.",
    );
    expect(api.requests).toHaveLength(1);
  });
});

test("86 · host confirmation imports staged, working and untracked changes once in a new checkout and leaves both originals alone", async () => {
  const src = await startIsolatedProverd();
  const dest = await startIsolatedProverd();
  try {
    const repo = await createTempGitRepo(src.home, "origin", {
      "a.txt": "base\n",
      "b.txt": "initial\n",
      "prover.yaml":
        "worktree:\n  sharedDirectories:\n    - shared\n  setupCommands:\n    - echo unintended > SETUP\n",
    });
    const targetPath = join(dest.home, "dest");
    repo.git(["clone", "--quiet", "--no-hardlinks", repo.path, targetPath]);
    const register = async (host: Host, path: string) => {
      await host.rpcCall("repo.add", { path });
      const {
        worktrees: [wt],
      } = await host.rpcCall<Out<"worktree.list">>("worktree.list");
      return { worktreeId: wt.id, repoId: wt.repoId };
    };
    const first = await register(src, repo.path);
    const second = await register(dest, targetPath);
    const { thread } = await src.rpcCall<Out<"thread.import">>(
      "thread.import",
      {
        ...first,
        title: "Origin",
        provider: "codex",
        messages: [
          { role: "user", text: "Inspect the charts." },
          { role: "assistant", text: "Complete." },
        ],
      },
    );
    await repo.writeFile("a.txt", "staged\n");
    repo.git(["add", "a.txt"]);
    await repo.writeFile("a.txt", "working\n");
    await repo.writeFile("b.txt", "unstaged\n");
    await repo.writeFile("new/note.txt", "from origin");
    await repo.writeFile(".env.private", "private-marker");
    await repo.writeFile("shared/keep", "do-not-send");
    await writeFile(join(targetPath, "a.txt"), "destination draft\n");
    await writeFile(join(targetPath, "user.txt"), "not part of transfer");
    const before = repo.statusPorcelain(targetPath);
    const getBundle = (includeGitChanges?: boolean) =>
      src.rpcCall<Out<"thread.handoffExport">>("thread.handoffExport", {
        threadId: thread.id,
        includeGitChanges,
      });
    const { bundle: plain } = await getBundle();
    expect(plain.gitBundle).toBeFalsy();
    await src.rpcCall("thread.handoffAbort", {
      threadId: thread.id,
      lockedAt: plain.exportedAt,
    });
    const { bundle } = await getBundle(true);
    expect(bundle.gitBundle?.skippedFiles).toHaveLength(2);
    expect(bundle.gitBundle?.untrackedFiles.map((f) => f.relPath)).toEqual([
      "new/note.txt",
    ]);
    expect(JSON.stringify(bundle)).not.toMatch(
      /private-marker|\.env\.private|shared\/keep|do-not-send/,
    );
    const receive = (confirmGit?: string) =>
      dest.rpcCall<Out<"thread.handoffImport">>("thread.handoffImport", {
        ...second,
        bundle,
        confirmGit,
      });
    await expect(receive()).rejects.toThrow(/confirm/i);
    await expect(receive("stale")).rejects.toThrow(/confirm/i);
    expect(repo.git(["branch", "--list", "transfer/*"], targetPath)).toBe("");
    const receipt = await receive(bundle.checksumSha256);
    expect(receipt.gitApplied).toMatchObject({
      appliedStaged: true,
      appliedUnstaged: true,
      restoredUntracked: 1,
    });
    expect(receipt.thread.worktreeId).not.toBe(second.worktreeId);
    const replay = await receive(bundle.checksumSha256);
    expect(replay.replayed).toBe(true);
    expect(replay.thread.id).toBe(receipt.thread.id);
    const { worktrees } =
      await dest.rpcCall<Out<"worktree.list">>("worktree.list");
    expect(worktrees).toHaveLength(2);
    const copy = worktrees.find((w) => w.id === receipt.thread.worktreeId)!;
    expect(copy.branch).toMatch(/^transfer\//);
    expect(repo.git(["show", ":a.txt"], copy.path)).toBe("staged");
    expect(await readFile(join(copy.path, "a.txt"), "utf8")).toBe("working\n");
    expect(await readFile(join(copy.path, "b.txt"), "utf8")).toBe("unstaged\n");
    expect(await readFile(join(copy.path, "new/note.txt"), "utf8")).toBe(
      "from origin",
    );
    expect(repo.statusPorcelain(copy.path)).not.toMatch(/SETUP|shared|private/);
    expect(await repo.readFile("a.txt")).toBe("working\n");
    expect(await readFile(join(targetPath, "a.txt"), "utf8")).toBe(
      "destination draft\n",
    );
    expect(repo.statusPorcelain(targetPath)).toBe(before);
  } finally {
    await Promise.all([src.cleanup(), dest.cleanup()]);
  }
});

test("86 · transfer UI requires opt-in and opens the review of the imported worktree, not the source", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId, repoPath }) => {
    await writeFile(join(repoPath, "new-chart.md"), "portable chart\n");
    await writeFile(join(repoPath, "README.md"), "Updated heading\n");
    await writeFile(join(repoPath, ".env.test"), "local-only");
    await page.locator(".prompt-box [role=textbox]").first().fill("!handoff");
    await page.getByRole("option", { name: "!handoff", exact: true }).click();
    await page.getByRole("button", { name: "Transfer session" }).click();
    const panel = page.getByTestId("peer-transfer");
    const optIn = panel.getByRole("checkbox", {
      name: "Include uncommitted Git changes",
    });
    await expect(optIn).not.toBeChecked();
    await panel
      .getByText("Include uncommitted Git changes", { exact: true })
      .click();
    await expect(optIn).toBeChecked();
    const click = (name: string) =>
      panel.getByRole("button", { name, exact: true }).click();
    await click("Prepare transfer");
    await expect(panel).toContainText("Omitted 1");
    const saving = page.waitForEvent("download");
    await click("Save file");
    const output = await saving;
    await click("Import here");
    const select = panel.locator("input[type=file]");
    await select.setInputFiles(await output.path());
    await panel.getByText("View new filenames").click();
    await expect(panel).toContainText("new-chart.md");
    await expect(panel).not.toContainText(".env.test");
    await panel.getByText("View working patch").click();
    await expect(panel).toContainText("+Updated heading");
    await panel.getByText("View working patch").click();
    await click("Create worktree and review");
    await expect(panel).toHaveCount(0);
    await expect(page.locator(".thread-events")).not.toHaveAttribute(
      "data-timeline-for",
      threadId,
    );
    await expect(page.getByTestId("review-files")).toContainText(
      "new-chart.md",
    );
    const { worktrees } =
      await host.rpcCall<Out<"worktree.list">>("worktree.list");
    const received = worktrees.find((t) => t.branch.startsWith("transfer/"))!;
    expect(received.id).toBeTruthy();
    await expect(readFile(join(received.path, ".env.test"))).rejects.toThrow(
      /ENOENT/,
    );
    const active = await page
      .locator(".thread-events")
      .getAttribute("data-timeline-for");
    const { thread } = await host.rpcCall<Out<"thread.get">>("thread.get", {
      threadId: active,
    });
    expect(thread.worktreeId).toBe(received.id);
    await expect(page.getByTestId("handoff-lock")).toHaveCount(0);
  });
});

test("86 · another controller may resume or replace a transfer without leaving an obsolete download in the first window", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId, api }) => {
    api.enqueue({ kind: "sse_text", chunks: ["TRANSFER_READY"] });
    await host.rpcCall("thread.prompt", {
      threadId,
      text: "save this session",
    });
    await expect(page.locator(".thread-events")).toContainText(
      "TRANSFER_READY",
    );
    await page.locator(".prompt-box [role=textbox]").first().fill("!handoff");
    await page.getByRole("option", { name: "!handoff", exact: true }).click();
    await page.getByRole("button", { name: "Transfer session" }).click();
    const panel = page.getByTestId("peer-transfer");
    const action = (name: string) =>
      panel.getByRole("button", { name, exact: true });
    await action("Prepare transfer").click();
    await expect(action("Save file")).toBeVisible();
    const inspect = () =>
      host.rpcCall<Out<"thread.handoffStatus">>("thread.handoffStatus", {
        threadId,
      });
    const first = await inspect();
    await host.rpcCall("thread.handoffAbort", {
      threadId,
      lockedAt: first.lockedAt,
      markTransferred: false,
    });
    await expect(page.getByTestId("handoff-lock")).toHaveCount(0);
    await expect(action("Save file")).toHaveCount(0, { timeout: 3000 });
    await expect(action("Prepare transfer")).toBeEnabled();
    const other = await host.rpcCall<Out<"thread.handoffExport">>(
      "thread.handoffExport",
      { threadId },
    );
    expect(other.bundle.exportedAt).not.toBe(first.lockedAt);
    await expect(action("Resume here")).toBeEnabled({ timeout: 3000 });
    await expect(action("Copy transfer")).toHaveCount(0);
    await action("Resume here").click();
    await expect.poll(async () => (await inspect()).state).toBe("idle");
    await expect(action("Prepare transfer")).toBeEnabled();
  });
});
