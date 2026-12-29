import { type Page } from "@playwright/test";
import { startFakeLlmServer } from "./fakeLlmServer";
import { createTempGitRepo } from "./gitRepo";
import { startIsolatedProverd } from "./proverd";
import { attachBrowserErrorCollector, seedLiveConnection, startWebPreview } from "./webServer";

export async function withChat(page: Page, run: (scope: {
  host: Awaited<ReturnType<typeof startIsolatedProverd>>;
  api: Awaited<ReturnType<typeof startFakeLlmServer>>;
  threadId: string;
  create: (title: string, overrides?: object) => Promise<string>;
  repoPath: string;
  profileId: string;
}) => Promise<void>, initial?: {roleId?: string; policy?: "request_review"|"auto"|"turbo"}, locale: "en" | "zh" = "en") {
  const host = await startIsolatedProverd();
  const api = await startFakeLlmServer();
  const web = await startWebPreview();
  const errors = attachBrowserErrorCollector(page);
  try {
    const repo = await createTempGitRepo(host.home, "sessions-sandbox");
    await host.rpcCall("repo.add", {path: repo.path});
    const {worktrees: [wt]} = await host.rpcCall<{worktrees:{id:string}[]}>("worktree.list");
    const {profile} = await host.rpcCall<{profile:{id:string}}>("provider.upsertProfile", {
      name: "Primary", protocol:"openai_compat", model:"fixture", apiKey:"dummy", baseUrl: api.baseUrl,
    });
    const create = async (title: string, overrides = {}) => {
      const {thread} = await host.rpcCall<{thread:{id:string}}>("thread.create", {
        title, provider: "api", policy:"turbo", worktreeId:wt.id, profileId:profile.id, ...overrides,
      });
      return thread.id;
    };
    const threadId = await create("Interaction tests", initial);
    await seedLiveConnection(page, {localHttpUrl:host.runtime.localHttpUrl, authToken:host.token, locale});
    await page.goto(web.url);
    if (await page.evaluate(() => window.matchMedia("(max-width: 767px)").matches)) {
      await page.getByRole("button", {name: locale === "zh" ? "打开节点与 Worktree 抽屉" : "Open nodes and worktrees drawer"}).click();
    }
    await page.locator(".session-row").getByText("Interaction tests", {exact:true}).click();
    await run({ host, api, threadId, create, repoPath: repo.path, profileId: profile.id });
    errors.assertClean();
  } finally {
    await Promise.all([api.close(), web.close(), host.cleanup()]);
  }
}
