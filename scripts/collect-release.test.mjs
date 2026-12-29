import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./collect-release.mjs", import.meta.url));
const native = "apps/native/src-tauri";
const bundle = native + "/target/release/bundle";
const android = native + "/gen/android/app/build/outputs/apk/universal/release";
const image = bundle + "/appimage/PrismRover_1.0.2_amd64.AppImage";
const deb = bundle + "/deb/PrismRover_1.0.2_amd64.deb";
const dest = "PrismRover-1.0.2-linux-x86_64.AppImage";
const identifier = "com.crackrammer.prismrover";
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "prism-release-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const path = (file) => join(root, file);
  const write = (file, data) => {
    mkdirSync(dirname(path(file)), { recursive: true });
    writeFileSync(path(file), data);
  };
  const read = (file) => readFileSync(path(file), "utf8");
  const run = (...args) =>
    spawnSync(process.execPath, [script, ...args], {
      cwd: root,
      env: { HOME: root, TMPDIR: root },
      encoding: "utf8",
      timeout: 4000,
    });
  write("package.json", JSON.stringify({ version: "1.0.2" }));
  write(
    native + "/tauri.conf.json",
    JSON.stringify({ version: "1.0.2", identifier }),
  );
  write(image, "image");
  write(deb, "deb");
  return { path, write, read, run };
}

test("collect verified names flat, hashing retained packages without deleting other files", (t) => {
  const f = setup(t);
  f.write("releases/history/retained.apk", "history");
  f.write("releases/PrismRover-0.8.0-test.dmg", "prior");
  f.write("releases/" + dest, "obsolete");
  const result = f.run("linux", "linux", "appimage");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.read("releases/" + dest), "image");
  assert.equal(f.read("releases/history/retained.apk"), "history");
  const entries = f.read("releases/SHA256SUMS.txt").trim().split("\n");
  assert.equal(entries.length, 3);
  for (const line of entries) {
    const [digest, name] = line.split("  ");
    assert.equal(
      digest,
      createHash("sha256")
        .update(f.read("releases/" + name))
        .digest("hex"),
    );
  }
  assert.equal(readdirSync(f.path("releases")).length, 5);
});
test("an AppImage-only build does not require or replace an older deb", (t) => {
  const f = setup(t);
  const retained = "PrismRover-1.0.2-linux-amd64.deb";
  f.write("releases/" + retained, "prior-deb");
  rmSync(f.path(deb));
  const result = f.run("appimage");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.read("releases/" + dest), "image");
  assert.equal(f.read("releases/" + retained), "prior-deb");
  const entries = f.read("releases/SHA256SUMS.txt");
  for (const name of [dest, retained]) {
    const digest = createHash("sha256").update(f.read("releases/" + name)).digest("hex");
    assert.ok(entries.includes(`${digest}  ${name}\n`));
  }
});
test("a failed second destination cannot replace a known good image or checksum list", (t) => {
  const f = setup(t);
  f.write("releases/" + dest, "previous");
  f.write("releases/SHA256SUMS.txt", "previous-list");
  mkdirSync(f.path("releases/PrismRover-1.0.2-linux-amd64.deb"));
  assert.notEqual(f.run("linux").status, 0);
  assert.equal(f.read("releases/" + dest), "previous");
  assert.equal(f.read("releases/SHA256SUMS.txt"), "previous-list");
});
test(
  "input, release root, and retained installer links are refused",
  { skip: process.platform === "win32" },
  (t) => {
    const f = setup(t);
    f.write("outside/a", "reserved");
    symlinkSync(f.path("outside"), f.path("releases"));
    assert.notEqual(f.run("linux").status, 0);
    assert.deepEqual(readdirSync(f.path("outside")), ["a"]);
    rmSync(f.path("releases"));
    rmSync(f.path(deb));
    symlinkSync(f.path("outside/a"), f.path(deb));
    assert.notEqual(f.run("linux").status, 0);
    assert.equal(existsSync(f.path("releases/" + dest)), false);
    rmSync(f.path(deb));
    f.write(deb, "deb");
    mkdirSync(f.path("releases"), { recursive: true });
    symlinkSync(f.path("outside/a"), f.path("releases/PrismRover-other.apk"));
    assert.notEqual(f.run("linux").status, 0);
    assert.equal(existsSync(f.path("releases/" + dest)), false);
  },
);
test("a different Android product or ambiguous universal output must not be collected", (t) => {
  const f = setup(t);
  const element = {
    versionName: "1.0.2",
    outputFile: "app-universal-release.apk",
    filters: [],
  };
  f.write(android + "/" + element.outputFile, "apk");
  const apk = (applicationId, elements) =>
    f.write(
      android + "/output-metadata.json",
      JSON.stringify({
        applicationId,
        elements,
        variantName: "universalRelease",
        artifactType: { type: "APK" },
      }),
    );
  apk("other", [element]);
  assert.notEqual(f.run("android").status, 0);
  apk(identifier, [element, element]);
  assert.notEqual(f.run("android").status, 0);
  apk(identifier, [
    { ...element, filters: [{ type: "ABI", value: "arm64-v8a" }] },
  ]);
  assert.notEqual(f.run("android").status, 0);
  apk(identifier, [element]);
  const result = f.run("android");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    f.read("releases/PrismRover-1.0.2-android-universal.apk"),
    "apk",
  );
});

test("the old batch is restored on final checksum commit failure", (t) => {
  const f = setup(t);
  const checksum = "releases/SHA256SUMS.txt";
  f.write(checksum, "old");
  f.write("releases/" + dest, "previous");
  f.write(
    "fail-checksum.mjs",
    [
      'import fs from "node:fs/promises";',
      'import {syncBuiltinESMExports} from "node:module";',
      'import {basename} from "node:path";',
      "const original=fs.rename;",
      'fs.rename=(src,dest)=>{ if (basename(src)==="SHA256SUMS.txt") throw new Error("simulated checksum failure"); return original(src,dest);};',
      "syncBuiltinESMExports();",
    ].join("\n"),
  );
  const result = spawnSync(
    process.execPath,
    ["--import", "./fail-checksum.mjs", script, "linux"],
    {
      cwd: f.path(""),
      env: { HOME: f.path(""), TMPDIR: f.path("") },
      encoding: "utf8",
      timeout: 4000,
    },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /simulated checksum failure/);
  assert.equal(f.read("releases/" + dest), "previous");
  assert.equal(f.read(checksum), "old");
  assert.equal(readdirSync(f.path("releases")).length, 2);
});
