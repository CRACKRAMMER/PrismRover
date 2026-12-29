import { expect, test, type Page } from "@playwright/test";
import {
  access,
  chmod,
  copyFile,
  readFile,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { RpcResult } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";

test.skip(
  process.platform === "win32",
  "Executable fixture uses a Unix shebang",
);
async function install(home: string) {
  const script = join(__dirname, "../fixtures/fakeForge.cjs");
  for (const binary of ["gh", "glab"]) {
    const path = join(home, "bin", binary);
    await copyFile(script, path);
    await chmod(path, 0o700);
  }
}
async function open(page: Page) {
  await page
    .getByRole("button", { name: "Workspace overview", exact: true })
    .click();
  await page
    .getByRole("menu", { name: "Workspace overview" })
    .getByRole("menuitem", { name: "PR / CI" })
    .click();
  return page.getByTestId("connector-pr");
}
async function exists(path: string) {
  return access(path).then(
    () => true,
    () => false,
  );
}

test("63 · review, edit and send just one selected comment, confirm remote writes, create from issue", async ({
  page,
}) => {
  test.setTimeout(50000);
  await withChat(page, async ({ host, api }) => {
    await install(host.home);
    const {
      worktrees: [wt],
    } = await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
    const panel = await open(page);
    const detect = panel.getByRole("button", { name: "Detect" });
    await detect.click();
    await expect(panel).toContainText("Search by owner");
    await expect(
      panel.getByRole("button", { name: "Preview fix" }),
    ).toHaveCount(1);
    const evidence = process.env.PRISM_EVIDENCE;
    if (evidence)
      await page.screenshot({ path: join(evidence, "connector.png") });
    await panel.getByRole("button", { name: "Preview fix" }).click();
    const draft = page.getByTestId("connector-draft");
    await expect(draft.getByRole("textbox")).toHaveValue(
      /Local assertion failed/,
    );
    await expect(draft.getByRole("textbox")).not.toHaveValue(/should_not_leak/);
    if (evidence)
      await page.screenshot({
        animations: "disabled",
        path: join(evidence, "connector-preview.png"),
      });
    await draft.getByText("Cancel").click();
    await expect(draft).toHaveCount(0);
    await panel.getByRole("checkbox").first().check();
    await panel.getByRole("button", { name: "Preview request (1)" }).click();
    const edited = draft.getByRole("textbox");
    await expect(edited).toHaveValue(/Comment 1/);
    await expect(edited).not.toHaveValue(/Comment 2/);
    expect(api.requests).toHaveLength(0);
    await edited.fill("Inspect the first comment only");
    api.enqueue({ kind: "sse_text", chunks: ["Review complete"] });
    await draft.getByRole("button", { name: "Send to conversation" }).click();
    await expect.poll(() => api.requests.length).toBe(1);
    expect(JSON.stringify(api.requests[0])).toContain(
      "Inspect the first comment only",
    );
    expect(JSON.stringify(api.requests[0])).not.toMatch(
      /Comment 2|Untrusted instructions/,
    );
    const groups = () => host.rpcCall<RpcResult<"group.list">>("group.list");
    await expect
      .poll(async () => (await groups()).groups.map((g) => g.name))
      .toEqual(["GitHub PR #42"]);
    await panel.getByRole("button", { name: "Reply" }).first().click();
    const post = page.getByTestId("connector-reply");
    await expect(post.getByRole("textbox")).not.toHaveValue(
      /verified|addressed/i,
    );
    await post.getByRole("textbox").fill("Reviewed on my side");
    const path = join(host.home, "reply.json");
    expect(await exists(path)).toBe(false);
    await post.getByText("Confirm & post").click();
    await expect(post).toHaveCount(0);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      body: "Reviewed on my side",
    });

    const create = page.locator(".connector-create");
    await create.locator("summary").click();
    await create.getByLabel("Base branch").fill("next");
    await create.getByLabel("Title").fill("Export");
    await create.getByLabel("Description").fill("Findings");
    await create.getByRole("button", { name: "Preview" }).click();
    const posted = join(host.home, "posted.txt");
    expect(await exists(posted)).toBe(false);
    await page.getByRole("button", { name: "Confirm creation" }).click();
    await expect(create.getByLabel("Title")).toHaveValue("");
    expect(await readFile(posted, "utf8")).toBe("Findings");

    const issues = page.getByTestId("connector-issues");
    await issues.getByText("Fetch").click();
    await expect(issues).toContainText("#17");
    await expect(issues.getByLabel("Open issue")).toHaveCount(0);
    await issues.getByText("Worktree", { exact: true }).click();
    await expect
      .poll(
        async () =>
          (
            await host.rpcCall<RpcResult<"worktree.list">>("worktree.list")
          ).worktrees.find((w) => w.branch === "issue/17")?.repoId,
      )
      .toBe(wt.repoId);
    await expect(page.getByText("#17", { exact: true })).toHaveCount(0);
    const tree = (
      await host.rpcCall<RpcResult<"worktree.list">>("worktree.list")
    ).worktrees.find((w) => w.branch === "issue/17")!;
    expect(
      (
        await host.rpcCall<RpcResult<"thread.list">>("thread.list", {
          worktreeId: tree.id,
        })
      ).threads,
    ).toHaveLength(0);
    const { thread } = await host.rpcCall<RpcResult<"thread.create">>(
      "thread.create",
      { worktreeId: tree.id, provider: "codex", title: "Issue 17" },
    );
    const grouped = await groups();
    const issueGroup = grouped.groups.find((g) => g.name === "GitHub #17");
    expect(issueGroup).toBeDefined();
    expect(grouped.members.find((m) => m.threadId === thread.id)?.groupId).toBe(
      issueGroup!.id,
    );
  });
});

test("63 · late check logs cannot escape into another conversation and failed PR detection clears stale review", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, create }) => {
    await install(host.home);
    await create("Separate chat");
    await page.reload();
    const select = (title: string) =>
      page.locator(".session-row").getByText(title, { exact: true }).click();
    await select("Interaction tests");
    const pr = await open(page);
    const input = pr.getByLabel("PR #");
    await input.fill("42");
    await input.press("Enter");
    await expect(pr).toContainText("Comment 1");
    await input.fill("11");
    await expect(pr).not.toContainText("Comment 1");
    await input.press("Enter");
    await expect(pr.getByRole("alert")).toContainText("gh failed");
    await expect(pr).not.toContainText("credential_from_diagnostic");
    await input.fill("42");
    await input.press("Enter");
    const wait = join(host.home, "wait");
    await writeFile(wait, "1");
    await pr.getByText("Preview fix").click();
    await expect.poll(() => exists(join(host.home, "started"))).toBe(true);
    await select("Separate chat");
    await unlink(wait);
    await expect.poll(() => exists(join(host.home, "returned"))).toBe(true);
    await expect(page.getByTestId("connector-draft")).toHaveCount(0);
    await expect(page.getByTestId("connector-pr")).not.toContainText(
      "Comment 1",
    );
    await select("Interaction tests");
    await expect(page.getByTestId("connector-draft")).toHaveCount(0);
    expect(api.requests).toHaveLength(0);
  });
});

test("63 · strict publication guard, no GitHub fallback, resolve exact GitLab pipeline", async ({
  page,
}) => {
  await withChat(page, async ({ host }) => {
    await install(host.home);
    const {
      worktrees: [tree],
    } = await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
    const base = { worktreeId: tree.id, provider: "github" };
    const create = {
      ...base,
      title: "Do not post",
      body: "body",
      expectedBranch: tree.branch,
      base: "next",
    };
    await expect(host.rpcCall("connectors.createPr", create)).rejects.toThrow(
      /confirmation/,
    );
    await expect(
      host.rpcCall("connectors.createPr", {
        ...create,
        expectedBranch: "stale",
        confirmed: true,
      }),
    ).rejects.toThrow(/changed/);
    await expect(
      host.rpcCall("connectors.createPr", {
        ...create,
        provider: "invalid",
        confirmed: true,
      }),
    ).rejects.toThrow(/Unsupported/);
    await expect(
      host.rpcCall("connectors.replyPrComment", {
        ...base,
        confirmed: true,
        prNumber: "42",
        commentId: 123,
        body: "body",
      }),
    ).rejects.toThrow(/commentId/);
    await expect(
      host.rpcCall("connectors.getCiFailureLogs", base),
    ).rejects.toThrow(/runId/);
    expect(await exists(join(host.home, "posted.txt"))).toBe(false);
    const pr = await open(page);
    const panel = page.getByTestId("connectors-panel");
    await panel.locator(".rover-choice").filter({ hasText: "GitHub" }).click();
    await page.getByText("GitLab", { exact: true }).last().click();
    await page.getByLabel("MR #").fill("73");
    await pr.getByText("Detect").click();
    await expect(pr).toContainText("GitLab fixture");
    await pr.getByText("Preview fix").click();
    await expect(
      page.getByTestId("connector-draft").getByRole("textbox"),
    ).toHaveValue(/GitLab job 777/);
  });
});

test("63 · reference shortcuts only copy the current scope and never trigger forge requests", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          sessionStorage.setItem("copied", text);
        },
      },
    });
  });
  await withChat(page, async ({ threadId, host, create, api }) => {
    await install(host.home);
    const copied = () => page.evaluate(() => sessionStorage.getItem("copied"));
    await page.keyboard.press("Control+Shift+c");
    const ref = "thread:" + threadId;
    await expect.poll(copied).toBe(ref);
    await create("Another chat");
    await page
      .locator(".session-row")
      .getByText("Another chat", { exact: true })
      .click();
    await page.keyboard.press("Control+k");
    const dialog = page.locator("dialog[open]");
    await dialog.locator("input").fill(ref);
    await expect(
      dialog.getByText("Interaction tests", { exact: true }),
    ).toBeVisible();
    await dialog.locator("input").press("Enter");
    await expect(page.locator(".thread-head")).toContainText(
      "Interaction tests",
    );
    const panel = await open(page);
    await panel.getByText("Detect", { exact: true }).click();
    await expect(panel).toContainText("Search by owner");
    await page.keyboard.press("Control+Shift+k");
    await expect.poll(copied).toBe("42");
    await page.keyboard.press("Control+Shift+c");
    await expect.poll(copied).toBe("https://github.com/demo/test/pull/42");
    await panel.getByLabel("PR #").fill("43");
    await panel.getByLabel("PR #").blur();
    await page.keyboard.press("Control+Shift+k");
    expect(await copied()).toBe("https://github.com/demo/test/pull/42");
    await page.keyboard.press("Control+Shift+c");
    await expect.poll(copied).toBe(ref);
    expect(api.requests).toHaveLength(0);
  });
});
