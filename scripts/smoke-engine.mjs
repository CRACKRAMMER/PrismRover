// Verify the CLI, session host, and matching automation engine in an unpacked desktop application.
import { strict as assert } from "node:assert";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const directory = resolve(process.argv[2]);
const binary = (name) => join(directory, name + (process.platform === "win32" ? ".exe" : ""));
const release = JSON.parse(readFileSync("apps/native/src-tauri/tauri.conf.json", "utf8")).version;
const protocol = readFileSync("packages/protocol/schema.ts", "utf8").match(/PROTOCOL_VERSION = "([^"]+)"/)[1];
const home = mkdtempSync(join(tmpdir(), "PrismRover 验收 "));
const env = {
  // Keep the importer, shell helpers, vault, user CLI and daemon discovery
  // away from the developer or CI account. Windows needs a working OS root.
  ...(process.platform === "win32" ? {
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    APPDATA: join(home,"roaming"),
    LOCALAPPDATA: join(home,"appdata"),
  } : {}),
  HOME: home,
  XDG_RUNTIME_DIR: home,
  XDG_CONFIG_HOME: join(home, "config"),
  XDG_DATA_HOME: join(home, "data"),
  XDG_CACHE_HOME: join(home,"cache"),
  GIT_CONFIG_NOSYSTEM: "1",
  LANG:"C.UTF-8",
  TMPDIR:home, TEMP:home, TMP:home,
  USERPROFILE: home,
  PRISM_ROVER_CONFIG_DIR: join(home, "config"),
  PRISM_ROVER_DATA_DIR: join(home, "data"),
  PRISM_ROVER_DESKTOP_LAUNCH: "1",
  TS_AUTHKEY: "",
  PATH: "",
  PRISM_ROVER_CLI_DISCOVERY: "explicit",
  // This probe has no credentials to test. Do not open the runner's
  // Keychain or DPAPI store. Native keyring tests have a separate fixture.
  PRISM_ROVER_VAULT_BACKEND: "file-fallback",
};
const run = (name, ...args) => execFileSync(binary(name), args, { env, cwd:home, encoding: "utf8", timeout: 10000 });
async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode) return;
  child.kill();
  for (let i = 0; i < 50 && child.exitCode === null && !child.signalCode; i++) await delay(100);
  if (child.exitCode === null && !child.signalCode) {
    child.kill("SIGKILL");
    for (let i = 0; i < 50 && child.exitCode === null && !child.signalCode; i++) await delay(100);
    assert.ok(child.exitCode !== null || child.signalCode, "smoke process did not exit");
  }
}
let child, worker, socket;
try {
  const cli = JSON.parse(run("prover", "version", "--json"));
  assert.equal(cli.version, release);
  assert.equal(cli.protocolVersion, protocol);
  const daemon = run("proverd", "--version");
  assert.ok(daemon.startsWith("proverd " + release + " (") && daemon.includes("protocol " + protocol + ","));
  child = spawn(binary("proverd"), ["--direct-only", "--listen", "127.0.0.1:0"], { env, cwd: home, stdio: "ignore" });
  let runtime;
  for (let i = 0; i < 90; i++) {
    assert.equal(child.exitCode, null, "engine exited before readiness");
    try {
      runtime = JSON.parse(readFileSync(join(env.PRISM_ROVER_DATA_DIR, "daemon.json"), "utf8"));
      break;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await delay(100);
    }
  }
  assert.equal(runtime?.pid, child.pid);
  assert.ok(runtime.desktopManaged && runtime.instanceId && runtime.authToken && !runtime.authDisabled);
  assert.equal(new URL(runtime.localHttpUrl).hostname, "127.0.0.1");
  const status = JSON.parse(run("prover", "status", "--json"));
  assert.equal(status.endpoint, runtime.localWsUrl);
  assert.match(runtime.desktopBuild, /^[1-9][0-9]*$/);
  const wsUrl = new URL(runtime.localWsUrl);
  assert.equal(wsUrl.hostname, "127.0.0.1");
  wsUrl.searchParams.set("token", runtime.authToken);
  socket = new WebSocket(wsUrl);
  await once(socket, "open", { signal: AbortSignal.timeout(5000) });
  worker = spawn(binary("rover-engine"), [runtime.instanceId, join(env.PRISM_ROVER_DATA_DIR, "daemon.json")], {
    env, cwd: home, stdio: "ignore",
  });
  await once(worker, "spawn");
  let registered;
  for (let id = 1; id <= 90 && !registered; id++) {
    assert.equal(worker.exitCode, null, "Rust engine exited before registration");
    const signal = AbortSignal.timeout(5000);
    socket.send(JSON.stringify({ jsonrpc: "2.0", method: "engine.status", params: {}, id }));
    for (;;) {
      const [event] = await once(socket, "message", { signal });
      const reply = JSON.parse(event.data);
      if (reply.id !== id) continue;
      assert.ifError(reply.error);
      registered = reply.result.core.build;
      break;
    }
    if (!registered) await delay(100);
  }
  assert.equal(String(registered), runtime.desktopBuild, "Rust engine and session service build numbers differ");
  console.log("Desktop engine verified with empty PATH", release, "RPC", protocol, "build", registered,
    "platform", process.platform, "arch", process.arch, "node", process.version);
} finally {
  socket?.close();
  const cleanup = await Promise.allSettled([stop(worker), stop(child)]);
  for (const result of cleanup) if (result.status === "rejected") throw result.reason;
  rmSync(home, { force: true, recursive: true, maxRetries: 3 });
}
