// Validate the release files before install or build, without npm registry access.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
const dir = "vendor/prism-design-1.1.0";
const read = (name) => readFileSync(dir + "/" + name);
const lock = JSON.parse(readFileSync("package-lock.json")).packages;
const deps = JSON.parse(readFileSync("apps/web/package.json")).dependencies;
const pins = new Map();
for (const line of read("SHA256SUMS").toString().trim().split("\n")) {
  const [sum, file] = line.split("  ");
  const bytes = read(file);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), sum, file);
  if (!file.endsWith(".tgz")) continue;
  const name =
    "@" +
    file.replace("crackrammer-", "crackrammer/").replace(/-1\.1\.0\.tgz$/, "");
  assert.equal(deps[name], "file:../../" + dir + "/" + file, name);
  pins.set(
    name,
    "sha512-" + createHash("sha512").update(bytes).digest("base64"),
  );
}
const seen = new Set();
for (const [path, pkg] of Object.entries(lock)) {
  const name = path.split("node_modules/").pop();
  if (!name.startsWith("@crackrammer/prism-design-")) continue;
  assert.ok(pins.has(name), name);
  assert.equal(pkg.version, "1.1.0", name);
  assert.equal(pkg.resolved, deps[name].replace("../../", ""), name);
  assert.equal(pkg.integrity, pins.get(name), name);
  seen.add(name);
}
assert.ok(pins.size && seen.size === pins.size);
assert.deepEqual(
  read("LICENSE"),
  readFileSync("apps/web/public/PrismDesign-LICENSE.txt"),
);
console.log("PrismDesign 1.1.0 GitHub release verified", pins.size, "packages");
