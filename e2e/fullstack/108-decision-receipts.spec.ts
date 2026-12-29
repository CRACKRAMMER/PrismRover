import { expect, test } from "@playwright/test";
import type { RpcResult } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";
import { pairDevice } from "../fixtures/proverd";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

const privateText = "personal-review-material";
const decisionId = "choice_0123456789abcdef0123456789abcdef";
for (const question of [false, true]) {
  const action = question ? "question.answer" : "permission.resolve";
  test(
    "108 · " +
      action +
      " atomically binds a device, turn and immutable request and returns a safe receipt once",
    async ({ page }) => {
      await withChat(page, async ({ host, threadId }) => {
        const device = await pairDevice(host, "reviewer");
        const other = await pairDevice(host, "second");
        const { receiptScope } =
          await device.call<RpcResult<"device.access">>("device.access");
        const put = question
          ? host.rpcCall("question.ask", {
              threadId,
              questions: [
                {
                  id: "range",
                  prompt: "Select a range",
                  allowCustom: true,
                  multiSelect: false,
                  options: [{ id: "a", label: "Quarter" }],
                },
              ],
            })
          : host.rpcCall("permission.request", {
              threadId,
              toolName: "Edit",
              input: { path: privateText + ".md" },
            });
        const waiting = put.catch(() => null);
        const current = () =>
          host.rpcCall<RpcResult<"thread.get">>("thread.get", { threadId });
        const pending = async () => {
          const res = await current();
          return (
            (question ? res.pendingQuestions : res.pendingPermissions) ?? []
          );
        };
        await expect.poll(async () => (await pending()).length).toBe(1);
        const [item] = await pending();
        const { thread } = await current();
        const expected = {
          threadId,
          worktreeId: item.worktreeId,
          createdAt: item.createdAt,
          turn: thread.turnCount,
          receiptScope,
        };
        const input = question
          ? { questionId: item.id, answers: { range: [privateText] } }
          : { permissionId: item.id, decision: "deny", reason: privateText };
        const cmd = { decisionId, expected, ...input };
        const lookup = () =>
          device.call<RpcResult<"command.lookup">>("command.lookup", {
            commandId: decisionId,
          });
        const history = async () =>
          (await current()).events.filter(
            (e) =>
              e.kind ===
              (question ? "question_resolved" : "permission_resolved"),
          );
        for (const wrong of [
          { threadId: "wrong" },
          { turn: expected.turn + 1 },
          { worktreeId: "other" },
          { createdAt: "stale" },
          { receiptScope: "other" },
        ]) {
          await expect(
            device.call(action, {
              ...cmd,
              expected: { ...expected, ...wrong },
            }),
          ).rejects.toThrow();
        }
        await expect(
          device.call(action, { ...input, decisionId }),
        ).rejects.toThrow();
        await expect(
          device.call(action, { ...input, expected }),
        ).rejects.toThrow();
        await expect(
          device.call(action, { ...input, expected, decisionId: null }),
        ).rejects.toThrow();
        expect(await lookup()).toEqual({ found: false });
        expect(await pending()).toHaveLength(1);
        const db = new DatabaseSync(join(host.dataDir, "proverd.db"));
        try {
          db.exec("PRAGMA busy_timeout=5000");
          db.exec(
            "CREATE TRIGGER stop_decision BEFORE INSERT ON command_receipt_ledger WHEN NEW.command_id='" +
              decisionId +
              "' BEGIN SELECT RAISE(ABORT,'private-store-error'); END;",
          );
          await expect(device.call(action, cmd)).rejects.toThrow(
            /could not be saved/i,
          );
          expect(await pending()).toHaveLength(1);
          expect(await history()).toHaveLength(0);
          expect(await lookup()).toEqual({ found: false });
          db.exec("DROP TRIGGER stop_decision");
        } finally {
          db.close();
        }
        const results = await Promise.all([
          device.call(action, cmd),
          device.call(action, cmd),
        ]);
        expect(JSON.stringify(results)).not.toContain(privateText);
        expect(
          results.filter((r) => (r as { replayed?: boolean }).replayed),
        ).toHaveLength(1);
        await expect(waiting).resolves.toBeTruthy();
        expect(await pending()).toHaveLength(0);
        const rows = await history();
        expect(rows).toHaveLength(1);
        expect(rows[0].payload).toMatchObject({ handledBy: "device" });
        expect(JSON.stringify(rows)).not.toContain(privateText);
        const result = await lookup();
        expect(result).toMatchObject({
          found: true,
          receipt: {
            operation: action,
            result: {
              committedEvent: {
                id: rows[0].id,
                eventId: rows[0].eventId,
                timestamp: rows[0].timestamp,
              },
            },
            status: "completed",
            effectId: item.id,
            turn: thread.turnCount,
            target: { threadId, worktreeId: item.worktreeId },
          },
        });
        expect(JSON.stringify(result)).not.toContain(privateText);
        for (const unseen of [
          host.rpcCall("command.lookup", { commandId: decisionId }),
          other.call("command.lookup", { commandId: decisionId }),
        ]) {
          await expect(unseen).resolves.toEqual({ found: false });
        }
        await expect(
          device.call(action, {
            ...cmd,
            ...(question
              ? { answers: { range: ["Changed"] } }
              : { reason: "Changed" }),
          }),
        ).rejects.toThrow(/conflict/i);
        expect(await history()).toHaveLength(1);
        await expect(page.locator(".decision-history")).toContainText(
          /Paired device/,
        );
        await expect(page.locator(".decision-history time")).toHaveCount(1);
        // Regaining control must not resurrect receipts from a prior grant.
        await host.rpcCall("device.setAccess", {
          id: device.id,
          access: "view",
        });
        await host.rpcCall("device.setAccess", {
          id: device.id,
          access: "control",
        });
        await expect(device.call(action, cmd)).rejects.toThrow(/conflict/i);
        expect(await lookup()).toEqual({ found: false });
      });
    },
  );
}
