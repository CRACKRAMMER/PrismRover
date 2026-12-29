import { test, expect } from "@playwright/test";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdtemp, readdir, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import {
  startIsolatedProverd,
  type IsolatedProverd,
} from "../fixtures/proverd";
import { sampleHost, summary } from "./resources";

test("host resources · idle and active with a real inhibitor fd on a private bus", async () => {
  test.skip(process.platform !== "linux", "uses procfs and a private D-Bus");
  const python = process.env.PRISM_TEST_PYTHON || "python3";
  const soak = process.env.PRISM_SOAK === "1";
  const duration = soak ? 1800_000 : 10_000;
  test.setTimeout(duration + 90_000);
  const dir = await mkdtemp(join(tmpdir(), "rover-power-"));
  const address = "unix:path=" + join(dir, "bus");
  const children: ChildProcess[] = [];
  const hosts: IsolatedProverd[] = [];
  async function until(file: string) {
    await expect
      .poll(async () => (await readdir(dir)).includes(file))
      .toBe(true);
  }
  function start(bin: string, args: string[]) {
    const child = spawn(bin, args, {
      cwd: dir,
      env: {
        HOME: dir,
        TMPDIR: dir,
        PATH: process.env.PATH,
        LANG: "C.UTF-8",
        LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    children.push(child);
    child.stderr?.on("data", (chunk) =>
      console.error(chunk.toString().slice(0, 512)),
    );
    child.once("error", (err) => console.error(err.message));
  }
  async function boot() {
    const host = await startIsolatedProverd({
      extraEnv: { DBUS_SYSTEM_BUS_ADDRESS: address },
    });
    hosts.push(host);
    return host;
  }
  const leases = async () =>
    (await readdir(dir)).filter((x) => x.startsWith(".inhibited-")).length;
  const power = (host: IsolatedProverd, text: string) =>
    host.rpcCall("desk.edit", { action: "power", text });
  const dbWritable = async (host: IsolatedProverd) => {
    const files = (await readdir(host.dataDir)).filter(
      (file) =>
        file.endsWith(".db") ||
        file.endsWith(".sqlite") ||
        file.endsWith(".sqlite3"),
    );
    expect(files.length).toBeGreaterThan(0);
    for (const file of files)
      execFileSync(
        python,
        [
          "-B",
          "-c",
          "import sqlite3,sys;db=sqlite3.connect(sys.argv[1],timeout=2);db.execute('BEGIN IMMEDIATE');db.rollback();db.close()",
          join(host.dataDir, file),
        ],
        {
          cwd: host.home,
          env: { PATH: process.env.PATH, HOME: host.home },
          timeout: 6000,
        },
      );
  };
  try {
    await writeFile(join(dir, ".test-scope"), "perf");
    start("dbus-daemon", ["--session", "--nofork", "--address=" + address]);
    await until("bus");
    start(python, ["-B", resolve("e2e/perf/power-bus.py")]);
    await until(".ready");
    const idle = await boot(),
      active = await boot();
    for (const host of hosts) {
      await power(host, "engine");
      await expect.poll(leases).toBe(1);
      await power(host, "system");
      await expect.poll(leases).toBe(0);
      await dbWritable(host);
    }
    const { session } = await active.rpcCall<{ session: { id: string } }>(
      "pty.create",
      { shell: "/bin/sh", cwd: active.home },
    );
    await power(active, "tasks");
    await expect.poll(leases).toBe(1);
    await delay(1200);
    const cold = [],
      work = [];
    const started = performance.now();
    for (;;) {
      expect(await leases()).toBe(1);
      const a = await sampleHost(idle),
        b = await sampleHost(active);
      cold.push(a);
      work.push(b);
      expect(a.rssKiB).toBeGreaterThan(0);
      expect(b.children).toBeGreaterThan(0);
      if (cold.length % 10 === 0)
        console.log(
          "sampling",
          cold.length,
          Math.floor((performance.now() - started) / 1000),
          a.fd,
          b.fd,
        );
      const remaining = duration - (performance.now() - started);
      if (remaining <= 0) break;
      await delay(Math.max(1, Math.min(soak ? 30000 : 1000, remaining)));
    }
    console.log(
      JSON.stringify({
        elapsedMs: Math.round(performance.now() - started),
        idle: summary(cold),
        active: summary(work),
      }),
    );
    for (const rows of [cold, work]) {
      const last = rows.at(-1)!;
      expect(last.children).toBe(rows[0].children);
      expect(last.fd).toBeLessThanOrEqual(rows[0].fd + 2);
      expect(last.rssKiB).toBeLessThan(rows[0].rssKiB + 8192);
    }
    await power(active, "system");
    await expect.poll(leases).toBe(0);
    expect(
      (
        await active.rpcCall<{ sessions: { id: string; status: string }[] }>(
          "pty.list",
        )
      ).sessions,
    ).toContainEqual(
      expect.objectContaining({ id: session.id, status: "running" }),
    );
    await Promise.all(hosts.map(dbWritable));
    await active.stop();
    expect(await leases()).toBe(0);
  } finally {
    await Promise.allSettled(hosts.map((h) => h.cleanup()));
    for (const child of children.reverse()) {
      if (child.exitCode !== null || child.signalCode !== null || !child.pid)
        continue;
      const ended = once(child, "exit");
      child.kill("SIGTERM");
      await ended;
    }
    await rm(dir, { recursive: true, force: true });
  }
});
