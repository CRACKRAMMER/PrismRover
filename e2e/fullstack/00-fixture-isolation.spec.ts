import { test, expect } from "@playwright/test";
import { privateDiagnostic } from "../fixtures/webServer";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveProverdBinary,
  startIsolatedProverd,
} from "../fixtures/proverd";

test("00 · connection errors preserve the reason without recording credentials", () => {
  const message = privateDiagnostic(
    "WebSocket to 'ws://127.0.0.1:1/ws?token=fixture-one&access_token=fixture-two' failed: net::ERR_CONNECTION_REFUSED\n" +
      'Authorization: Bearer fixture-three\n{"authToken":"fixture-four"}',
  );
  expect(message.includes("fixture-")).toBe(false);
  expect(message).toContain("net::ERR_CONNECTION_REFUSED");
  expect(message.match(/\[redacted\]/g)).toHaveLength(4);
  expect(privateDiagnostic("invalid protocol rover-auth.opaque-placeholder")).toEqual("invalid protocol [redacted]");
});

test("00 · missing explicit build or unusable test root aborts before starting any host", async () => {
  const dir = await mkdtemp(join(tmpdir(), "prism-preflight-"));
  const previous = { ...process.env };
  try {
    const file = join(dir, "ordinary-file");
    await writeFile(file, "unavailable");
    process.env.PROVERD = join(dir, "missing");
    await expect(resolveProverdBinary()).rejects.toThrow(/PROVERD/);
    // If startup accidentally proceeds, this stand-in leaves a marker.
    const standIn = join(
      dir,
      process.platform === "win32" ? "host.exe" : "host",
    );
    await writeFile(standIn, '#!/bin/sh\n: > "${0%/*}/unexpected"\nexit 1\n', {
      mode: 0o700,
    });
    Object.assign(process.env, {
      PROVERD: standIn,
      TMP: file,
      TEMP: file,
      TMPDIR: file,
    });
    await expect(startIsolatedProverd()).rejects.toThrow(
      /(?:ENOTDIR|ENOENT|mkdtemp)/,
    );
    expect(await readdir(dir)).not.toContain("unexpected");
  } finally {
    for (const name of ["PROVERD", "TMPDIR", "TMP", "TEMP"]) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test("00 · a private host is the process we started and its credentials stay out of argv", async () => {
  const host = await startIsolatedProverd();
  try {
    expect(host.runtime.pid).toBe(host.pid);
    expect(host.runtime.authDisabled).toBe(false);
    expect(host.runtime.localHttpUrl).toBe("http://127.0.0.1:" + host.port);
    expect(host.runtime.localWsUrl).toBe(
      host.runtime.localHttpUrl.replace("http:", "ws:") + "/ws",
    );
    expect(host.token.length).toBeGreaterThan(20);
    if (process.platform === "linux") {
      const args = await readFile("/proc/" + host.pid + "/cmdline");
      expect(args.includes(host.token)).toBe(false);
    }
    const previous = host.pid;
    await host.restart();
    expect(host.pid).not.toBe(previous);
    expect(host.runtime.pid).toBe(host.pid);
    expect(host.logs.join("").includes(host.token)).toBe(false);
  } finally {
    await host.cleanup();
  }
});

test("00 · a blocked runtime descriptor or linked engine lock refuses startup and preserves the host", async () => {
  const host = await startIsolatedProverd();
  try {
    const { nodeId } = host.runtime;
    const runtime = join(host.dataDir, "daemon.json");
    const lock = join(host.dataDir, "engine.lock");
    const saved = join(host.home, "original-lock");
    const outside = join(host.home, "other");
    await host.stop();
    await rm(runtime, { force: true });
    await mkdir(runtime);
    await expect(host.restart()).rejects.toThrow(
      /exited before becoming ready/,
    );
    expect((await stat(runtime)).isDirectory()).toBe(true);
    await rm(runtime, { recursive: true });
    await rename(lock, saved);
    await writeFile(outside, "leave this untouched");
    await link(outside, lock);
    await expect(host.restart()).rejects.toThrow(
      /exited before becoming ready/,
    );
    expect(await readFile(outside, "utf8")).toBe("leave this untouched");
    await rm(lock);
    await rename(saved, lock);
    expect((await host.restart()).nodeId).toBe(nodeId);
    expect(host.logs.join("").includes(host.token)).toBe(false);
  } finally {
    await host.cleanup();
  }
});
