// Run against the built UI. Simulate the desktop bridge without accessing the user's engine.
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { preview } from "vite";
const { chromium } = createRequire(import.meta.url)(
  process.env.PLAYWRIGHT_PATH || "playwright",
);
const server = await preview({
  root: "apps/web",
  preview: { host: "127.0.0.1", port: 0 },
  logLevel: "error",
});
const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    viewport: { width: 1366, height: 800 },
  });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.stack || err.message));
  await page.addInitScript(() => {
    localStorage.setItem("prismrover.locale", "en");
    const mode = location.search.slice(1);
    const repos = ["Alpha", "Beta"].map((id) => ({
      id,
      name: id,
      path: "/example/" + id,
      defaultBranch: "main",
    }));
    const worktrees = repos.map((r) => ({
      id: "tree-" + r.id,
      repoId: r.id,
      isMain: true,
      path: r.path,
      branch: "main",
      status: "ready",
    }));
    const threads = repos.map((r) => ({
      id: "thread-" + r.id,
      title: r.id + " chat",
      repoId: r.id,
      worktreeId: "tree-" + r.id,
      provider: "api",
      status: "idle",
      viewMode: "chat",
      model: "test",
      policy: "auto",
    }));
    const running = {
      binaryFound: true,
      running: true,
      localUrl: "http://127.0.0.1:12345",
      remoteEnabled: false,
    };
    window.calls = [];
    window.__TAURI_INTERNALS__ = {
      invoke: async (name, args = {}) => {
        window.calls.push(args.method || name);
        switch (name) {
          case "prover_probe_local_env":
            return {
              supportsLocal: true,
              hasLocalState: mode !== "fresh",
              platform: "linux",
              daemon:
                mode === "warm"
                  ? running
                  : { binaryFound: true, running: false, remoteEnabled: false },
              detectedRepos: [
                ...repos,
                { name: "Not registered", path: "/example/other" },
              ],
              recommendationCodes: [],
            };
          case "prover_local_engine_start":
            if (args.remoteEnabled !== false || args.coordUrl !== null)
              throw Error("unexpected remote startup");
            return running;
          case "prover_list_pinned_hosts":
            return {};
          case "prover_rpc_call": {
            const node = { id: "mock", name: "Local", hostname: "computer", protocolVersion: "1.0.0" };
            const data = {
              "node.info": node,
              "sync.hello": { node, latestEventId: 0, missedEvents: [], truncated: false },
              "engine.status": { remote: false },
              "device.access": { access: "control" },
              "repo.list": { repositories: repos },
              "worktree.list": { worktrees },
              "thread.list": { threads },
              "thread.get": {
                thread: threads.find((t) => t.id === args.params.threadId),
                // Older shells omitted checkpoint and decision projections.
                events: [],
              },
              "permission.list": { permissions: [] },
              "question.list": { questions: [] },
              "port.list": { forwards: [] },
              "pty.list": { sessions: [] },
              "agent.listProviders": {
                providers: [
                  {
                    id: "api",
                    label: "Demo",
                    available: true,
                    supportsModel: true,
                    supportsPolicy: true,
                  },
                ],
              },
              "agent.listCommands": { commands: [] },
              "provider.listProfiles": { profiles: [] },
              "git.diff": { files: [] },
              "git.status": {},
              "ssh.listTargets": { targets: [] },
            };
            return data[args.method] ?? {};
          }
          default:
            return null;
        }
      },
    };
  });
  const url = server.resolvedUrls.local[0];
  const calls = (key) =>
    page.evaluate((k) => window.calls.filter((x) => x === k).length, key);
  const title = page.locator(".thread-head h2");
  await page.goto(url + "?fresh");
  await page.getByText("Discovered Git repositories").waitFor();
  assert.equal(await calls("prover_local_engine_start"), 0);
  assert.equal(await calls("repo.add"), 0);
  await page.goto(url + "?cold");
  await title.getByText("Alpha chat").waitFor();
  assert.equal(await page.locator(".side-tree").count(), 2);
  assert.equal(await calls("prover_local_engine_start"), 1);
  assert.equal(await calls("repo.list"), 1);
  assert.equal(await calls("repo.add"), 0);
  await page.locator(".side-thread").filter({ hasText: "Beta chat" }).click();
  await title.getByText("Beta chat").waitFor();
  await page.reload();
  await title.getByText("Beta chat").waitFor();
  await page.locator(".side-tree").filter({hasText:"Alpha"}).first().locator(".side-new").click();
  await page.locator(".workspace-heading").getByText("Alpha").waitFor();
  await page.goto(url + "?warm");
  await page.locator(".workspace-heading").getByText("Alpha").waitFor();
  assert.equal(await calls("prover_local_engine_start"), 0);
  assert.equal(await calls("repo.list"), 1);
  await page.locator(".side-projects button").last().click();
  await page.getByText("Open projects", { exact: true }).waitFor();
  assert.equal(
    await page
      .locator(".welcome-repos")
      .getByText("Alpha", { exact: true })
      .count(),
    1,
  );
  await page.locator(".welcome-repos").getByText("Not registered").waitFor();
  assert.equal(await calls("repo.add"), 0);
  assert.deepEqual(errors, []);
  console.log(
    "PASS fresh install, cold start, session and overview restore, warm reconnect, discovered repositories stay private",
  );
} finally {
  await browser.close();
  await server.close();
}
