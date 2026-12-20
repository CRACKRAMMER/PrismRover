import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./package-digests.mjs", import.meta.url));
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "prism-digests-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return {
    add(name) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), "abc");
    },
    run: (...args) => spawnSync(process.execPath, [script, dir, ...args]).status,
    sums: () => readFileSync(join(dir, "SHA256SUMS.txt"), "utf8"),
  };
}

test("CI distinguishes unsigned Android output from debug and signed local builds", t => {
  const f = fixture(t);
  f.add("universal/debug/app-debug.apk");
  assert.notEqual(f.run("apk"), 0);
  f.add("universal/release/app-release-unsigned.apk");
  assert.equal(f.run("apk"), 0);
  assert.equal(f.sums(), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  universal/release/app-release-unsigned.apk\n");
  const signed = fixture(t);
  signed.add("universal/release/app-release.apk");
  assert.notEqual(signed.run("apk"), 0);
  assert.equal(signed.run(), 0);
});

test("CI requires one package of each requested desktop format", t => {
  const f = fixture(t);
  f.add("deb/PrismRover.deb");
  assert.notEqual(f.run("deb,appimage"), 0);
  f.add("appimage/PrismRover.AppImage");
  assert.equal(f.run("deb,appimage"), 0);
  assert.equal(f.sums().trim().split("\n").length, 2);
  f.add("deb/old.deb");
  assert.notEqual(f.run("deb,appimage"), 0);
});
