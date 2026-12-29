import { expect, test, type Page } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import { startIsolatedProverd } from "../fixtures/proverd";
import { createTempGitRepo } from "../fixtures/gitRepo";
import { join } from "node:path";

type Host = Awaited<ReturnType<typeof startIsolatedProverd>>;
const ask = (host: Host, threadId: string, prompt: string) =>
  host
    .rpcCall(
      "question.ask",
      {
        threadId,
        title: "Confidential name",
        questions: [
          {
            id: "q",
            prompt,
            multiSelect: false,
            allowCustom: true,
            options: [{ id: "a", label: "Accept" }],
          },
        ],
      },
      60000,
    )
    .catch((e) => String(e));
const notices = (page: Page) =>
  page.evaluate(() =>
    Array.from(document.querySelectorAll("[data-notice]"), (e) =>
      e.getAttribute("data-notice"),
    ),
  );
async function fakeNotifications(page: Page) {
  await page.addInitScript(() => {
    if (window.top !== window) return;
    localStorage.setItem("prismrover.system-notices", "always");
    Object.defineProperty(window, "Notification", {
      configurable: true,
      value: class {
        static permission = "granted";
        onclick?: () => void;
        constructor(title: string, options: NotificationOptions) {
          const button = document.createElement("button");
          button.hidden = true;
          button.dataset.notice = JSON.stringify({ title, ...options });
          button.onclick = () => this.onclick?.();
          document.body.append(button);
        }
        close() {}
      },
    });
  });
}
const tap = (page: Page, i: number) =>
  page
    .locator("[data-notice]")
    .nth(i)
    .evaluate((button: HTMLButtonElement) => button.click());

test("27 · delayed system notices cannot reopen a resolved request or embed its payload", async ({
  page,
}) => {
  await fakeNotifications(page);
  await withChat(page, async ({ host, create, api }) => {
    const second = await create("Sensitive session");
    const editor = page.locator(".compose-wrap [contenteditable=true]").first();
    await editor.fill("Private draft");
    const first = ask(host, second, "Secret operation");
    await expect.poll(() => notices(page)).toHaveLength(1);
    expect(JSON.parse((await notices(page))[0]!)).toEqual({
      title: "PrismRover",
      body: "A question needs your input",
      icon: "/icon.svg",
      tag: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
    await expect(editor).toContainText("Private draft");
    await tap(page, 0);
    const region = page.getByRole("region", { name: "Agent Question" });
    await expect(region).toContainText("Secret operation");
    await region.getByRole("button", { name: "Accept" }).click();
    await region.getByRole("button", { name: "Submit" }).click();
    expect(await first).toEqual({ answers: { q: ["Accept"] } });
    await page.getByTitle("Return to Interaction tests").click();
    await expect(editor).toContainText("Private draft");
    const next = ask(host, second, "Different sensitive question");
    await expect.poll(() => notices(page)).toHaveLength(2);
    await tap(page, 0);
    await expect(
      page.getByText("Question already answered.", { exact: true }),
    ).toBeVisible();
    await expect(editor).toContainText("Private draft");
    await expect(region).toHaveCount(0);
    await tap(page, 1);
    await expect(region).toContainText("Different sensitive question");
    await region.getByRole("textbox").fill("Later");
    await region.getByRole("button", { name: "Submit" }).click();
    expect(await next).toEqual({ answers: { q: ["Later"] } });
    expect(api.requests).toHaveLength(0);
  });
});

test("27 · other host badge shows no private body and returns to both unsent drafts", async ({
  page,
}) => {
  await fakeNotifications(page);
  await withChat(page, async ({ host, threadId, api }) => {
    const remote = await startIsolatedProverd();
    try {
      const repo = await createTempGitRepo(remote.home, "other-notice");
      await remote.rpcCall("repo.add", { path: repo.path });
      const {
        worktrees: [tree],
      } = await remote.rpcCall<{ worktrees: { id: string }[] }>(
        "worktree.list",
      );
      const { thread } = await remote.rpcCall<{ thread: { id: string } }>(
        "thread.create",
        { title: "Secondary thread", provider: "codex", worktreeId: tree.id },
      );
      await page.addInitScript(
        ({ url, token }) => {
          if (window.top !== window) return;
          localStorage.setItem(
            "prismrover.live.nodes",
            JSON.stringify([{ key: "second", name: "Secondary", url }]),
          );
          localStorage.setItem(
            "prismrover.secure.token.second",
            JSON.stringify({ url, token }),
          );
        },
        { url: remote.runtime.localHttpUrl, token: remote.token },
      );
      await page.reload();
      await page
        .locator(".session-row")
        .getByText("Interaction tests", { exact: true })
        .click();
      const editor = page
        .locator(".compose-wrap [contenteditable=true]")
        .first();
      await editor.fill("Keep my draft");
      const own = ask(host, threadId, "Active question");
      const region = page.getByRole("region", { name: "Agent Question" });
      await region.getByRole("textbox").fill("Unsent answer");
      const foreign = ask(remote, thread.id, "Secret on other host");
      await page
        .getByRole("button", { name: /Other conversations need you/ })
        .click();
      const menu = page.getByRole("dialog", {
        name: "Other conversations need you",
      });
      await expect(menu).toContainText("Question pending");
      await expect(menu).not.toContainText(
        /Confidential name|Secret on other host|Secondary thread/,
      );
      if (process.env.PRISM_EVIDENCE)
        await page.screenshot({
          path: join(process.env.PRISM_EVIDENCE, "secondary-notice.png"),
        });
      await menu.getByText("Question pending").click();
      await expect(region).toContainText("Secret on other host");
      await region.getByRole("textbox").fill("Second answer");
      await region.getByRole("button", { name: "Submit" }).click();
      expect(await foreign).toEqual({ answers: { q: ["Second answer"] } });
      await page.getByTitle("Return to previous conversation").click();
      await expect(editor).toContainText("Keep my draft");
      await expect(region.getByRole("textbox")).toHaveValue("Unsent answer");
      await region.getByRole("button", { name: "Submit" }).click();
      expect(await own).toEqual({ answers: { q: ["Unsent answer"] } });
      expect(api.requests).toHaveLength(0);
    } finally {
      await remote.cleanup();
    }
  });
});

test("27 · resolved notices have individual receipts for two questions and two approvals without changing the selected request", async ({
  page,
}) => {
  await fakeNotifications(page);
  await withChat(page, async ({ host, create, api }) => {
    const threadId = await create("Secondary work");
    const first = ask(host, threadId, "Earlier question");
    await expect.poll(() => notices(page)).toHaveLength(1);
    const second = ask(host, threadId, "Currently selected");
    await expect.poll(() => notices(page)).toHaveLength(2);
    const approve = (toolName: string) =>
      host.rpcCall("permission.request", { threadId, toolName }, 60000);
    const a = approve("First sample");
    await expect.poll(() => notices(page)).toHaveLength(3);
    const b = approve("Other sample");
    await expect.poll(() => notices(page)).toHaveLength(4);
    expect(JSON.stringify(await notices(page))).not.toMatch(
      /sample|selected|Earlier|Secondary/,
    );
    await tap(page, 1);
    const region = page.getByRole("region", { name: "Agent Question" });
    await expect(region).toContainText("Currently selected");
    await region.getByRole("textbox").fill("Unsent");
    const { questions } = await host.rpcCall<{
      questions: { id: string; questions: { prompt: string }[] }[];
    }>("question.list", {});
    const earlier = questions.find(
      (q) => q.questions[0].prompt === "Earlier question",
    );
    await host.rpcCall("question.answer", {
      questionId: earlier!.id,
      answers: { q: ["Accept"] },
    });
    await first;
    await expect(region).toContainText("Currently selected");
    const approvals = async (status: string) =>
      (
        await host.rpcCall<{
          permissions: { id: string; title: string; decision: string }[];
        }>("permission.list", { threadId, status })
      ).permissions;
    const permissions = await approvals("pending");
    for (const [name, decision] of [
      ["First", "deny"],
      ["Other", "allow_once"],
    ]) {
      const match = permissions.find((p) => p.title.includes(name));
      await host.rpcCall("permission.resolve", {
        permissionId: match!.id,
        decision,
      });
      await expect(region.getByRole("textbox")).toHaveValue("Unsent");
    }
    expect(await a).toMatchObject({ allowed: false });
    expect(await b).toMatchObject({ allowed: true });
    expect((await approvals("resolved")).map((p) => p.decision).sort()).toEqual(
      ["allow_once", "deny"],
    );
    for (const [i, message] of [
      [0, "Question already answered."],
      [2, "Request already denied."],
      [3, "Request already approved."],
    ] as const) {
      await tap(page, i);
      await expect(page.getByTestId("workbench-toast")).toHaveText(message);
      await expect(region.getByRole("textbox")).toHaveValue("Unsent");
    }
    await region.getByRole("button", { name: "Submit" }).click();
    expect(await second).toMatchObject({ answers: { q: ["Unsent"] } });
    expect(api.requests).toHaveLength(0);
  });
});
