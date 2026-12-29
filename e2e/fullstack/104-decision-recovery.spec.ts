import { test, expect } from "@playwright/test";
import type { RpcResult } from "../../packages/protocol/schema";
import { startIsolatedProverd } from "../fixtures/proverd";
import { createTempGitRepo } from "../fixtures/gitRepo";
import { withChat } from "../fixtures/chat";

for (const kind of ["permission", "question"] as const) {
  for (const lost of [
    "reply",
    "push",
    "reply with unavailable history",
    "push with unavailable history",
  ] as const) {
    test(
      "104 · " +
        kind +
        " reconciles a missing " +
        lost +
        " exactly once, including inactive approvals",
      async ({ page }) => {
        const question = kind === "question";
        const action = question ? "question.answer" : "permission.resolve";
        let sends = 0,
          missed = 0,
          receiptChecks = 0;
        const unavailable = lost.endsWith("with unavailable history");
        await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
          const server = client.connectToServer();
          let pendingId: string | number | undefined;
          client.onMessage((raw) => {
            const request = JSON.parse(raw.toString());
            if (request.method === action) {
              sends++;
              if (lost.startsWith("reply")) pendingId = request.id;
            }
            if (
              request.method === "command.lookup" &&
              request.params?.commandId?.startsWith("choice_")
            )
              receiptChecks++;
            if (unavailable && sends && request.method === "thread.get") {
              client.send(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: request.id,
                  error: { code: -32603, message: "History unavailable" },
                }),
              );
              return;
            }
            server.send(raw);
          });
          server.onMessage((raw) => {
            const message = JSON.parse(raw.toString());
            if (
              message.method === kind + ".resolved" ||
              (lost !== "push" &&
                message.method === "thread.event" &&
                message.params?.event?.kind === kind + "_resolved")
            ) {
              missed++;
              return;
            }
            if (
              pendingId !== undefined &&
              message.id === pendingId &&
              message.result
            ) {
              pendingId = undefined;
              client.send(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: message.id,
                  error: { code: -32603, message: "Unconfirmed reply" },
                }),
              );
              return;
            }
            client.send(raw);
          });
        });
        await withChat(page, async ({ host, threadId }) => {
          const draft = page
            .locator(".compose-wrap [contenteditable=true]")
            .first();
          await draft.fill("Still a draft");
          const waiting = host
            .rpcCall(
              question ? "question.ask" : "permission.request",
              question
                ? {
                    threadId,
                    title: "Delivery",
                    questions: [
                      {
                        id: "channel",
                        prompt: "Which channel?",
                        multiSelect: false,
                        allowCustom: true,
                        options: [{ id: "x", label: "Web" }],
                      },
                    ],
                  }
                : { threadId, toolName: "bash", input: { command: "true" } },
            )
            .catch(() => null);
          const dock = page.locator(".decision-card");
          await expect(dock).toBeVisible();
          if (lost === "push") {
            const cur = await host.rpcCall<RpcResult<"thread.get">>(
              "thread.get",
              { threadId },
            );
            const id = (
              question ? cur.pendingQuestions : cur.pendingPermissions
            )?.[0]?.id;
            await host.rpcCall(
              action,
              question
                ? { questionId: id, answers: { channel: ["Web"] } }
                : { permissionId: id, decision: "allow_once" },
            );
          } else {
            if (question) await dock.getByRole("textbox").fill("Web");
            await dock
              .getByRole("button", {
                name: question ? "Submit" : /Allow once/i,
              })
              .click();
          }
          expect(await waiting).toMatchObject(
            question ? { answers: { channel: ["Web"] } } : { allowed: true },
          );
          await expect.poll(() => missed).toBeGreaterThan(0);
          await expect(dock).toHaveCount(0, { timeout: 2500 });
          await expect(page.locator(".decision-history")).toHaveCount(1, {
            timeout: 2500,
          });
          await expect(draft).toHaveText("Still a draft");
          await expect(
            page.getByText("Unconfirmed reply", { exact: false }),
          ).toHaveCount(0);
          expect(sends).toBe(lost !== "push" ? 1 : 0);
          if (unavailable) expect(receiptChecks).toBe(1);
        });
      },
    );
  }
}

test("104 · opening a chat never downloads resolved approval details in bulk", async ({
  page,
}) => {
  const statuses: unknown[] = [];
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const host = client.connectToServer();
    client.onMessage((raw) => {
      const req = JSON.parse(raw.toString());
      if (req.method === "permission.list") statuses.push(req.params?.status);
      host.send(raw);
    });
  });
  await withChat(page, async () => {
    await expect.poll(() => statuses.length).toBeGreaterThan(0);
    expect(statuses.every((status) => status === "pending")).toBeTruthy();
  });
});

test("104 · a foregrounded webview reconciles missed decisions on two live hosts without exposing the other question", async ({
  page,
}) => {
  const other = await startIsolatedProverd();
  let quiet = false;
  const wake = () =>
    page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  const ask = (host: typeof other, threadId: string, title: string) =>
    host
      .rpcCall(
        "question.ask",
        {
          threadId,
          title,
          questions: [
            {
              id: "ok",
              multiSelect: false,
              prompt: title + "?",
              allowCustom: true,
              options: [{ id: "go", label: "Proceed" }],
            },
          ],
        },
        30000,
      )
      .catch(() => null);
  const close = async (host: typeof other) => {
    const q = (await host.rpcCall<RpcResult<"question.list">>("question.list"))
      .questions[0];
    await host.rpcCall("question.answer", {
      questionId: q.id,
      answers: {},
      cancelled: true,
    });
  };
  try {
    const repo = await createTempGitRepo(other.home, "background-host");
    await other.rpcCall("repo.add", { path: repo.path });
    const {
      worktrees: [wt],
    } = await other.rpcCall<RpcResult<"worktree.list">>("worktree.list");
    const { thread } = await other.rpcCall<RpcResult<"thread.create">>(
      "thread.create",
      { title: "Other work", provider: "codex", worktreeId: wt.id },
    );
    let missing = 0;
    await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
      const server = client.connectToServer();
      server.onMessage((raw) => {
        if (quiet && JSON.parse(raw.toString()).method) {
          missing++;
          return;
        }
        client.send(raw);
      });
    });
    await withChat(page, async ({ host, threadId }) => {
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
        { url: other.runtime.localHttpUrl, token: other.token },
      );
      await page.reload();
      await page
        .locator(".session-row")
        .getByText("Interaction tests", { exact: true })
        .click();
      const editor = page
        .locator(".compose-wrap [contenteditable=true]")
        .first();
      const others = page.getByRole("button", {
        name: /Other conversations need you/i,
      });
      const local = page.locator(".decision-card");
      await editor.fill("Foreground draft");
      const first = ask(host, threadId, "Current action");
      const second = ask(other, thread.id, "Never show this detail");
      await expect(local).toContainText("Current action");
      await expect(others).toBeVisible();
      await expect(page.locator("body")).not.toContainText(
        "Never show this detail",
      );
      quiet = true;
      await Promise.all([close(host), close(other)]);
      await Promise.all([first, second]);
      await expect.poll(() => missing).toBeGreaterThan(1);
      quiet = false;
      await wake();
      await expect(local).toHaveCount(0, { timeout: 3000 });
      await expect(others).toHaveCount(0);
      await expect(page.locator(".decision-history")).toContainText("Skipped");
      quiet = true;
      const next = ask(host, threadId, "Resumed pending question");
      const nextOther = ask(other, thread.id, "New hidden prompt");
      for (const h of [host, other])
        await expect
          .poll(
            async () =>
              (await h.rpcCall<RpcResult<"question.list">>("question.list"))
                .questions.length,
          )
          .toBe(1);
      quiet = false;
      await wake();
      await expect(others).toBeVisible({ timeout: 2500 });
      await expect(local).toContainText("Resumed pending question");
      await expect(page.locator("body")).not.toContainText("New hidden prompt");
      await expect(editor).toHaveText("Foreground draft");
      await Promise.all([close(host), close(other), next, nextOther]);
    });
  } finally {
    await other.cleanup();
  }
});
