import { test, expect, type Page } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withChat } from "../fixtures/chat";
import type {
  RacingComparison,
  RacingSession,
  RacingJudgePreview,
  Worktree,
  RacingComposition,
  RacingRestorePreview,
  RacingSnapshot,
} from "../../packages/protocol/schema";

import type { IsolatedProverd } from "../fixtures/proverd";

async function reverseRequest(
  host: IsolatedProverd,
  sessionId: string,
  receiptId: string,
) {
  const { previewId, revision } = await host.rpcCall<RacingRestorePreview>(
    "racing.previewRestore",
    { sessionId, receiptId },
  );
  return { sessionId, receiptId, previewId, revision, confirmed: true };
}

async function open(page: Page) {
  await page.getByTestId("more-inspector-tools-btn").click();
  await page.getByRole("menuitem", { name: "Racing" }).click();
  await expect(
    page.getByText("Parallel review", { exact: true }),
  ).toBeVisible();
}
test("29 · start on a dirty snapshot, review two candidates, combine hunks and recover only the written files", async ({
  page,
}) => {
  await withChat(page, async ({ api, host, repoPath }) => {
    const local = "Local edits before launch\n";
    await writeFile(join(repoPath, "README.md"), local);
    await writeFile(join(repoPath, "private-notes.txt"), "Do not share");
    await open(page);
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true });
    const files = page.locator(".race-origin");
    await expect(files).toContainText("1/2");
    await files.locator("summary").click();
    await expect(files).toContainText("private-notes.txt");
    await files.locator("summary").click();
    api.enqueue(
      { kind: "sse_text", chunks: ["Candidate 1"] },
      { kind: "sse_text", chunks: ["Candidate 2"] },
    );
    const prompt = page.getByPlaceholder(/Enter one task/);
    await prompt.fill("Independently improve greeting");
    await writeFile(join(repoPath, "README.md"), local + "revised\n");
    for (const i of [1, 2]) {
      await expect(page.getByLabel("Engine #" + i)).toContainText(
        "API Profiles",
      );
      await expect(page.getByLabel("Model #" + i)).toContainText("fixture");
    }
    await button("Launch Race").click();
    await expect(
      page.getByText(/Files or selection changed/).first(),
    ).toBeVisible();
    await expect(prompt).toHaveValue("Independently improve greeting");
    await button("Refresh starting point").click();
    await expect(files).toContainText("1/2");
    await button("Launch Race").click();
    const review = page.locator(".race-review");
    await expect(review).toContainText("Independently improve greeting");
    await expect(prompt).toHaveValue("");
    const {
      sessions: [session],
    } = await host.rpcCall<{ sessions: RacingSession[] }>("racing.list");
    const { worktrees } = await host.rpcCall<{ worktrees: Worktree[] }>(
      "worktree.list",
    );
    const paths = session.candidates.map(
      (c) => worktrees.find((w) => w.id === c.worktreeId)!.path,
    );
    await expect
      .poll(
        async () =>
          (
            await host.rpcCall<RacingComparison>("racing.compare", {
              sessionId: session.id,
            })
          ).results.length,
      )
      .toBe(2);
    for (const path of paths) {
      expect(await readFile(join(path, "README.md"), "utf8")).toBe(
        local + "revised\n",
      );
      await expect(
        readFile(join(path, "private-notes.txt")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    }
    const code = join(repoPath, "src/app.ts");
    const before = await readFile(code, "utf8");
    await writeFile(
      join(paths[0], "src/app.ts"),
      before.replace("Hello", "Good morning").replace("1.0.0", "2.0.0"),
    );
    await writeFile(join(paths[1], "README.md"), "From the second copy\n");
    await button("Refresh comparison").click();
    const options = review.locator(".race-candidate");
    await expect(options).toHaveCount(2);
    await expect(options.first()).toContainText("0/2");
    await options
      .first()
      .locator(".race-hunk")
      .first()
      .locator("label")
      .first()
      .click();
    await options.last().getByText("README.md").click();
    await expect(review).toContainText("2 selected");
    await button("Preview changes").click();
    await expect(review.locator(".race-preview")).toContainText("src/app.ts");
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "comparison.png"),
      });
    await button("Apply changes").click();
    await expect(review.locator(".race-receipt")).toContainText("Applied");
    expect(await readFile(code, "utf8")).toBe(
      before.replace("Hello", "Good morning"),
    );
    expect(await readFile(join(repoPath, "README.md"), "utf8")).toBe(
      "From the second copy\n",
    );
    expect(await readFile(join(repoPath, "private-notes.txt"), "utf8")).toBe(
      "Do not share",
    );
    await button("Restore originals").click();
    const reverse = review.locator(".race-restore-preview");
    await expect(reverse).toContainText("From the second copy");
    await expect(reverse).toContainText("revised");
    await expect(reverse).not.toContainText("Do not share");
    expect(await readFile(code, "utf8")).toBe(
      before.replace("Hello", "Good morning"),
    );
    await button("Cancel").click();
    await expect(reverse).toHaveCount(0);
    await button("Restore originals").click();
    await expect(reverse).toContainText("src/app.ts");
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "restore-preview.png"),
      });
    await button("Confirm restore").click();
    await expect(review.locator(".race-receipt")).toContainText(
      "Restored originals",
    );
    expect(await readFile(code, "utf8")).toBe(before);
    expect(await readFile(join(repoPath, "README.md"), "utf8")).toBe(
      local + "revised\n",
    );
  });
});

test("29 · reject forged choices, stale candidates and repeated confirmation across two devices", async ({
  page,
}) => {
  await withChat(page, async ({ api, host, repoPath, profileId }) => {
    const { pairDevice } = await import("../fixtures/proverd");
    const peer = await pairDevice(host, "Reviewer");
    const spectator = await pairDevice(host, "Observer", "view");
    const {
      worktrees: [wt],
    } = await host.rpcCall<{ worktrees: Worktree[] }>("worktree.list");
    const point = await host.rpcCall<RacingSnapshot>("racing.snapshot", {
      repoId: wt.repoId,
      worktreeId: wt.id,
    });
    const candidate = { provider: "api", profileId, model: "fixture" };
    api.enqueue(
      { kind: "sse_text", chunks: ["A"] },
      { kind: "sse_text", chunks: ["B"] },
    );
    const { session } = await host.rpcCall<{ session: RacingSession }>(
      "racing.start",
      {
        repoId: wt.repoId,
        sourceWorktreeId: wt.id,
        snapshotStamp: point.stamp,
        includePaths: [],
        candidates: [candidate, candidate],
        prompt: "Test atomic delivery",
      },
    );
    const sessionId = session.id;
    const read = () =>
      host.rpcCall<RacingComparison>("racing.compare", { sessionId });
    await expect.poll(async () => (await read()).results.length).toBe(2);
    const { worktrees } = await host.rpcCall<{ worktrees: Worktree[] }>(
      "worktree.list",
    );
    const path = worktrees.find(
      (w) => w.id === session.candidates[0].worktreeId,
    )!.path;
    const file = join(path, "README.md");
    const output = join(repoPath, "README.md");
    const original = await readFile(output, "utf8");
    const review = "approved changes\n";
    await writeFile(file, review);
    const c = (await read()).results[0];
    const base = {
      sessionId,
      targetId: wt.id,
      choices: [{ worktreeId: c.worktreeId, hunks: c.hunks.map((h) => h.id) }],
    };
    const { revision, previewId } = await peer.call<RacingComposition>(
      "racing.compose",
      base,
    );
    const commit = { ...base, revision, previewId, confirmed: true };
    await expect(spectator.call("racing.compose", base)).rejects.toThrow();
    await expect(spectator.call("racing.deliver", commit)).rejects.toThrow();
    await expect(host.rpcCall("racing.deliver", commit)).rejects.toThrow();
    await expect(
      peer.call("racing.deliver", { ...commit, patch: "injected" }),
    ).rejects.toThrow();
    await expect(
      peer.call("racing.deliver", { ...base, revision, previewId }),
    ).rejects.toThrow();
    await expect(
      host.rpcCall("racing.compose", {
        ...base,
        choices: [{ worktreeId: c.worktreeId, hunks: ["invalid"] }],
      }),
    ).rejects.toThrow();
    const { execFileSync } = await import("node:child_process");
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repoPath, encoding: "utf8" }).trim();
    const initialBranch = git("branch", "--show-current");
    git("switch", "-qc", "same-tree");
    await expect(peer.call("racing.deliver", commit)).rejects.toThrow();
    expect(await readFile(output, "utf8")).toBe(original);
    git("switch", "-q", initialBranch);
    await writeFile(file, "later edit\n");
    await expect(peer.call("racing.deliver", commit)).rejects.toThrow();
    expect(await readFile(output, "utf8")).toBe(original);
    await writeFile(file, review);
    await writeFile(output, "concurrent local change");
    await expect(peer.call("racing.deliver", commit)).rejects.toThrow();
    expect(await readFile(output, "utf8")).toBe("concurrent local change");
    await writeFile(output, original);
    const owner = await host.rpcCall<RacingComposition>("racing.compose", base);
    const third = await peer.call<RacingComposition>("racing.compose", base);
    await expect(peer.call("racing.deliver", commit)).rejects.toThrow();
    const other = { ...commit, previewId: third.previewId };
    const simultaneous = await Promise.allSettled([
      host.rpcCall("racing.deliver", { ...commit, previewId: owner.previewId }),
      peer.call("racing.deliver", other),
    ]);
    expect(simultaneous.filter((r) => r.status === "fulfilled")).toHaveLength(
      1,
    );
    expect(await readFile(output, "utf8")).toBe(review);
    const receipt = (await read()).last!.receipt;
    const request = { sessionId, receiptId: receipt.id };
    await expect(peer.call("racing.previewRestore", request)).rejects.toThrow();
    await expect(
      host.rpcCall("racing.restore", { ...request, confirmed: true }),
    ).rejects.toThrow();
    const old = await reverseRequest(host, sessionId, receipt.id);
    await expect(peer.call("racing.restore", old)).rejects.toThrow();
    await expect(
      host.rpcCall("racing.restore", { ...old, previewId: "forged" }),
    ).rejects.toThrow();
    git("switch", "-q", "same-tree");
    expect((await read()).last!.blocked).toBe("checkout");
    await expect(host.rpcCall("racing.restore", old)).rejects.toThrow();
    git("switch", "-q", initialBranch);
    git("add", "README.md");
    expect((await read()).last!.blocked).toBe("index");
    await expect(host.rpcCall("racing.restore", old)).rejects.toThrow();
    expect(await readFile(output, "utf8")).toBe(review);
    git("restore", "--staged", "README.md");
    const fresh = await reverseRequest(host, sessionId, receipt.id);
    await expect(host.rpcCall("racing.restore", old)).rejects.toThrow();
    await host.rpcCall("racing.restore", fresh);
    await expect(host.rpcCall("racing.restore", fresh)).rejects.toThrow();
    expect(await readFile(output, "utf8")).toBe(original);
    await expect(peer.call("racing.deliver", other)).rejects.toThrow();
    await expect(
      host.rpcCall("racing.deliver", { ...commit, previewId: owner.previewId }),
    ).rejects.toThrow();
    const again = await host.rpcCall<RacingComposition>("racing.compose", base);
    const applied = await host.rpcCall<{ id: string }>("racing.deliver", {
      ...base,
      revision: again.revision,
      previewId: again.previewId,
      confirmed: true,
    });
    const beforeRestart = await reverseRequest(host, sessionId, applied.id);
    await writeFile(output, "newer");
    await page.goto("about:blank"); // API restart here. Live reconnect is exercised in 01.
    await host.restart();
    const recovery = (await read()).last!;
    expect(recovery.receipt.id).toBe(applied.id);
    expect(recovery.conflicts).toEqual(["README.md"]);
    await expect(
      host.rpcCall("racing.restore", beforeRestart),
    ).rejects.toThrow();
    await expect(
      host.rpcCall("racing.previewRestore", {
        sessionId,
        receiptId: applied.id,
      }),
    ).rejects.toThrow();
    expect(await readFile(output, "utf8")).toBe("newer");
  });
});

test("29 · verification sees the exact composed copy while a third candidate continues independently", async ({
  page,
}) => {
  await withChat(page, async ({ api, profileId, host, repoPath }) => {
    const {
      worktrees: [wt],
    } = await host.rpcCall<{ worktrees: Worktree[] }>("worktree.list");
    const candidate = { provider: "api", profileId, model: "fixture" };
    let finish!: () => void;
    const waitBeforeFinish = new Promise<void>((done) => {
      finish = done;
    });
    try {
      api.enqueue(
        { kind: "sse_text", chunks: ["one"] },
        { kind: "sse_text", chunks: ["two"] },
        { kind: "sse_text", chunks: ["ongoing"], waitBeforeFinish },
      );
      const { session } = await host.rpcCall<{ session: RacingSession }>(
        "racing.start",
        {
          repoId: wt.repoId,
          sourceWorktreeId: wt.id,
          candidates: [candidate, candidate, candidate],
          prompt: "Candidates with gates",
        },
      );
      const sessionId = session.id;
      const read = () =>
        host.rpcCall<RacingComparison>("racing.compare", { sessionId });
      await expect.poll(async () => (await read()).results.length).toBe(2);
      const { worktrees } = await host.rpcCall<{ worktrees: Worktree[] }>(
        "worktree.list",
      );
      const [a, b] = (await read()).results.map(
        (c) => worktrees.find((w) => w.id === c.worktreeId)!,
      );
      await writeFile(join(a.path, "README.md"), "chosen\n");
      await writeFile(join(b.path, "proof.md"), "new test\n");
      await writeFile(
        join(repoPath, "prover.yaml"),
        "verification:\n  checks:\n    - name: requires-proof\n      command: test -s proof.md\n      required: true\n",
      );
      const choices = (await read()).results.map((c) => ({
        worktreeId: c.worktreeId,
        hunks: c.hunks.map((h) => h.id),
      }));
      const select = async (count: number) => {
        const request = {
          sessionId,
          targetId: wt.id,
          choices: choices.slice(0, count),
        };
        const { validation, revision, previewId } =
          await host.rpcCall<RacingComposition>("racing.compose", request);
        expect(validation.status).toEqual("approval_required");
        return { ...request, revision, previewId, confirmed: true };
      };
      const missing = await select(1);
      await expect(host.rpcCall("racing.deliver", missing)).rejects.toThrow();
      expect(await host.rpcCall("racing.verify", missing)).toMatchObject({
        status: "failed",
        checks: [{ exitCode: 1 }],
      });
      await expect(host.rpcCall("racing.deliver", missing)).rejects.toThrow();
      const combined = await select(2);
      expect(await host.rpcCall("racing.verify", combined)).toMatchObject({
        status: "passed",
        checks: [{ exitCode: 0 }],
      });
      await expect(readFile(join(repoPath, "proof.md"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(host.rpcCall("racing.verify", combined)).rejects.toThrow();
      const result = await host.rpcCall<{ id: string }>(
        "racing.deliver",
        combined,
      );
      expect(await readFile(join(repoPath, "proof.md"), "utf8")).toBe(
        "new test\n",
      );
      expect((await read()).unavailable).toHaveLength(1);
      await host.rpcCall(
        "racing.restore",
        await reverseRequest(host, sessionId, result.id),
      );
      await expect(host.rpcCall("racing.deliver", combined)).rejects.toThrow();
      await expect(readFile(join(repoPath, "proof.md"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      finish();
    }
  });
});

test("29 · scores cover staged, committed and new files, never a different revision on the same turn", async ({
  page,
}) => {
  const { execFileSync } = await import("node:child_process");
  await withChat(page, async ({ api, host, profileId, repoPath }) => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Tester",
          "-c",
          "user.email=fixture@example.invalid",
          ...args,
        ],
        { cwd, encoding: "utf8" },
      );
    const checks =
      "verification:\n  checks:\n    - name: check\n      command: test -f README.md\n      required: true\n";
    await writeFile(join(repoPath, "prover.yaml"), checks);
    git(repoPath, "add", "prover.yaml");
    git(repoPath, "commit", "-qm", "fixture checks");
    const {
      worktrees: [wt],
    } = await host.rpcCall<{ worktrees: Worktree[] }>("worktree.list");
    api.enqueue(
      ...["A", "B", "C"].map((x) => ({
        kind: "sse_text" as const,
        chunks: [x],
      })),
    );
    const candidate = { provider: "api", profileId, model: "fixture" };
    const { session } = await host.rpcCall<{ session: RacingSession }>(
      "racing.start",
      {
        repoId: wt.repoId,
        sourceWorktreeId: wt.id,
        candidates: [candidate, candidate, candidate],
        prompt: "Compare all revisions",
      },
    );
    const sessionId = session.id;
    const read = () =>
      host.rpcCall<RacingComparison>("racing.compare", { sessionId });
    const score = async () =>
      (
        await host.rpcCall<{ session: RacingSession }>("racing.judge", {
          sessionId,
        })
      ).session;
    await expect.poll(async () => (await read()).results.length).toBe(3);
    const { worktrees } = await host.rpcCall<{ worktrees: Worktree[] }>(
      "worktree.list",
    );
    const paths = session.candidates.map(
      (c) => worktrees.find((w) => w.id === c.worktreeId)!.path,
    );
    for (const [i, dir] of paths.entries()) {
      await writeFile(join(dir, "feature.md"), "Candidate " + i + "\n");
      if (i < 2) git(dir, "add", "feature.md");
      if (i === 1) git(dir, "commit", "-qm", "candidate");
    }
    const first = await score();
    expect(first.candidates.map((c) => c.additions)).toEqual([1, 1, 1]);
    expect(first.candidates.map((c) => c.judgeScore)).toEqual([
      null,
      null,
      null,
    ]);
    const params = {
      threadId: session.candidates[1].threadId,
      worktreeId: session.candidates[1].worktreeId,
    };
    const verify = async () => {
      const { ticket } = await host.rpcCall<{ ticket: string }>(
        "verification.preview",
        params,
      );
      const { report } = await host.rpcCall<{ report: { passed: boolean } }>(
        "verification.run",
        { ...params, ticket },
      );
      expect(report.passed).toBe(true);
    };
    await host.rpcCall("usage.setBudget", { judgeProfileId: profileId });
    await page.reload();
    await page
      .locator(".session-row")
      .getByText("Interaction tests", { exact: true })
      .click();
    await open(page);
    const review = page.locator(".race-review");
    await expect(review).toContainText("Compare all revisions");
    const second = review.locator(".race-candidate").nth(1);
    await expect(second).toContainText("Not scored");
    await second.getByRole("button", { name: "Review checks…" }).click();
    await second.getByRole("button", { name: "Run once" }).click();
    await expect(second).toContainText("Verified");
    await review
      .getByRole("button", { name: "Score verified results" })
      .click();
    await expect(second).toContainText("Recommended");
    const judged = await score();
    expect(judged.winnerThreadId).toBe(params.threadId);
    expect(judged.candidates[1].judgeScore).toBeGreaterThan(0);
    const prior = api.requests.length;
    const preview = () =>
      host.rpcCall<RacingJudgePreview>("racing.previewJudge", { sessionId });
    const send = (ticket?: string) =>
      host.rpcCall("racing.judge", {
        sessionId,
        confirmJudgeProfileId: profileId,
        ticket,
      });
    await expect(send()).rejects.toThrow(/preview/i);
    const model = review.getByRole("button", { name: "Preview model review" });
    await model.click();
    const panel = review.getByRole("region", {
      name: "Model review",
      exact: true,
    });
    await expect(panel).toContainText("Primary / fixture");
    await expect(panel).toContainText(new URL(api.baseUrl).origin);
    const payload = panel.getByRole("region", { name: "Review payload" });
    await expect(payload).toContainText("Candidate 1");
    await expect(payload).not.toContainText(params.threadId);
    await expect(payload).not.toContainText(repoPath);
    await expect(payload).not.toContainText("Candidate 0");
    await panel.getByRole("button", { name: "Cancel" }).click();
    await model.click();
    await expect(panel).toBeVisible();
    expect(api.requests).toHaveLength(prior);
    const verdict = JSON.stringify([
      { id: "B", score: 92, notes: "Covers the expected case" },
    ]);
    const visible = JSON.parse(await payload.innerText());
    api.enqueue({
      kind: "sse_text",
      chunks: [verdict],
      promptTokens: 150,
      completionTokens: 42,
    });
    await panel.getByRole("button", { name: "Send once" }).click();
    await expect(second).toContainText("Covers the expected case");
    await expect(second).toContainText("Recommended");
    await expect(second).toContainText("Score 92.0");
    const posted = api.requests[prior].body;
    expect(
      JSON.parse((posted.messages as { content: string }[]).at(-1)!.content),
    ).toEqual(visible);
    expect(posted.tools).toBeUndefined();
    const usage = await host.rpcCall<{
      entries: { inputTokens: number; outputTokens: number }[];
    }>("usage.entries", { source: "judge" });
    expect(usage.entries).toMatchObject([
      { inputTokens: 150, outputTokens: 42 },
    ]);
    expect(api.requests).toHaveLength(prior + 1);
    await model.click();
    api.enqueue({ kind: "sse_text", chunks: ["[]"] });
    await panel.getByRole("button", { name: "Send once" }).click();
    await expect(review.getByRole("alert")).toContainText(/incomplete/i);
    await expect(second).not.toContainText("Recommended");
    const old = await preview();
    await host.rpcCall("usage.setBudget", { judgeProfileId: "" });
    await expect(send(old.ticket)).rejects.toThrow(/profile/i);
    await host.rpcCall("usage.setBudget", { judgeProfileId: profileId });
    await expect(send(old.ticket)).rejects.toThrow(/preview/i);
    expect(api.requests).toHaveLength(prior + 2);
    const { ticket } = await preview();
    let release!: () => void;
    const waitBeforeReply = new Promise<void>((ready) => {
      release = ready;
    });
    api.enqueue({
      kind: "json",
      body: { choices: [{ message: { content: verdict } }] },
      waitBeforeReply,
    });
    const outcome = send(ticket).then(
      () => "accepted",
      (e) => String(e),
    );
    try {
      await expect.poll(() => api.requests.length).toBe(prior + 3);
      await expect(send(ticket)).rejects.toThrow(/preview/i);
      await writeFile(join(paths[1], "feature.md"), "unchecked\n");
    } finally {
      release();
    }
    expect(await outcome).toMatch(/verify|changed/i);
    expect(api.requests).toHaveLength(prior + 3);
    const result = (await read()).results.find(
      (c) => c.worktreeId === params.worktreeId,
    );
    expect(result?.verification).not.toBe(true);
    await review.getByRole("button", { name: "Refresh comparison" }).click();
    await expect(second).toContainText("Recheck this revision");
    await expect(second).not.toContainText("Recommended");
    await expect(second).toContainText("Not scored");
    const stale = await score();
    expect(stale.winnerThreadId).toBeFalsy();
    expect(stale.candidates[1].judgeScore).toBeNull();
    await verify();
    // Each open review refreshes on verification.updated. A concurrent
    // read-only comparison must not turn a verified result into a busy one.
    const [firstView, rescored, secondView] = await Promise.all([
      read(),
      score(),
      read(),
    ]);
    expect(rescored.winnerThreadId, rescored.candidates[1].judgeNotes).toBe(
      params.threadId,
    );
    for (const view of [firstView, secondView]) {
      expect(view.unavailable).toEqual([]);
      expect(view.results).toHaveLength(3);
      expect(
        view.results.find((c) => c.worktreeId === params.worktreeId)?.verification,
      ).toBe(true);
    }
    const quota = await preview();
    api.enqueue({ kind: "rate_limit_429", retryAfterSec: 120 });
    await expect(send(quota.ticket)).rejects.toThrow(/unavailable/i);
    await expect(preview()).rejects.toThrow(/cooling/i);
    expect(api.requests).toHaveLength(prior + 4);
    await writeFile(
      join(paths[1], "prover.yaml"),
      checks.replace("test -f README.md", "test -f missing-file"),
    );
    expect((await score()).winnerThreadId).toBeFalsy();
    expect(git(repoPath, "status", "--porcelain")).toBe("");
  });
});
