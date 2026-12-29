import { readdir, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import type { IsolatedProverd } from "../fixtures/proverd";

export async function sampleHost(host: IsolatedProverd) {
  const proc = "/proc/" + host.pid;
  const status = await readFile(join(proc, "status"), "utf8");
  const descriptors = await readdir(join(proc, "fd"));
  const objects = await Promise.all(
    descriptors.map((id) => readlink(join(proc, "fd", id)).catch(() => "")),
  );
  const tasks = await readdir(join(proc, "task"));
  const children = new Set(
    (
      await Promise.all(
        tasks.map((id) =>
          readFile(join(proc, "task", id, "children"), "utf8").catch(() => ""),
        ),
      )
    )
      .join(" ")
      .split(/\s+/)
      .filter(Boolean),
  );
  return {
    rssKiB: Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1]),
    threads: tasks.length,
    children: children.size,
    fd: objects.filter(Boolean).length,
    sockets: objects.filter((x) => x.startsWith("socket:")).length,
    timers: objects.filter((x) => x.includes("timerfd")).length,
    watchers: objects.filter((x) => x.includes("inotify")).length,
  };
}

export function summary<T extends Record<string, number>>(samples: T[]) {
  return Object.fromEntries(
    Object.keys(samples[0]).map((key) => {
      const rows = samples.map((s) => s[key]);
      const sorted = rows.slice().sort((a, b) => a - b);
      return [
        key,
        {
          n: rows.length,
          p50: sorted[Math.ceil(0.5 * rows.length) - 1],
          p95: sorted[Math.ceil(0.95 * rows.length) - 1],
          peak: sorted[rows.length - 1],
          first: rows[0],
          last: rows.at(-1),
        },
      ];
    }),
  );
}
