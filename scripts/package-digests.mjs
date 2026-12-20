import { createHash } from "node:crypto";
import { createReadStream, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const [dir, expected] = process.argv.slice(2);
const formats = {
  appimage: /^appimage\/[^/]+\.AppImage$/,
  deb: /^deb\/[^/]+\.deb$/,
  dmg: /^dmg\/[^/]+\.dmg$/,
  nsis: /^nsis\/[^/]+\.exe$/,
  apk: /^(?:[^/]+\/)*release\/[^/]+\.apk$/,
};
const packages = new Map();
for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue;
  const name = relative(dir, join(entry.parentPath, entry.name)).replaceAll("\\", "/").replace(/^\//, "");
  const format = Object.keys(formats).find(key => formats[key].test(name));
  if (!format) continue;
  if (packages.has(format)) throw new Error("Multiple packages for " + format);
  if (expected === "apk" && !name.endsWith("-unsigned.apk")) {
    throw new Error("Expected an unsigned CI APK");
  }
  packages.set(format, name);
}
if (!packages.size) throw new Error("No native packages in " + dir);
if (expected && [...packages.keys()].sort().join() !== expected.split(",").sort().join()) {
  throw new Error("Bundle does not match requested formats " + expected);
}
const lines = [];
for (const name of [...packages.values()].sort()) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(join(dir, name))) hash.update(chunk);
  lines.push(hash.digest("hex") + "  " + name);
}
writeFileSync(join(dir, "SHA256SUMS.txt"), lines.join("\n") + "\n");
