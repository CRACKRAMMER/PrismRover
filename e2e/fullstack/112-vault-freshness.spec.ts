import { readFile, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { createTempGitRepo } from "../fixtures/gitRepo";
import {
  startIsolatedProverd,
  type IsolatedProverd,
} from "../fixtures/proverd";
import type {
  GlobalMemoryEntry,
  RepoMemoryEntry,
  RpcResult,
  VaultSearchHit,
} from "../../packages/protocol/schema";

async function project(host: IsolatedProverd, name: string) {
  const repo = await createTempGitRepo(host.home, name);
  await host.rpcCall("repo.add", { path: repo.path });
  const { worktrees } =
    await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
  return worktrees.find((w) => w.path === repo.path)!;
}
function vault(host: IsolatedProverd) {
  return {
    reindex: () =>
      host.rpcCall<RpcResult<"vault.reindex">>("vault.reindex", {
        deadlineMs: 5000,
      }),
    search: async (query: string) =>
      (
        await host.rpcCall<{ hits: VaultSearchHit[] }>("vault.search", {
          query,
        })
      ).hits,
    save: async (memory: Partial<RepoMemoryEntry>) =>
      (
        await host.rpcCall<{ memory: RepoMemoryEntry }>("memory.upsert", {
          memory,
        })
      ).memory,
  };
}
test("112 · the same memory ID in two projects stays independent in Vault after external edits, disable and deletion", async () => {
  const host = await startIsolatedProverd();
  try {
    const a = await project(host, "scope-alpha");
    const b = await project(host, "scope-beta");
    const { save, search, reindex } = vault(host);
    const create = (repoId: string, content: string) =>
      save({
        repoId,
        id: "same",
        fileName: "hint.md",
        title: "SharedTitleCue",
        category: "pitfall",
        content,
        pathGlobs: [],
        pinned: false,
        enabled: true,
      });
    const first = await create(a.repoId, "SourceAlphaCue");
    const second = await create(b.repoId, "SourceBetaCue");
    expect((await reindex()).complete).toBe(true);
    const hits = await search("SharedTitleCue");
    expect(hits).toHaveLength(2);
    expect(new Set(hits.map((h) => h.docId)).size).toBe(2);
    expect((await search("SourceAlphaCue"))[0].title).toContain("scope-alpha");
    expect((await search("SourceBetaCue"))[0].title).toContain("scope-beta");
    const file = join(a.path, ".prover/memory", first.fileName);
    const source = await readFile(file, "utf8");
    await writeFile(file, source.replace("SourceAlphaCue", "SourceThetaCue"));
    expect(await search("SourceAlphaCue")).toEqual([]);
    expect((await reindex()).complete).toBe(true);
    expect(await search("SourceThetaCue")).toHaveLength(1);
    const disabled = await save({ ...second, enabled: false });
    expect(await search("SourceBetaCue")).toEqual([]);
    await reindex();
    expect(await search("SourceBetaCue")).toEqual([]);
    await writeFile(file, source.replace("enabled: true", "enabled: ["));
    expect(await search("SourceThetaCue")).toEqual([]);
    await writeFile(file, "PlainNoteOnlyCue");
    await reindex();
    expect(await search("PlainNoteOnlyCue")).toHaveLength(1);
    await unlink(file);
    expect(await search("PlainNoteOnlyCue")).toEqual([]);
    await host.rpcCall("memory.delete", {
      id: disabled.id,
      repoId: disabled.repoId,
      expectedRevision: disabled.revision,
    });
    expect((await reindex()).stats.memoryDocs).toBe(0);
    expect(await search("SharedTitleCue")).toEqual([]);
  } finally {
    await host.cleanup();
  }
});
test("112 · a deleted or replaced global note cannot be copied from a stale Vault result", async () => {
  const host = await startIsolatedProverd();
  try {
    const { search, reindex } = vault(host);
    const save = async (data: object) =>
      (
        await host.rpcCall<{ memory: GlobalMemoryEntry }>(
          "rover.memory.upsert",
          data,
        )
      ).memory;
    const first = await save({
      title: "Audit decision",
      category: "fact",
      content: "RevokedMemoryCue",
      pinned: false,
    });
    await reindex();
    expect(await search("RevokedMemoryCue")).toHaveLength(1);
    const changed = await save({
      ...first,
      content: "CurrentMemoryCue",
      expectedUpdatedAt: first.updatedAt,
    });
    expect(await search("RevokedMemoryCue")).toEqual([]);
    await reindex();
    expect(await search("CurrentMemoryCue")).toHaveLength(1);
    await host.rpcCall("rover.memory.delete", {
      id: changed.id,
      expectedUpdatedAt: changed.updatedAt,
    });
    expect(await search("CurrentMemoryCue")).toEqual([]);
    expect((await reindex()).stats.memoryDocs).toBe(0);
  } finally {
    await host.cleanup();
  }
});
test("112 · Vault cannot jump into a conversation in the trash even before reindexing", async () => {
  const host = await startIsolatedProverd();
  try {
    const wt = await project(host, "hidden-thread");
    const { thread } = await host.rpcCall<RpcResult<"thread.create">>(
      "thread.create",
      { worktreeId: wt.id, title: "TrashedSessionCue", provider: "codex" },
    );
    const { search, reindex } = vault(host);
    await reindex();
    expect(await search("TrashedSessionCue")).toHaveLength(1);
    await host.rpcCall("desk.edit", {
      action: "trash",
      threadId: thread.id,
      confirm: true,
      commandId: "vault-trash",
    });
    expect(await search("TrashedSessionCue")).toEqual([]);
    await reindex();
    expect(await search("TrashedSessionCue")).toEqual([]);
    await host.rpcCall("desk.edit", {
      action: "restore",
      threadId: thread.id,
      commandId: "vault-restore",
    });
    await reindex();
    expect(await search("TrashedSessionCue")).toHaveLength(1);
  } finally {
    await host.cleanup();
  }
});
