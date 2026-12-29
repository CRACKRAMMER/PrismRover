import { test, expect } from "@playwright/test";
import { join } from "node:path";
import { readFile, writeFile, symlink } from "node:fs/promises";
import { pairDevice } from "../fixtures/proverd";
import { withChat } from "../fixtures/chat";
import type { RpcResult } from "../../packages/protocol/schema";

test("68 · a reviewed full-file replacement cannot overwrite a paired editor's newer version", async ({
  page,
}) => {
  await withChat(page, async ({ host, create, api, repoPath }) => {
    const control = await pairDevice(host, "Editor");
    const reader = await pairDevice(host, "Reader", "view");
    const {
      worktrees: [wt],
    } = await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
    const file = { worktreeId: wt.id, path: "README.md" };
    const threadId = await create("Saved during review", {
      policy: "request_review",
    });
    await page
      .locator(".session-row")
      .getByText("Saved during review", { exact: true })
      .click();
    api.enqueue(
      {
        kind: "sse_tool_call",
        id: "edit-68",
        name: "edit_file",
        args: { path: file.path, content: "Pending change" },
      },
      { kind: "sse_text", chunks: ["The file changed during review."] },
    );
    await host.rpcCall("thread.prompt", {
      threadId,
      text: "Replace the project notes",
    });
    const approval = page.getByRole("region", { name: "Approval Required" });
    await expect(approval).toBeVisible();
    const base = await control.call<RpcResult<"fs.readFile">>(
      "fs.readFile",
      file,
    );
    const update = {
      ...file,
      content: "Paired editor new version\n",
      expectedRevision: base.revision,
    };
    await expect(reader.call("fs.writeFile", update)).rejects.toThrow();
    await control.call("fs.writeFile", update);
    await approval.getByRole("button", { name: /Allow once/i }).click();
    await expect(approval).toHaveCount(0);
    await expect(page.locator(".thread-events")).toContainText(
      "The file changed during review.",
    );
    expect(await readFile(join(repoPath, file.path), "utf8")).toBe(
      update.content,
    );
    expect(JSON.stringify(api.requests.at(-1)?.body.messages)).toContain(
      "revision conflict",
    );
    const { events } = await host.rpcCall<RpcResult<"thread.events">>(
      "thread.events",
      { threadId },
    );
    expect(
      events.filter((e) => e.kind === "tool_result").map((e) => e.payload.ok),
    ).toEqual([false]);
    api.enqueue({ kind: "sse_text", chunks: ["No edits lost"] });
    const box = page.locator(".prompt-box [role=textbox]").first();
    await box.fill("Continue");
    await box.press("Enter");
    await expect(page.locator(".thread-events")).toContainText("No edits lost");
  });
});

test("68 · bounded file tools reject internal Git link targets and preserve multibyte output", async ({
  page,
}) => {
  test.skip(
    process.platform === "win32",
    "Symlinks are optional on Windows runners",
  );
  await withChat(page, async ({ host, api, repoPath, threadId }) => {
    await symlink(".git", join(repoPath, "metadata"));
    await writeFile(join(repoPath, "长行.txt"), "多字节".repeat(50000));
    api.enqueue(
      {
        kind: "sse_tool_call",
        id: "read-68",
        name: "read_file",
        args: { path: "长行.txt" },
      },
      {
        kind: "sse_tool_call",
        id: "write-68",
        name: "edit_file",
        args: { path: "metadata/private", content: "do not publish" },
      },
      { kind: "sse_text", chunks: ["Finished the check"] },
    );
    await host.rpcCall("thread.prompt", { threadId, text: "Inspect the file" });
    await expect(page.locator(".thread-events")).toContainText(
      "Finished the check",
    );
    const { events } = await host.rpcCall<RpcResult<"thread.events">>(
      "thread.events",
      { threadId },
    );
    expect(
      events.filter((e) => e.kind === "tool_result").map((e) => e.payload.ok),
    ).toEqual([true, false]);
    const output = JSON.stringify(api.requests.at(-1)?.body.messages);
    expect(output).toContain("[truncated]");
    expect(output).not.toContain("�");
    expect(Buffer.byteLength(output)).toBeLessThan(64000);
    await expect(
      readFile(join(repoPath, ".git", "private")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
});

test("68 · Auto confines inspection, reports a missing file and never retries a failed command on the host", async ({
  page,
}) => {
  await withChat(page, async ({ host, create, api }) => {
    const threadId = await create("Auto inspection", { policy: "auto" });
    await page
      .locator(".session-row")
      .getByText("Auto inspection", { exact: true })
      .click();
    for (const [id, command] of [
      ["cat", "cat src/app.ts"],
      ["bad", "cat not-here.txt"],
    ]) {
      api.enqueue({
        kind: "sse_tool_call",
        id,
        name: "run_shell",
        args: { command },
      });
    }
    api.enqueue({ kind: "sse_text", chunks: ["Inspection finished"] });
    await host.rpcCall("thread.prompt", { threadId, text: "Check both paths" });
    const done = page
      .locator(".thread-events")
      .getByText("Inspection finished");
    const approval = page.getByRole("region", { name: "Approval Required" });
    await expect(approval.or(done)).toBeVisible();
    const supported = await done.isVisible();
    if (process.env.PRISM_REQUIRE_READONLY_SANDBOX === "1")
      expect(supported).toBe(true);
    if (!supported) {
      for (const path of ["src/app.ts", "not-here.txt"]) {
        await expect(approval).toContainText(path);
        await approval.getByRole("button", { name: /Deny/i }).first().click();
        await approval
          .getByPlaceholder(/denial reason/i)
          .fill("No host execution");
        await approval
          .getByRole("button", { name: "Confirm Deny", exact: true })
          .click();
      }
    }
    await expect(done).toBeVisible();
    await expect(approval).toHaveCount(0);
    const { events } = await host.rpcCall<RpcResult<"thread.events">>(
      "thread.events",
      { threadId },
    );
    expect(
      events.filter((e) => e.kind === "tool_result").map((e) => e.payload.ok),
    ).toEqual([supported, false]);
    const output = JSON.stringify(api.requests.at(-1)?.body.messages);
    if (supported) {
      expect(output).toContain("VERSION");
      expect(output).toContain("exit_code=0");
      expect(output).toContain("exit_code=1");
      expect(output).not.toContain("PRISM_READ_ONLY_READY");
    } else {
      expect(output).not.toContain("VERSION");
      expect(output).toContain("No host execution");
    }
  });
});

test("68 · when isolated Git needs an extra checkout root, Auto requires an explicit host decision", async ({
  page,
}) => {
  await withChat(page, async ({ host, create, api }) => {
    const {
      worktrees: [primary],
    } = await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
    const { worktree: wt } = await host.rpcCall<RpcResult<"worktree.create">>(
      "worktree.create",
      { repoId: primary.repoId, branch: "auto-fallback", baseBranch: "main" },
    );
    const threadId = await create("Inspect secondary checkout", {
      worktreeId: wt.id,
      policy: "auto",
    });
    await page
      .locator(".session-row")
      .getByText("Inspect secondary checkout", { exact: true })
      .click();
    api.enqueue(
      {
        kind: "sse_tool_call",
        id: "git-status",
        name: "run_shell",
        args: { command: "git status --short" },
      },
      { kind: "sse_text", chunks: ["No extra access"] },
    );
    await host.rpcCall("thread.prompt", {
      threadId,
      text: "Review git status",
    });
    const approval = page.getByRole("region", { name: "Approval Required" });
    await expect(approval).toBeVisible();
    await expect(approval).toContainText("git status --short");
    await expect(approval).toContainText(
      "Isolated read-only execution unavailable",
    );
    await approval.getByRole("button", { name: /Deny/i }).first().click();
    await approval
      .getByPlaceholder(/denial reason/i)
      .fill("Do not run on the host");
    await approval
      .getByRole("button", { name: "Confirm Deny", exact: true })
      .click();
    await expect(page.locator(".thread-events")).toContainText(
      "No extra access",
    );
    const output = JSON.stringify(api.requests.at(-1)?.body.messages);
    expect(output).toContain("Do not run on the host");
    expect(output).not.toContain("exit_code=");
  });
});
