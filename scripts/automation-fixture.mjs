import {once} from "node:events";
import {join} from "node:path";

// Both engine smoke suites must keep Chromium profiles, runtime descriptors,
// subprocesses and configuration in their own private directory.
export function fixtureEnv(home) {
  return {
    HOME:home,
    TMPDIR:home, TEMP:home, TMP:home,
    XDG_CONFIG_HOME:join(home,"config"),
    XDG_CACHE_HOME:join(home,"cache"),
    XDG_DATA_HOME:join(home,"data"),
    XDG_STATE_HOME:join(home,"state"),
    XDG_RUNTIME_DIR:home,
    GSETTINGS_BACKEND:"memory",
    PATH:process.env.PATH,
    ...(process.env.PRISM_ROVER_BROWSER?{PRISM_ROVER_BROWSER:process.env.PRISM_ROVER_BROWSER}:{}),
    PRISM_ROVER_CLI_DISCOVERY:"explicit",
    PRISM_ROVER_VAULT_BACKEND:"file-fallback",
    PRISM_ROVER_CONFIG_DIR:join(home,"cfg"),
    PRISM_ROVER_DATA_DIR:home,
    PRISM_ROVER_DESKTOP_LAUNCH:"1",
  };
}

async function stopChild(child) {
  for (const signal of ["SIGTERM","SIGKILL"]) {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    const deadline = AbortSignal.timeout(4500);
    const stopped = once(child,"exit",{signal:deadline});
    child.kill(signal);
    try {
      await stopped;
      return;
    } catch (e) {
      if (!deadline.aborted || signal === "SIGKILL") throw e;
    }
  }
}

export async function shutdownFixture([host,...workers],sockets,...servers) {
  for (const s of sockets) s.close();
  // Stop only the workers we spawned and let their destructors finish
  // before stopping the host or removing the private fixture.
  try {
    await Promise.all(workers.map(stopChild));
  } finally {
    for (const server of servers) {
      server.close();
      server.closeAllConnections();
    }
    await stopChild(host);
  }
}

