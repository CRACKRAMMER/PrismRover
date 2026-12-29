import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import type { IsolatedProverd } from "./proverd";

type Reply = { isError: boolean; content: { type: string; text: string }[] };

// Use the product's stdio bridge. Source only the disposable daemon's
// metadata, never the caller's default HOME or shell config.
export function mcpCli(
  host: IsolatedProverd,
  threadId: string,
  worktreeId: string,
  name: string,
  args: object,
  readOnly = false,
): Promise<Reply> {
  return stdio(
    host,
    threadId,
    worktreeId,
    "tools/call",
    { name, arguments: args },
    readOnly,
  );
}

export function mcpList(
  host: IsolatedProverd,
  threadId: string,
  worktreeId: string,
  readOnly = false,
): Promise<{ tools: { name: string }[] }> {
  return stdio(host, threadId, worktreeId, "tools/list", {}, readOnly);
}

async function stdio<T>(
  host: IsolatedProverd,
  threadId: string,
  worktreeId: string,
  method: "tools/list" | "tools/call",
  params: object,
  readOnly: boolean,
): Promise<T> {
  const rows = await mcpExchange(
    host,
    threadId,
    worktreeId,
    [JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })],
    readOnly,
  );
  const [reply] = rows;
  if (
    rows.length !== 1 ||
    reply.jsonrpc !== "2.0" ||
    reply.id !== 1 ||
    !reply.result
  )
    throw Error("Missing MCP response");
  return reply.result as T;
}

export function mcpExchange(
  host: IsolatedProverd,
  threadId: string,
  worktreeId: string,
  lines: string[],
  readOnly = false,
): Promise<
  {
    jsonrpc: string;
    id: number | string | null;
    result?: unknown;
    error?: { code: number };
  }[]
> {
  const bin = join(
    dirname(host.binPath),
    process.platform === "win32" ? "prover.exe" : "prover",
  );
  return new Promise((resolve, reject) => {
    const child = execFile(
      bin,
      ["--data-dir", host.dataDir, "mcp"],
      {
        env: {
          HOME: host.home,
          USERPROFILE: host.home,
          PATH: "",
          PRISM_ROVER_THREAD_ID: threadId,
          PRISM_ROVER_WORKTREE_ID: worktreeId,
          ...(readOnly ? { PRISM_ROVER_READ_ONLY: "1" } : {}),
        },
        cwd: host.home,
        timeout: 10_000,
      },
      (err, output) => {
        if (err) {
          reject(err);
          return;
        }
        try {
          resolve(
            output
              .trim()
              .split(/\r?\n/)
              .map((row) => JSON.parse(row)),
          );
        } catch (error) {
          reject(error);
        }
      },
    );
    child.stdin?.end(lines.join("\n") + "\n");
  });
}
