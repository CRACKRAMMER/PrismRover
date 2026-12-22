import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, constants, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestInfo } from "@playwright/test";

export const REPO_ROOT = resolve(__dirname, "../..");

export interface DaemonRuntimeInfo {
  pid: number;
  listenAddr: string;
  localHttpUrl: string;
  localWsUrl: string;
  authToken: string;
  authDisabled: boolean;
  nodeId: string;
  nodeName: string;
}

export interface IsolatedProverd {
  readonly binPath: string;
  readonly home: string;
  readonly configDir: string;
  readonly dataDir: string;
  readonly port: number;
  readonly token: string;
  readonly logs: string[];
  runtime: DaemonRuntimeInfo;
  rpcCall<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
  stop(): Promise<void>;
  restart(): Promise<DaemonRuntimeInfo>;
  cleanup(testInfo?: TestInfo): Promise<void>;
}

async function isExecutable(p: string): Promise<boolean> {
  try {
    await access(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveProverdBinary(): Promise<string> {
  const exe = process.platform === "win32" ? ".exe" : "";
  const candidates = [
    process.env.PROVERD ? resolve(process.env.PROVERD) : "",
    join(REPO_ROOT, "target", "release", `proverd${exe}`),
    join(REPO_ROOT, "target", "debug", `proverd${exe}`),
    join(REPO_ROOT, "bin", `proverd${exe}`),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (await isExecutable(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `proverd binary not found. Checked: ${candidates.join(", ")}. Run "cargo build --release --locked --bin proverd" or set PROVERD.`,
  );
}

export function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("failed to allocate free TCP port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

async function waitForDaemonReady(
  child: ChildProcess,
  daemonJsonPath: string,
  port: number,
  logs: string[],
  token: string,
  timeoutMs = 20_000,
): Promise<DaemonRuntimeInfo> {
  const deadline = Date.now() + timeoutMs;
  let exitInfo: string | null = null;
  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    exitInfo = `code=${code} signal=${signal}`;
  };
  child.once("exit", onExit);

  try {
    while (Date.now() < deadline) {
      if (exitInfo) {
        throw new Error(
          `proverd exited before becoming ready (${exitInfo}). Logs:\n${logs.join("").replaceAll(token, "[redacted]").slice(-2048)}`,
        );
      }
      try {
        const raw = await readFile(daemonJsonPath, "utf8");
        const parsed = JSON.parse(raw) as DaemonRuntimeInfo;
        if (parsed.localHttpUrl && parsed.localWsUrl) {
          const res = await fetch(`http://127.0.0.1:${port}/healthz`, {signal:AbortSignal.timeout(900)});
          if (res.ok) {
            return parsed;
          }
        }
      } catch {
        // Not ready yet; poll until ready or deadline.
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(
      `Timed out waiting ${timeoutMs}ms for proverd on 127.0.0.1:${port}. Logs:\n${logs.join("").replaceAll(token, "[redacted]").slice(-2048)}`,
    );
  } finally {
    child.off("exit", onExit);
  }
}

async function terminateChild(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (!child.pid) return;
  await new Promise<void>((resolveExit, reject) => {
    const deadline = setTimeout(() => reject(new Error("proverd did not exit after kill")), 8500);
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      clearTimeout(deadline);
      resolveExit();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      clearTimeout(deadline);
      resolveExit();
    }
  });
}

export async function startIsolatedProverd(opts?: {
  port?: number;
  token?: string;
  extraArgs?: string[];
  extraEnv?: Record<string, string>;
}): Promise<IsolatedProverd> {
  const binPath = await resolveProverdBinary();
  const home = await mkdtemp(join(tmpdir(), "prism-e2e-daemon-"));
  const configDir = join(home, "config");
  const dataDir = join(home, "data");
  const port = opts?.port ?? (await getFreePort());
  const token = opts?.token ?? `e2e-tok-${randomBytes(12).toString("hex")}`;
  const logs: string[] = [];
  const daemonJsonPath = join(dataDir, "daemon.json");

  let child: ChildProcess | null = null;

  const spawnOnce = async (): Promise<DaemonRuntimeInfo> => {
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      USERPROFILE: home,
      TMPDIR: tmpdir(),
      PATH: process.env.PATH ?? "",
      PRISM_ROVER_CONFIG_DIR: configDir,
      PRISM_ROVER_DATA_DIR: dataDir,
      ...(opts?.extraEnv ?? {}),
    };
    const args = [
      "--direct-only",
      "--listen",
      `127.0.0.1:${port}`,
      "--config-dir",
      configDir,
      "--data-dir",
      dataDir,
      "--token",
      token,
      ...(opts?.extraArgs ?? []),
    ];
    logs.push(`\n--- [e2e] spawning ${binPath} [arguments redacted] ---\n`);
    child = spawn(binPath, args, {
      cwd: home,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const record = (chunk: Buffer) => {
      logs.push(chunk.toString("utf8").replaceAll(token,"[redacted]"));
      if (logs.length > 500) logs.shift();
    };
    child.stdout?.on("data", record);
    child.stderr?.on("data", record);
    child.once("error", err => logs.push(err.message));
    return waitForDaemonReady(child, daemonJsonPath, port, logs, token);
  };

  let runtime: DaemonRuntimeInfo;
  try {
    runtime = await spawnOnce();
  } catch (err) {
    await terminateChild(child);
    await rm(home, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  let rpcSeq = 0;

  const instance: IsolatedProverd = {
    binPath,
    home,
    configDir,
    dataDir,
    port,
    token,
    logs,
    runtime,
    async rpcCall<T = unknown>(method: string, params?: unknown, timeoutMs = 20_000): Promise<T> {
      const wsUrl = new URL(instance.runtime.localWsUrl);
      wsUrl.searchParams.set("token", instance.token);
      return new Promise<T>((resolveCall, rejectCall) => {
        const ws = new WebSocket(wsUrl);
        const id = `e2e-${++rpcSeq}`;
        const timer = setTimeout(() => {
          try {
            ws.close();
          } catch {
            // ignore
          }
          rejectCall(new Error(`RPC ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);

        ws.addEventListener("open", () => {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              method,
              ...(params === undefined ? {} : { params }),
            }),
          );
        });
        ws.addEventListener("message", (ev) => {
          const msg = JSON.parse(String(ev.data)) as {
            id?: string;
            result?: T;
            error?: { code: number; message: string };
          };
          if (msg.id !== id) return;
          clearTimeout(timer);
          ws.close();
          if (msg.error) {
            rejectCall(new Error(`RPC ${method} failed (${msg.error.code}): ${msg.error.message}`));
          } else {
            resolveCall(msg.result as T);
          }
        });
        ws.addEventListener("error", () => {
          clearTimeout(timer);
          rejectCall(new Error(`WebSocket error calling ${method} on ${wsUrl.origin}`));
        });
      });
    },
    async stop(): Promise<void> {
      await terminateChild(child);
      child = null;
    },
    async restart(): Promise<DaemonRuntimeInfo> {
      await terminateChild(child);
      child = null;
      await rm(daemonJsonPath, { force: true }).catch(() => {});
      instance.runtime = await spawnOnce();
      return instance.runtime;
    },
    async cleanup(testInfo?: TestInfo): Promise<void> {
      await terminateChild(child);
      child = null;
      if (testInfo && testInfo.status !== testInfo.expectedStatus) {
        const logPath = testInfo.outputPath("proverd.log");
        await writeFile(logPath, logs.join("").replaceAll(token,"[redacted]"), "utf8").catch(() => {});
        await testInfo
          .attach("proverd.log", {
            path: logPath,
            contentType: "text/plain",
          })
          .catch(() => {});
      }
      await rm(home, { recursive: true, force: true }).catch(() => {});
    },
  };

  return instance;
}
