import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { withChat } from "../fixtures/chat";
import type {
  DurableWorkflowRunView as Run,
  DurableWorkflowView as Workflow,
} from "../../packages/protocol/schema";

type Scope = Parameters<Parameters<typeof withChat>[1]>[0];

async function setup({ host, profileId }: Scope) {
  const {
    worktrees: [tree],
  } = await host.rpcCall<{ worktrees: { id: string; repoId: string }[] }>(
    "worktree.list",
  );
  const { workflow } = await host.rpcCall<{ workflow: Workflow }>(
    "workflow.upsert",
    {
      name: "Verify the same output",
      repoId: tree.repoId,
      steps: [
        {
          id: "produce",
          kind: "agent_prompt",
          title: "Check data",
          prompt: "Report what is in the tree",
          provider: "api",
          model: "fixture",
          profileId,
        },
        {
          id: "pause",
          kind: "human_signal",
          title: "Ready",
          prompt: "Verify this result?",
        },
        {
          id: "check",
          kind: "shell_verify",
          title: "Verify",
          command: "git status --short",
        },
      ],
    },
  );
  const read = async () =>
    (
      await host.rpcCall<{ runs: Run[] }>("workflow.runs", {
        workflowId: workflow.id,
      })
    ).runs[0];
  const start = () =>
    host.rpcCall<Run>("workflow.start", {
      workflowId: workflow.id,
      expectedVersion: workflow.version,
      worktreeId: tree.id,
    });
  const approve = ({ run }: Run) =>
    host.rpcCall<Run>("workflow.signal", {
      runId: run.id,
      approved: true,
      expectedRevision: run.runRevision,
      attempt: run.activeAttempt,
      requestId: run.activeRequestId,
      decisionId: "approved_" + run.id,
    });
  return { start, read, approve };
}

for (const drift of ["none", "content", "branch", "next turn"] as const)
  test(
    "95 · workflow checks the completed agent output after a decision · " +
      drift,
    async ({ page }) => {
      await withChat(page, async (scope) => {
        const { host, api, repoPath } = scope;
        const { start, read, approve } = await setup(scope);
        const artifact = join(repoPath, "notes.md");
        await writeFile(artifact, "initial");
        let release!: () => void;
        api.enqueue({
          kind: "sse_text",
          chunks: ["Result ready"],
          waitBeforeFinish: new Promise<void>((resolve) => {
            release = resolve;
          }),
        });
        try {
          await start();
          await expect.poll(() => api.requests.length).toBe(1);
          expect((await read()).steps.map((s) => s.status)).toEqual([
            "running",
            "pending",
            "pending",
          ]);
        } finally {
          release();
        }
        await expect
          .poll(async () => (await read()).run.status)
          .toBe("waiting_signal");
        const ready = await read();
        const output = JSON.parse(ready.steps[0].outputJson);
        expect(output).toMatchObject({
          turn: 1,
          completed: true,
          artifactRevision: expect.any(String),
        });
        if (drift === "none") {
          await page.goto("about:blank");
          await host.restart();
        } else if (drift === "content") {
          // Preserve file size, index, status and HEAD. Only the bytes change.
          await writeFile(artifact, "updated");
        } else if (drift === "branch") {
          execFileSync("git", ["switch", "-q", "-c", "other"], {
            cwd: repoPath,
          });
        } else {
          api.enqueue({ kind: "sse_text", chunks: ["Another result"] });
          await host.rpcCall("thread.prompt", {
            threadId: output.threadId,
            text: "Now do something else",
          });
          await expect
            .poll(
              async () =>
                (
                  await host.rpcCall<{ thread: { status: string } }>(
                    "thread.get",
                    { threadId: output.threadId },
                  )
                ).thread.status,
            )
            .toBe("idle");
        }
        await approve(ready);
        await expect
          .poll(async () => (await read()).run.status)
          .not.toBe("running");
        const final = await read();
        if (drift === "none") {
          expect(final.run.status).toBe("completed");
          const outcome = JSON.parse(final.steps[2].outputJson);
          expect(outcome).toMatchObject({ exitCode: 0 });
          await approve(ready);
          expect((await read()).steps[2]).toEqual(final.steps[2]);
        } else {
          expect(final.run.status).toBe("failed");
          expect(final.run.lastError).toMatch(/artifact|changed/i);
          expect(final.steps[2].outputJson).not.toMatch(/exitCode/);
        }
        expect(api.requests).toHaveLength(drift === "next turn" ? 2 : 1);
      });
    },
  );

test("95 · cancelling the running workflow and restarting before a late reply cannot launch the verifier", async ({
  page,
}) => {
  await withChat(page, async (scope) => {
    const { api, host } = scope;
    const { start, read } = await setup(scope);
    let finish!: () => void;
    api.enqueue({
      kind: "sse_text",
      chunks: ["In progress"],
      waitBeforeFinish: new Promise<void>((resolve) => {
        finish = resolve;
      }),
    });
    try {
      const started = await start();
      await expect.poll(() => api.requests.length).toBe(1);
      await host.rpcCall("workflow.cancel", { runId: started.run.id });
      await expect
        .poll(async () => (await read()).run.status)
        .toBe("cancelled");
      await page.goto("about:blank");
      await host.restart();
    } finally {
      finish();
    }
    const result = await read();
    expect(result.run.status).toBe("cancelled");
    expect(result.steps.map((s) => s.status)).toEqual([
      "cancelled",
      "pending",
      "pending",
    ]);
    expect(api.requests).toHaveLength(1);
  });
});

test("95 · review the exact workflow reply without moving chats or losing the approval note", async ({
  page,
}) => {
  await withChat(page, async (scope) => {
    const { start, read } = await setup(scope);
    const { host, api } = scope;
    api.enqueue({
      kind: "sse_text",
      chunks: ["Original **answer** for review"],
    });
    await start();
    await expect
      .poll(async () => (await read()).run.status)
      .toBe("waiting_signal");
    const pending = await read();
    const output = JSON.parse(pending.steps[0].outputJson);
    api.enqueue({ kind: "sse_text", chunks: ["UNRELATED_LATER_TURN"] });
    await host.rpcCall("thread.prompt", {
      threadId: output.threadId,
      text: "Separate follow-up",
    });
    await expect
      .poll(
        async () =>
          (
            await host.rpcCall<{ thread: { status: string } }>("thread.get", {
              threadId: output.threadId,
            })
          ).thread.status,
      )
      .toBe("idle");
    await page.getByTestId("nav-automations").click();
    await page
      .getByTestId("automations-subtabs")
      .getByText("Workflows", { exact: true })
      .click();
    const card = page
      .getByTestId("workflow-studio")
      .locator(".flow-run")
      .filter({ hasText: "Verify the same output" });
    const note = card.getByRole("textbox", { name: "Review note" });
    await note.fill("Keep this note");
    const show = card.getByRole("button", { name: /View reply.*turn 1/i });
    await expect(show).toBeVisible({ timeout: 3500 });
    await show.click();
    const detail = card.getByRole("region", { name: "Agent reply" });
    await expect(detail).toContainText("Original answer for review");
    await expect(detail).not.toContainText("UNRELATED_LATER_TURN");
    await expect(detail.locator("strong")).toHaveText("answer");
    await expect(note).toHaveValue("Keep this note");
    await page.setViewportSize({ width: 390, height: 760 });
    await expect(detail).toContainText("Original answer for review");
    await expect(note).toHaveValue("Keep this note");
    expect(
      await card.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(2);
    await card.getByRole("button", { name: /Hide reply.*turn 1/i }).click();
    await expect(detail).toHaveCount(0);
    await expect(note).toHaveValue("Keep this note");
    expect(api.requests).toHaveLength(2);
  });
});
