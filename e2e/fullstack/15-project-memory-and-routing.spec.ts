import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { createTempGitRepo } from "../fixtures/gitRepo";
import { startIsolatedProverd, type IsolatedProverd } from "../fixtures/proverd";
import { attachBrowserErrorCollector, seedLiveConnection, startWebPreview } from "../fixtures/webServer";

interface Memory {
  id: string;
  repoId: string;
  fileName: string;
  pathGlobs: string[];
  revision: string;
  content: string;
  enabled: boolean;
}
type Worktree = { id: string; repoId: string; path: string };

async function project(host: IsolatedProverd, name: string) {
  const repo = await createTempGitRepo(host.home, name);
  await host.rpcCall("repo.add", { path: repo.path });
  const { worktrees } = await host.rpcCall<{ worktrees: Worktree[] }>("worktree.list");
  const wt = worktrees.find(w => w.path === repo.path)!;
  expect(wt).toBeDefined();
  const { thread } = await host.rpcCall<{ thread: { id: string } }>("thread.create", {
    worktreeId: wt.id, title: name + " session", provider: "codex", policy: "turbo",
  });
  return { ...wt, threadId: thread.id };
}

function list(host: IsolatedProverd, repoId: string) {
  return host.rpcCall<{ memories: Memory[] }>("memory.list", { repoId }).then(r => r.memories);
}

test("Markdown memory is isolated by project, detects stale edits and cannot return after deletion", async () => {
  const host = await startIsolatedProverd();
  try {
    const a = await project(host, "alpha-source");
    const b = await project(host, "beta-private");
    const save = (repoId: string, content: string) => host.rpcCall<{ memory: Memory }>("memory.upsert", {
      memory: { id: "shared", repoId, title: "Same name", fileName: "guide.md", content,
        category: "convention", pathGlobs: ["src/**"], pinned: false, enabled: true, updatedAt: "" },
    }).then(r => r.memory);
    const first = await save(a.repoId, "ALPHA_ONLY");
    const second = await save(b.repoId, "BETA_ONLY");
    expect(first.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(first.pathGlobs).toEqual(["src/**"]);
    const file = join(a.path, ".prover/memory/guide.md");
    const text = await readFile(file, "utf8");
    expect(text).toContain("ALPHA_ONLY");
    expect(await list(host, b.repoId)).toEqual([second]);
    const meta = async (tool: string, args: object = {}) => {
      const result = await host.rpcCall<{ output: string }>("rover.metaTool", { threadId: a.threadId, tool, args });
      return JSON.parse(result.output);
    };
    for (const tool of ["read_repo_memory", "rover_list_context", "rover_search_threads", "rover_workbench_overview"]) {
      expect(JSON.stringify(await meta(tool))).not.toMatch(/BETA_ONLY|beta-private/);
      await expect(meta(tool, { repoId: b.repoId })).rejects.toThrow(/scope/);
    }
    await expect(meta("rover_dispatch_worker", { repoId: a.repoId, worktreeId: b.id, prompt: "no" })).rejects.toThrow(/scope/);
    await expect(meta("swarm_board_read", { swarmId: "unknown" })).rejects.toThrow();
    await expect(meta("agent_status", { threadId: b.threadId, childThreadId: b.threadId })).rejects.toThrow();
    expect((await meta("read_repo_memory", { paths: ["src/foo.ts"] })).memories).toEqual([first]);
    expect((await meta("read_repo_memory", { paths: ["src2/foo.ts"] })).memories).toEqual([]);
    await writeFile(file, text.replace("ALPHA_ONLY", "EXTERNAL_CHANGE"));
    await expect(host.rpcCall("memory.upsert", { memory: first })).rejects.toThrow(/changed/);
    const remove = (memory: Memory) => host.rpcCall("memory.delete", {
      repoId: memory.repoId, id: memory.id, expectedRevision: memory.revision,
    });
    await expect(remove(first)).rejects.toThrow(/changed/);
    const [fresh] = await list(host, a.repoId);
    expect(fresh.content).toContain("EXTERNAL_CHANGE");
    const { memory: disabled } = await host.rpcCall<{ memory: Memory }>("memory.upsert", {
      memory: { ...fresh, enabled: false },
    });
    expect((await meta("read_repo_memory")).memories).toEqual([]);
    expect(await remove(disabled)).toEqual({ deleted: true });
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await list(host, a.repoId)).toEqual([]);
    expect(await list(host, b.repoId)).toEqual([second]);
    await expect(host.rpcCall("memory.list", {})).rejects.toThrow(/repoId/);
  } finally {
    await host.cleanup();
  }
});

test("automation rejects mismatched or missing targets, persists exact session and valid UTC cron", async () => {
  const host = await startIsolatedProverd();
  try {
    const a = await project(host, "auto-a");
    const b = await project(host, "auto-b");
    const bind = (extra: object) => host.rpcCall<{ trigger: { threadId: string; mode: string } }>("automation.upsertTrigger", {
      repoId: a.repoId, worktreeId: a.id, name: "QA", mode: "reuse", spec: "0 9 * * 1-5", prompt: "fixture", ...extra,
    });
    await expect(bind({})).rejects.toThrow(/select/);
    await expect(bind({ threadId: b.threadId })).rejects.toThrow(/match/);
    await expect(bind({ worktreeId: b.id, mode: "session" })).rejects.toThrow(/match/);
    await expect(bind({ spec: "*/0 * * * *" })).rejects.toThrow(/cron/);
    await expect(bind({ mode: "mystery" })).rejects.toThrow(/mode/);
    const { trigger } = await bind({ threadId: a.threadId, enabled: false });
    expect(trigger.threadId).toBe(a.threadId);
    const { triggers } = await host.rpcCall<{ triggers: unknown[] }>("automation.listTriggers", { repoId: a.repoId });
    expect(triggers).toMatchObject([{ threadId: a.threadId, mode: "reuse", worktreeId: a.id, enabled: false }]);
  } finally {
    await host.cleanup();
  }
});

test("memory panel writes and removes the same file after reopening the workspace", async ({ page }) => {
  const host = await startIsolatedProverd();
  const web = await startWebPreview();
  const errors = attachBrowserErrorCollector(page);
  try {
    const a = await project(host, "ui-memory");
    await page.setViewportSize({ width: 1550, height: 940 });
    await seedLiveConnection(page, { localHttpUrl: host.runtime.localHttpUrl, authToken: host.token, locale: "en" });
    await page.goto(web.url);
    const open = async () => {
      await page.getByText("ui-memory session", { exact: true }).first().click();
      const tabs = page.getByRole("button", { name: "Open tab", exact: true });
      if (!(await tabs.isVisible())) {
        await page.locator(".tool-links button").filter({ hasText: /^Files$/ }).first().click();
      }
      await tabs.click();
      await page.getByRole("menuitem", { name: /Memory/ }).click();
    };
    await open();
    await page.getByText("New Memory", { exact: true }).click();
    await page.getByPlaceholder(/Memory title/).fill("Coding guide");
    await page.getByPlaceholder(/Write architecture/).fill("Run unit tests");
    await page.getByText("Save to Repo", { exact: true }).click();
    await expect(page.getByText("Coding guide", { exact: true })).toBeVisible();
    await expect.poll(() => list(host, a.repoId)).toHaveLength(1);
    await page.reload();
    await open();
    await expect(page.getByText("Run unit tests", { exact: true })).toBeVisible();
    await page.getByTitle("Delete memory", { exact: true }).click();
    await page.getByText("Confirm delete", { exact: true }).click();
    await expect.poll(() => list(host, a.repoId)).toEqual([]);
    await expect(readFile(join(a.path, ".prover/memory/conventions.md"))).rejects.toMatchObject({ code: "ENOENT" });
    errors.assertClean();
  } finally {
    await web.close();
    await host.cleanup();
  }
});
