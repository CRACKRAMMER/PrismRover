import { test, expect } from "@playwright/test";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { RpcResult } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";

for (const action of ["answer", "skip", "allow", "deny"] as const) {
  test(
    "103 · " +
      action +
      " is a single decision in the original turn after reconnect, without request details",
    async ({ page }) => {
      await withChat(page, async ({ api, host, threadId }) => {
        const question = action === "answer" || action === "skip";
        const method = question ? "question" : "permission";
        await host.rpcCall("thread.setPolicy", {
          threadId,
          policy: "request_review",
        });
        api.enqueue(
          question
            ? {
                kind: "sse_tool_call",
                id: "ask-1",
                name: "ask_user_question",
                args: {
                  title: "Internal title",
                  questions: [
                    {
                      id: "choice",
                      prompt: "Confidential scope?",
                      multiSelect: false,
                      allowCustom: true,
                      options: [{ id: "q", label: "Online only" }],
                    },
                  ],
                },
              }
            : {
                kind: "sse_tool_call",
                id: "edit-1",
                name: "edit_file",
                args: {
                  path: "src/app.ts",
                  oldText: "export const VERSION = '1.0.0';",
                  newText: "export const VERSION = '1.0.4';",
                },
              },
          { kind: "sse_text", chunks: ["Decision received."] },
        );
        const timeline = page.locator(".thread-events");
        const read = async () =>
          (
            await host.rpcCall<RpcResult<"thread.get">>("thread.get", {
              threadId,
            })
          ).events.filter((e) => e.kind === method + "_resolved");
        await host.rpcCall("thread.prompt", {
          threadId,
          text: "Run the check",
        });
        const card = question
          ? page.locator(".decision-card")
          : page.getByRole("region", { name: "Approval Required" });
        await expect(card).toBeVisible();
        expect(await read()).toEqual([]);
        let id: string;
        if (question) {
          const req = (
            await host.rpcCall<RpcResult<"question.list">>("question.list")
          ).questions[0];
          id = req.id;
          if (action === "answer")
            await card.getByRole("textbox").fill("Private answer");
          await card
            .getByRole("button", {
              name: action === "answer" ? "Submit" : "Skip",
              exact: true,
            })
            .click();
        } else {
          const req = (
            await host.rpcCall<RpcResult<"permission.list">>(
              "permission.list",
              { threadId, status: "pending" },
            )
          ).permissions[0];
          id = req.id;
          if (action === "allow")
            await card.getByRole("button", { name: /Allow once/i }).click();
          else
            await host.rpcCall("permission.resolve", {
              permissionId: id,
              decision: "deny",
              reason: "Private reason",
            });
        }
        await expect(timeline).toContainText("Decision received.");
        await expect(card).not.toBeVisible();
        const receipts = await read();
        expect(receipts).toHaveLength(1);
        const statuses = {
          answer: "answered",
          skip: "cancelled",
          allow: "approved",
          deny: "denied",
        };
        expect(receipts[0]).toMatchObject({
          threadId,
          turn: 1,
          payload: { [method]: { id, status: statuses[action] } },
        });
        const forbidden =
          /Confidential scope|Internal title|Online only|Private answer|Private reason|src\/app.ts|1\.0\.4|diffPreview|arguments/;
        expect(JSON.stringify(receipts[0].payload)).not.toMatch(forbidden);
        const db = new DatabaseSync(join(host.dataDir, "proverd.db"), {
          readOnly: true,
        });
        try {
          const resolution = db
            .prepare("SELECT payload FROM events WHERE method=? AND stream=?")
            .all(method + ".resolved", "thread:" + threadId);
          expect(resolution).toHaveLength(1);
          expect(JSON.stringify(resolution)).not.toMatch(forbidden);
        } finally {
          db.close();
        }
        const marks = timeline.locator(".decision-history");
        const label = {
          answer: "Answered",
          skip: "Skipped",
          allow: "Allowed once",
          deny: "Denied",
        }[action];
        await expect(marks).toHaveCount(1);
        await expect(marks).toContainText(label);
        await page.reload();
        await expect(timeline).toContainText("Decision received.");
        await expect(marks).toHaveCount(1);
        await expect(marks).toContainText(label);
        await expect(marks).not.toContainText(forbidden);
        await expect(card).not.toBeVisible();
        expect(api.requests).toHaveLength(2);
      });
    },
  );
}

for (const kind of ["permission", "question"] as const) {
  test(
    "103 · failed history writes leave an actionable " +
      kind +
      " and a single retry",
    async ({ page }) => {
      await withChat(page, async ({ host, threadId, api }) => {
        await host.rpcCall("thread.setPolicy", {
          threadId,
          policy: "request_review",
        });
        const question = kind === "question";
        const fence = "\u0060\u0060\u0060";
        api.enqueue(
          question
            ? {
                kind: "sse_text",
                chunks: [
                  fence +
                    "prover-question\n" +
                    JSON.stringify({
                      id: "channel",
                      prompt: "Use which channel?",
                      allowCustom: true,
                      options: [{ id: "o", label: "Web" }],
                    }) +
                    "\n" +
                    fence,
                ],
              }
            : {
                kind: "sse_tool_call",
                id: "once",
                name: "edit_file",
                args: {
                  path: "src/app.ts",
                  oldText: "export const VERSION = '1.0.0';",
                  newText: "export const VERSION = '1.0.7';",
                },
              },
          { kind: "sse_text", chunks: ["Saved once"] },
        );
        await host.rpcCall("thread.prompt", {
          threadId,
          text: "Request confirmation",
          ...(question ? { mode: "plan", grillMe: true } : {}),
        });
        const dock = page.locator(".decision-card");
        await expect(dock).toBeVisible();
        const read = () =>
          host.rpcCall<RpcResult<"thread.get">>("thread.get", { threadId });
        const requestId = async () => {
          const row = await read();
          return (question ? row.pendingQuestions : row.pendingPermissions)?.[0]
            ?.id;
        };
        const id = await requestId();
        expect(id).toBeTruthy();
        if (question)
          await dock.getByRole("textbox").fill("Preserve this reply");
        const send = dock.getByRole("button", {
          name: question ? "Submit" : /Allow once/i,
        });
        const db = new DatabaseSync(join(host.dataDir, "proverd.db"));
        try {
          db.exec("PRAGMA busy_timeout=5000");
          db.exec(
            "CREATE TRIGGER decline_decision BEFORE INSERT ON thread_events WHEN new.kind IN ('permission_resolved','question_resolved') BEGIN SELECT RAISE(ABORT,'private DB detail'); END;",
          );
          await send.click();
          await expect(
            page.getByText(/Decision could not be saved/i),
          ).toBeVisible({ timeout: 3000 });
          await expect(page.locator("body")).not.toContainText(
            /private DB detail/,
          );
          await expect(send).toBeEnabled();
          if (question)
            await expect(dock.getByRole("textbox")).toHaveValue(
              "Preserve this reply",
            );
          expect(
            (await read()).events.some((e) => e.kind === kind + "_resolved"),
          ).toBeFalsy();
          expect(await requestId()).toBe(id);
          const { queue } = db
            .prepare("SELECT queue_json as queue FROM threads WHERE id=?")
            .get(threadId) as { queue: string };
          expect(JSON.parse(queue)).toEqual([]);
          expect(api.requests).toHaveLength(1);
          db.exec("DROP TRIGGER decline_decision");
        } finally {
          db.close();
        }
        await send.click();
        await expect(page.locator(".thread-events")).toContainText(
          "Saved once",
        );
        await expect(page.locator(".decision-history")).toHaveCount(1);
        expect(await requestId()).toBeUndefined();
        expect(api.requests).toHaveLength(2);
      });
    },
  );
  test(
    "103 · malformed " + kind + " responses cannot consume a pending decision",
    async ({ page }) => {
      await withChat(page, async ({ host, threadId }) => {
        const question = kind === "question";
        const wait = host
          .rpcCall(
            question ? "question.ask" : "permission.request",
            question
              ? {
                  threadId,
                  title: "Decide",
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
              : {
                  threadId,
                  title: "Run tests",
                  actionKind: "shell",
                  command: "true",
                },
          )
          .catch(() => null);
        const dock = page.locator(".decision-card");
        await expect(dock).toBeVisible();
        const item = await host.rpcCall<RpcResult<"thread.get">>("thread.get", {
          threadId,
        });
        const id = (
          question ? item.pendingQuestions : item.pendingPermissions
        )?.[0]?.id;
        expect(id).toBeTruthy();
        const call = (data: object) =>
          host.rpcCall(
            question ? "question.answer" : "permission.resolve",
            data,
          );
        for (const bad of question
          ? [
              {
                questionId: id,
                answers: { channel: ["Web"] },
                cancelled: "true",
              },
              { questionId: id, answers: { channel: ["Web"] }, cancelled: 1 },
              {
                questionId: id,
                answers: { channel: ["Web"] },
                cancelled: false,
                extra: 1,
              },
            ]
          : [
              { permissionId: id },
              { permissionId: id, decision: null },
              { permissionId: id, decision: "deny", reason: 42 },
            ])
          await expect(call(bad)).rejects.toThrow(/invalid/i);
        await expect(dock).toBeVisible();
        await call(
          question
            ? { questionId: id, cancelled: true, answers: {} }
            : { permissionId: id, decision: "deny" },
        );
        await wait;
        await expect(dock).not.toBeVisible();
      });
    },
  );
}
