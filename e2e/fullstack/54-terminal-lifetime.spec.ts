import { test, expect } from "@playwright/test";
import { join } from "node:path";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { withChat } from "../fixtures/chat";
import type { RpcResult } from "../../packages/protocol/schema";

test("54 · a terminal in a nested directory protects its checkout until the shell really exits", async ({
  page,
}) => {
  await withChat(page, async ({ host }) => {
    const {
      worktrees: [primary],
    } = await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
    const { worktree: wt } = await host.rpcCall<RpcResult<"worktree.create">>(
      "worktree.create",
      {
        repoId: primary.repoId,
        name: "Keep terminal",
        branch: "terminal-preserve",
        baseBranch: "main",
      },
    );
    const cwd = join(wt.path, "target");
    await mkdir(cwd);
    const shell = join(host.home, "wait-for-release");
    await writeFile(
      shell,
      "#!/bin/sh\nwhile test ! -f release; do sleep 0.1; done\n",
      { mode: 0o700 },
    );
    await writeFile(join(cwd, "cache"), "keep");
    // Deliberately omit worktreeId. The host has to protect the actual directory.
    const { session } = await host.rpcCall<RpcResult<"pty.create">>(
      "pty.create",
      { cwd, shell },
    );
    const remove = () =>
      host.rpcCall("worktree.remove", { worktreeId: wt.id, force: true });
    const clean = async () => {
      const { reports } = await host.rpcCall<
        RpcResult<"worktree.spaceAnalysis">
      >("worktree.spaceAnalysis", { repoId: wt.repoId });
      const entry = reports[0].entries.find((e) => e.worktreeId === wt.id)!;
      return host.rpcCall("worktree.cleanupExecute", {
        worktreeId: wt.id,
        mode: "prune_artifacts",
        expectedRevision: entry.revision,
      });
    };
    try {
      await expect(remove()).rejects.toThrow(/terminal/i);
      await expect(clean()).rejects.toThrow(/terminal/i);
      expect(await readFile(join(cwd, "cache"), "utf8")).toBe("keep");
    } finally {
      await writeFile(join(cwd, "release"), "exit");
    }
    await expect
      .poll(
        async () =>
          (await host.rpcCall<RpcResult<"pty.list">>("pty.list")).sessions.find(
            (s) => s.id === session.id,
          )?.status,
      )
      .toBe("exited");
    expect(await clean()).toMatchObject({ removedPaths: ["target"] });
    expect(await remove()).toMatchObject({ removed: true });
  });
});

test("54 · a clean terminal exit delivered before creation acknowledgement never reopens a stale tab", async ({
  page,
}) => {
  let pending: string | Buffer | undefined;
  let ended = false,
    ack = false;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const server = client.connectToServer();
    let request: unknown;
    const flush = () => {
      if (ended && pending !== undefined) {
        client.send(pending);
        pending = undefined;
        ack = true;
      }
    };
    client.onMessage((raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === "pty.create") {
        request = msg.id;
        msg.params = {
          ...msg.params,
          title: "Fast completion",
          shell: "/bin/true",
        };
        server.send(JSON.stringify(msg));
      } else server.send(raw);
    });
    server.onMessage((raw) => {
      const msg = JSON.parse(raw.toString());
      if (request !== undefined && msg.id === request) {
        pending = raw;
        flush();
        return;
      }
      client.send(raw);
      if (
        msg.method === "pty.changed" &&
        msg.params?.session?.title === "Fast completion" &&
        msg.params.session.status === "exited"
      ) {
        ended = true;
        flush();
      }
    });
  });
  await withChat(page, async ({ host }) => {
    await page.keyboard.press("Control+Backquote");
    await page.getByRole("button", { name: "New Shell", exact: true }).click();
    await expect.poll(() => ack).toBe(true);
    await expect
      .poll(
        async () =>
          (await host.rpcCall<RpcResult<"pty.list">>("pty.list")).sessions[0]
            ?.exitCode,
      )
      .toBe(0);
    await page.keyboard.press("Control+Backquote");
    await page.keyboard.press("Control+Backquote");
    await expect(
      page.getByRole("button", { name: "New Shell", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Fast completion", { exact: true }),
    ).toHaveCount(0);
  });
});
