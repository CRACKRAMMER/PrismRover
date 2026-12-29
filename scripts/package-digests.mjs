import { createHash } from "node:crypto";
import {
  createReadStream,
  lstatSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";

const [dir, expected] = process.argv.slice(2);
const formats = {
  appimage: /^appimage\/[^/]+\.AppImage$/,
  deb: /^deb\/[^/]+\.deb$/,
  dmg: /^dmg\/[^/]+\.dmg$/,
  nsis: /^nsis\/[^/]+\.exe$/,
  apk: /^(?:[^/]+\/)*release\/[^/]+\.apk$/,
};
if (!lstatSync(dir).isDirectory())
  throw Error("Invalid native bundle directory");
const packages = new Map();
for (const entry of readdirSync(dir, {
  recursive: true,
  withFileTypes: true,
})) {
  const path = join(entry.parentPath, entry.name);
  const name = relative(dir, path).split(sep).join("/");
  if (name === "SHA256SUMS.txt" && !entry.isFile()) {
    throw Error("Invalid checksum output");
  }
  const format = Object.keys(formats).find((key) => formats[key].test(name));
  if (!format) continue;
  if (
    !entry.isFile() ||
    /[\\\x00-\x1f\x7f]/.test(name) ||
    !lstatSync(path).size
  )
    throw Error("Invalid native installer");
  if (packages.has(format)) throw new Error("Multiple packages for " + format);
  if (expected === "apk" && !name.endsWith("-unsigned.apk")) {
    throw new Error("Expected an unsigned CI APK");
  }
  packages.set(format, name);
}
if (!packages.size) throw new Error("No native packages in " + dir);
if (
  expected &&
  [...packages.keys()].sort().join() !== expected.split(",").sort().join()
) {
  throw new Error("Bundle does not match requested formats " + expected);
}
const lines = [];
for (const name of [...packages.values()].sort()) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(join(dir, name)))
    hash.update(chunk);
  lines.push(hash.digest("hex") + "  " + name);
}
const stage = mkdtempSync(join(dir, ".digests-"));
try {
  const temp = join(stage, "checksums");
  writeFileSync(temp, lines.join("\n") + "\n", { flag: "wx" });
  renameSync(temp, join(dir, "SHA256SUMS.txt"));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
