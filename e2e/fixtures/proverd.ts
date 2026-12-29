import { spawn, type ChildProcess } from "node:child_process";
import { access, constants, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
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
  instanceId: string;
  desktopManaged?: boolean;
  desktopBuild?: string;
}

export interface IsolatedProverd {
  readonly binPath: string;
  readonly pid: number;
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
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

export async function resolveProverdBinary(): Promise<string> {
  const exe = process.platform === "win32" ? ".exe" : "";
  if (process.env.PROVERD !== undefined) {
    const explicit = resolve(process.env.PROVERD);
    if (!(await isExecutable(explicit))) throw new Error("Invalid PROVERD build, refusing fallback");
    return explicit;
  }
  const candidates = [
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
          `proverd exited before becoming ready (${exitInfo}). No usable runtime descriptor.`,
        );
      }
      try {
        const raw = await readFile(daemonJsonPath, "utf8");
        const parsed = JSON.parse(raw) as DaemonRuntimeInfo;
        // Managed daemons choose their own ephemeral port. Never follow an
        // unchecked URL from a descriptor, even in a disposable directory.
        const authority = port ? "127.0.0.1:" + port : parsed.listenAddr;
        if (!/^127\.0\.0\.1:[1-9]\d{0,4}$/.test(authority)) throw Error("invalid local address");
        if (parsed.pid === child.pid && parsed.authDisabled === false && parsed.authToken &&
            parsed.localHttpUrl === "http://" + authority && parsed.localWsUrl === "ws://" + authority + "/ws") {
          const res = await fetch(parsed.localHttpUrl + "/healthz", {redirect:"error",signal:AbortSignal.timeout(900)});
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
      `Timed out waiting ${timeoutMs}ms for proverd on 127.0.0.1:${port}. No usable runtime descriptor.`,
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

// Keep OS utilities needed by the terminal, git and test doubles, never an
// ambient agent binary. Windows uses explicit-only discovery (below) too.
async function fixturePath(home: string) {
  if (process.platform === "win32") return process.env.PATH ?? "";
  const bin = join(home, "bin");
  await mkdir(bin);
  for (const name of ["sh","bash","git","env","node","python3","printf","sleep","cat","ls","stty","date","test","uname","which","true","false","pwd","head","tail","tr","mkdir","touch","wc","grep","id","chmod","sort","cut","sed"]) {
    for (const dir of (process.env.PATH ?? "").split(delimiter)) {
      if (!dir.startsWith("/")) continue;
      const path = join(dir,name);
      try { await access(path,constants.X_OK) } catch { continue }
      await symlink(path,join(bin,name));
      break;
    }
  }
  return bin;
}

function fixtureEnvironment(home:string, configDir:string, dataDir:string, path:string, dbusAddress?:string): NodeJS.ProcessEnv {
  return {
    HOME: home,
    USERPROFILE: home,
    TMPDIR: home,
    TEMP: home,
    TMP: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    XDG_CONFIG_HOME: join(home, "xdg-config"),
    XDG_DATA_HOME: join(home, "xdg-data"),
    XDG_CACHE_HOME: join(home, "xdg-cache"),
    PATH: path,
    PRISM_ROVER_CLI_DISCOVERY: "explicit",
    PRISM_ROVER_VAULT_BACKEND: "file-fallback",
    PRISM_ROVER_CONFIG_DIR: configDir,
    PRISM_ROVER_DATA_DIR: dataDir,
    DBUS_SYSTEM_BUS_ADDRESS: dbusAddress,
  };
}

export async function startIsolatedProverd(opts?: {
  extraEnv?: { DBUS_SYSTEM_BUS_ADDRESS: string };
}): Promise<IsolatedProverd> {
  const binPath = await resolveProverdBinary();
  const home = await mkdtemp(join(tmpdir(), "prism-e2e-daemon-"));
  let path: string;
  let port: number;
  try {
    path = await fixturePath(home);
    port = await getFreePort();
  } catch (error) {
    await rm(home, {recursive:true,force:true});
    throw error;
  }
  const configDir = join(home, "config");
  const dataDir = join(home, "data");
  let token = "";
  const logs: string[] = [];
  const daemonJsonPath = join(dataDir, "daemon.json");

  let child: ChildProcess | null = null;

  const spawnOnce = async (): Promise<DaemonRuntimeInfo> => {
    const env = fixtureEnvironment(home, configDir, dataDir, path, opts?.extraEnv?.DBUS_SYSTEM_BUS_ADDRESS);
    const args = [
      "--direct-only",
      "--listen",
      `127.0.0.1:${port}`,
      "--config-dir",
      configDir,
      "--data-dir",
      dataDir,
    ];
    logs.push("\n--- [e2e] starting private host ---\n");
    child = spawn(binPath, args, {
      cwd: home,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const record = (chunk: Buffer) => {
      if (!token) return;
      logs.push(chunk.toString("utf8").replaceAll(token, "[redacted]").replaceAll(home, "[test-home]"));
      if (logs.length > 500) logs.shift();
    };
    child.stdout?.on("data", record);
    child.stderr?.on("data", record);
    child.once("error", err => logs.push(err.message));
    const info = await waitForDaemonReady(child, daemonJsonPath, port);
    if (token && info.authToken !== token) throw new Error("Unexpected change of fixture identity");
    token = info.authToken;
    return info;
  };

  let runtime: DaemonRuntimeInfo;
  try {
    runtime = await spawnOnce();
  } catch (err) {
    await terminateChild(child);
    await rm(home, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    throw err;
  }


  const instance: IsolatedProverd = {
    get pid(){
      if(!child?.pid||child.exitCode!==null)throw Error("fixture host is not running");
      return child.pid;
    },
    binPath,
    home,
    configDir,
    dataDir,
    port,
    token,
    logs,
    runtime,
    async rpcCall<T = unknown>(method: string, params?: unknown, timeoutMs = 20_000): Promise<T> {
      return isolatedRpc(instance.runtime.localWsUrl, instance.token, method, params, timeoutMs);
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
      await rm(home, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    },
  };

  return instance;
}

let rpcSeq = 0;
async function isolatedRpc<T>(endpoint:string, token:string, method:string, params?:unknown,timeoutMs=20_000):Promise<T> {
  const wsUrl = new URL(endpoint);
  if (wsUrl.hostname!=="127.0.0.1" && wsUrl.hostname!=="localhost") throw Error("Expected isolated loopback host");
  wsUrl.searchParams.set("token", token);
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
    ws.addEventListener("close", () => {
      clearTimeout(timer);
      rejectCall(new Error("Connection closed while awaiting "+method));
    }, { once:true });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      rejectCall(new Error(`WebSocket error calling ${method} on ${wsUrl.origin}`));
    });
  });
}

// Continue a private test in desktop mode. The unmanaged connection stops
// here. Each managed process chooses its own loopback address and owner key.
export async function withDesktopUpgrade(
  host: IsolatedProverd,
  check: (host: Pick<IsolatedProverd, "runtime" | "rpcCall">, stage: "old" | "new") => Promise<void>,
) {
  const next = process.env.PRISM_TEST_UPGRADE_BIN;
  if (!next || !(await isExecutable(next))) throw Error("Use npm run test:bi to build both private engines");
  await host.stop();
  const children: ChildProcess[] = [];
  const env = fixtureEnvironment(host.home, host.configDir, host.dataDir, join(host.home, "bin"));
  env.PRISM_ROVER_DESKTOP_LAUNCH = "1";
  const launch = async (bin: string, from?: string) => {
    const args = ["--direct-only", "--listen", "127.0.0.1:0"];
    if (from) args.push("--desktop-upgrade-from", from);
    const child = spawn(bin, args, { cwd: host.home, env, stdio: "ignore" });
    children.push(child);
    child.once("error", () => { /* waitForDaemonReady fails closed */ });
    const runtime = await waitForDaemonReady(child, join(host.dataDir, "daemon.json"), 0);
    if (!runtime.desktopManaged || !runtime.instanceId || !runtime.desktopBuild ||
        !host.runtime.nodeId || runtime.nodeId !== host.runtime.nodeId) {
      throw Error("Unexpected desktop identity");
    }
    return {
      child, runtime,
      rpcCall<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
        return isolatedRpc<T>(runtime.localWsUrl, runtime.authToken, method, params, timeoutMs);
      },
    };
  };
  try {
    const old = await launch(host.binPath);
    await check(old, "old");
    const upgraded = await launch(next, old.runtime.instanceId);
    if (upgraded.runtime.instanceId === old.runtime.instanceId ||
        !(Number(upgraded.runtime.desktopBuild) > Number(old.runtime.desktopBuild)) ||
        upgraded.runtime.authToken === old.runtime.authToken) {
      throw Error("Engine upgrade did not rotate its instance and credentials");
    }
    await check(upgraded, "new");
    if (old.child.exitCode !== 0) throw Error("Previous desktop host did not exit cleanly");
  } finally {
    await Promise.all(children.map(terminateChild));
  }
}

// Exercise the real one-use invitation + pending + approval flow on a disposable host.
export async function pairDevice(host:IsolatedProverd, name:string, access:"control"|"view"="control") {
  const {code}=await host.rpcCall<{code:string}>("device.invite");
  const {invite}=JSON.parse(code);
  const endpoint=new URL("/pair", host.runtime.localWsUrl);
  const {id,token}=await isolatedRpc<{id:string;token:string}>(endpoint.href,invite,"device.pair",{name});
  await host.rpcCall("device.setAccess",{id,access});
  return {id,token,call:<T=unknown>(method:string,params?:unknown)=>isolatedRpc<T>(host.runtime.localWsUrl,token,method,params)};
}
