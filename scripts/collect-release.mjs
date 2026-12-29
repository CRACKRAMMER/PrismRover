// Collect verified local packages without changing Tauri or CI output paths.
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  lstat,
  realpath,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";

const { version } = JSON.parse(await readFile("package.json", "utf8"));
const native = "apps/native/src-tauri";
const config = JSON.parse(
  await readFile(join(native, "tauri.conf.json"), "utf8"),
);
if (
  version !== config.version ||
  !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version)
)
  throw Error("Workspace and native release versions must match");

async function regular(path) {
  const info = await lstat(path);
  if (!info.isFile() || !info.size || (await realpath(path)) !== resolve(path))
    throw Error("Expected an unlinked, nonempty package file");
}

const bundle = `${native}/target/release/bundle`;
const apk = `${native}/gen/android/app/build/outputs/apk/universal/release`;
const appImage = [
  `${bundle}/appimage/PrismRover_${version}_amd64.AppImage`,
  "linux-x86_64.AppImage",
];
const targets = {
  appimage: [appImage],
  linux: [
    appImage,
    [`${bundle}/deb/PrismRover_${version}_amd64.deb`, "linux-amd64.deb"],
  ],
  android: [[`${apk}/app-universal-release.apk`, "android-universal.apk"]],
};
const inputs = [];
const requested = new Set(process.argv.slice(2));
if (requested.has("linux")) requested.delete("appimage");
for (const target of requested) {
  if (!Object.hasOwn(targets, target))
    throw new Error("Expected linux, appimage or android");
  if (target === "android") {
    const metadata = join(apk, "output-metadata.json");
    await regular(metadata);
    const meta = JSON.parse(await readFile(metadata, "utf8"));
    const element = meta.elements?.[0];
    if (
      !config.identifier ||
      meta.applicationId !== config.identifier ||
      meta.variantName !== "universalRelease" ||
      meta.artifactType?.type !== "APK" ||
      !Array.isArray(meta.elements) ||
      meta.elements.length !== 1 ||
      !Array.isArray(element?.filters) ||
      element.filters.length ||
      element.versionName !== version ||
      element.outputFile !== "app-universal-release.apk"
    )
      throw Error(
        "Expected a single universal release APK for this product and version",
      );
  }
  for (const [src, suffix] of targets[target]) {
    await regular(src);
    inputs.push([src, `PrismRover-${version}-${suffix}`]);
  }
}

const out = "releases";
await mkdir(out, { recursive: true });
if (!(await lstat(out)).isDirectory() || (await realpath(out)) !== resolve(out))
  throw Error("Expected a local releases directory");

// A collector owns this staging directory exclusively. An interrupted batch
// leaves its prior copies here for inspection instead of silently resuming.
const stage = join(out, ".collecting");
await mkdir(stage, { mode: 0o700 });
let preserve = false;
try {
  const sums = "SHA256SUMS.txt";
  const updates = new Set(inputs.map(([, name]) => name));
  const names = new Set(updates);
  const existing = new Set();
  for (const e of await readdir(out, { withFileTypes: true })) {
    const name = e.name;
    if (
      name !== sums &&
      !/^PrismRover-[\w.-]+\.(?:AppImage|deb|apk|dmg|exe)$/.test(name)
    )
      continue;
    await regular(join(out, name));
    existing.add(name);
    if (name !== sums) names.add(name);
  }
  if (!names.size) throw Error("No installers in releases/");
  for (const [src, name] of inputs) {
    await copyFile(src, join(stage, name), constants.COPYFILE_EXCL);
    await regular(join(stage, name));
  }
  const lines = [];
  for (const name of [...names].sort()) {
    const hash = createHash("sha256");
    const path = join(updates.has(name) ? stage : out, name);
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    lines.push(hash.digest("hex") + "  " + name);
  }
  await writeFile(join(stage, sums), lines.join("\n") + "\n", { flag: "wx" });
  // Preflight and back up the entire batch before the first rename. The
  // checksum list is the last commit marker. Never remove historical files.
  updates.add(sums);
  const prior = (name) => join(stage, "prior-" + name);
  for (const name of updates) {
    if (existing.has(name))
      await copyFile(
        join(out, name),
        prior(name),
        constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
      );
  }
  const applied = [];
  try {
    for (const name of updates) {
      await rename(join(stage, name), join(out, name));
      applied.push(name);
    }
  } catch (failure) {
    const errors = [failure];
    for (const name of applied.reverse()) {
      try {
        if (existing.has(name)) await rename(prior(name), join(out, name));
        else await rm(join(out, name));
      } catch (error) {
        preserve = true;
        errors.push(error);
      }
    }
    if (preserve)
      throw new AggregateError(
        errors,
        "Batch incomplete. Prior files retained in releases/.collecting",
      );
    throw failure;
  }
  console.log(
    "releases/ — " + inputs.length + " updated, " + names.size + " installers",
  );
} finally {
  if (!preserve) await rm(stage, { recursive: true, force: true });
}
