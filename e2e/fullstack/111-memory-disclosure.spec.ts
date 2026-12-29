import { openExtra } from "../fixtures/navigation";
import { test, expect } from "@playwright/test";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  RepoMemoryEntry,
  RpcResult,
} from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";

test("111 · a malformed disabled note stays off, and Markdown scopes do not become project-wide instructions", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId, repoPath, api }) => {
    const dir = join(repoPath, ".prover/memory");
    await mkdir(dir, { recursive: true });
    const broken =
      "---\nenabled: false\npathGlobs: [\n---\nDO_NOT_INJECT_BROKEN";
    const write = (file: string, source: string) =>
      writeFile(join(dir, file), source);
    await write("broken.md", broken);
    await write(
      "unfinished.md",
      "---\nenabled: false\nconfidential: DO_NOT_INJECT_UNFINISHED",
    );
    await write(
      "off.md",
      "\ufeff---\r\nenabled: false\r\n---\r\nDO_NOT_INJECT_OFF",
    );
    await write(
      "nested.md",
      "---\npath_globs: ['src/**/*.ts']\n---\nDO_NOT_INJECT_BEFORE_MATCH",
    );
    await write(
      "public.md",
      "---\npathGlobs: ['**/public.md']\n---\nONLY_PUBLIC_PATH",
    );
    await write("general.md", "Ordinary prose");
    const { thread } = await host.rpcCall<RpcResult<"thread.get">>(
      "thread.get",
      { threadId },
    );
    const list = async () =>
      (
        await host.rpcCall<{ memories: RepoMemoryEntry[] }>("memory.list", {
          repoId: thread.repoId,
        })
      ).memories;
    const visible = async (paths: string[]) =>
      JSON.parse(
        (
          await host.rpcCall<{ output: string }>("rover.metaTool", {
            threadId,
            tool: "read_repo_memory",
            args: { paths },
          })
        ).output,
      ).memories as RepoMemoryEntry[];
    const editor = page.locator(".prompt-box [role=textbox]").first();
    await editor.fill("Summarize our general conventions");
    api.enqueue({ kind: "sse_text", chunks: ["Done reading conventions."] });
    await editor.press("Enter");
    await expect(page.locator(".thread-events")).toContainText(
      "Done reading conventions.",
    );
    const sent = JSON.stringify(api.requests[0].body);
    expect(sent).toContain("Ordinary prose");
    expect(sent).not.toContain("DO_NOT_INJECT");
    expect(sent).not.toContain("ONLY_PUBLIC_PATH");
    const match = async (paths: string[]) =>
      (await visible(paths)).map((x) => x.fileName).sort();
    expect(await match(["docs/notpublic.md"])).toEqual(["general.md"]);
    expect(await match(["public.md", "a/public.md"])).toEqual([
      "general.md",
      "public.md",
    ]);
    expect(await match(["src/lib/index.ts"])).toEqual([
      "general.md",
      "nested.md",
    ]);
    expect(await match(["src/index.ts"])).toEqual(["general.md", "nested.md"]);
    expect(await match(["src/../index.ts"])).toEqual(["general.md"]);
    const notes = await list();
    const invalid = notes.find((m) => m.fileName === "broken.md")!;
    expect(invalid).toMatchObject({
      enabled: false,
      pinned: false,
      content: "",
      metadataInvalid: true,
    });
    expect(notes.find((m) => m.fileName === "off.md")).toMatchObject({
      enabled: false,
      content: "DO_NOT_INJECT_OFF",
    });
    await expect(
      host.rpcCall("memory.upsert", {
        memory: {
          ...invalid,
          enabled: true,
          content: "new",
          metadataInvalid: false,
        },
      }),
    ).rejects.toThrow();
    await expect(
      host.rpcCall("memory.delete", {
        repoId: thread.repoId,
        id: invalid.id,
        expectedRevision: invalid.revision,
      }),
    ).rejects.toThrow();
    expect(await readFile(join(dir, "broken.md"), "utf8")).toBe(broken);
    await page
      .getByRole("button", { name: "Workspace overview", exact: true })
      .click();
    await page
      .getByRole("menu", { name: "Workspace overview" })
      .getByRole("menuitem", { name: "Memory", exact: true })
      .click();
    const warning = page
      .getByText(/Check the Markdown header/)
      .filter({ hasText: "broken.md" });
    await expect(warning).toBeVisible();
    await expect(page.locator("body")).not.toContainText(
      "DO_NOT_INJECT_BROKEN",
    );
  });
});

test("111 · the context tab counts real Markdown, distinguishes a failed source, and retries without reloading the chat", async ({
  page,
}) => {
  await withChat(page, async ({ host, repoPath }) => {
    const dir = join(repoPath, ".prover/memory");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "decisions.md");
    await writeFile(path, "Decision saved by the project team");
    await openExtra(page,"rover");
    await page.getByRole("tab", { name: /Context Hub/ }).click();
    const counts = page.locator(".hub-counts");
    await expect(counts).toContainText("1 memory");
    const { rename, rm } = await import("node:fs/promises");
    const old = join(repoPath, ".prover/preserved");
    await rename(dir, old);
    await writeFile(dir, "not a directory");
    const status = async () =>
      (
        await host.rpcCall<{ unavailableMemories?: string[] }>(
          "rover.contextHub",
        )
      ).unavailableMemories;
    expect(await status()).toEqual(["sessions-sandbox"]);
    await page
      .getByRole("button", { name: "Refresh overview & context" })
      .click();
    const warning = page
      .getByRole("alert")
      .filter({ hasText: "sessions-sandbox" });
    await expect(warning).toBeVisible();
    await expect(counts).not.toContainText("0 memories");
    await rm(dir);
    await rename(old, dir);
    await warning.getByRole("button", { name: "Retry" }).click();
    await expect(warning).toBeHidden();
    await expect(counts).toContainText("1 memory");
  });
});
