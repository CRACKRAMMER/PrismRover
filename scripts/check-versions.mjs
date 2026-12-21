import { existsSync, readFileSync } from "node:fs";
import { strict as assert } from "node:assert";

const read = (file) => readFileSync(file, "utf8");
const release = JSON.parse(read("apps/native/src-tauri/tauri.conf.json")).version;
for (const file of [
  "package.json",
  "apps/web/package.json",
  "packages/protocol/package.json",
  "apps/native/package.json",
]) {
  assert.equal(JSON.parse(read(file)).version, release, file);
}
for (const file of ["package-lock.json", "apps/native/package-lock.json"]) {
  const lock = JSON.parse(read(file));
  assert.equal(lock.version, release, file);
  for (const name of file === "package-lock.json" ? ["", "apps/web", "packages/protocol"] : [""]) {
    assert.equal(lock.packages[name]?.version, release, file + " " + name);
  }
}

// Standalone Tauri native manifest + lockfile
{
  const file = "apps/native/src-tauri/Cargo.toml";
  const name = read(file).match(/^name = "([^"]+)"/m)?.[1];
  assert.ok(name, file);
  const lock = "apps/native/src-tauri/Cargo.lock";
  const entry = read(lock).split("[[package]]").find((pkg) => pkg.includes('name = "' + name + '"'));
  assert.equal(entry?.match(/^version = "([^"]+)"/m)?.[1], release, lock);
  assert.equal(read(file).match(/^version = "([^"]+)"/m)?.[1], release, file);
}

// Root Rust workspace manifest + lockfile
{
  const rootToml = read("Cargo.toml");
  assert.equal(rootToml.match(/^version = "([^"]+)"/m)?.[1], release, "Cargo.toml");
  const rootLock = read("Cargo.lock");
  for (const pkgName of [
    "rover-protocol",
    "rover-crypto",
    "rover-store",
    "rover-platform",
    "rover-pty",
    "rover-git",
    "rover-ssh",
    "rover-net",
    "rover-agent",
    "rover-orchestrator",
    "rover-engine",
    "proverd",
    "prover",
  ]) {
    const entry = rootLock.split("[[package]]").find((pkg) => pkg.includes('name = "' + pkgName + '"'));
    assert.equal(entry?.match(/^version = "([^"]+)"/m)?.[1], release, `Cargo.lock (${pkgName})`);
  }
}

assert.equal(process.env.VERSION ?? release, release, "release input and desktop manifest must match");
const protocol = read("packages/protocol/schema.ts").match(/PROTOCOL_VERSION = "([^"]+)"/)?.[1];
assert.ok(protocol);
assert.equal(
  read("crates/rover-protocol/src/methods.rs").match(/PROTOCOL_VERSION:\s*&str\s*=\s*"([^"]+)"/)?.[1],
  protocol,
  "crates/rover-protocol/src/methods.rs",
);
if (existsSync("apps/daemon/internal/protocol/methods.go")) {
  assert.equal(
    read("apps/daemon/internal/protocol/methods.go").match(/ProtocolVersion\s+= "([^"]+)"/)?.[1],
    protocol,
    "apps/daemon/internal/protocol/methods.go",
  );
}
console.log("PrismRover", release, "RPC", protocol);
