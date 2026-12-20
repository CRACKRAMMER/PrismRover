// Collect verified local packages without changing Tauri or CI output paths.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

const { version } = JSON.parse(await readFile("package.json", "utf8"));
const native = "apps/native/src-tauri";
const bundle = `${native}/target/release/bundle`;
const apk = `${native}/gen/android/app/build/outputs/apk/universal/release`;
const targets = {
  linux: [
    [
      `${bundle}/appimage/PrismRover_${version}_amd64.AppImage`,
      "linux-x86_64.AppImage",
    ],
    [`${bundle}/deb/PrismRover_${version}_amd64.deb`, "linux-amd64.deb"],
  ],
  android: [[`${apk}/app-universal-release.apk`, "android-universal.apk"]],
};
const inputs = [];
for (const target of new Set(process.argv.slice(2))) {
  if (!Object.hasOwn(targets, target))
    throw new Error("Expected linux or android");
  if (target === "android") {
    const meta = JSON.parse(
      await readFile(join(apk, "output-metadata.json"), "utf8"),
    );
    if (
      !meta.elements.some(
        (e) =>
          e.versionName === version &&
          e.outputFile === "app-universal-release.apk",
      )
    )
      throw new Error("Expected a universal release APK for " + version);
  }
  for (const [src, suffix] of targets[target]) {
    const info = await stat(src);
    if (!info.isFile() || !info.size)
      throw new Error("Invalid package: " + src);
    inputs.push([src, `PrismRover-${version}-${suffix}`]);
  }
}

const out = "releases";
await mkdir(out, { recursive: true });
// Stage beside the destination so an interrupted copy leaves the prior file usable.
async function replace(name, write) {
  const temp = join(out, `.${name}.${process.pid}.tmp`);
  try {
    await write(temp);
    await rename(temp, join(out, name));
  } finally {
    await rm(temp, { force: true });
  }
}
for (const [src, name] of inputs)
  await replace(name, (tmp) => copyFile(src, tmp));
const names = (await readdir(out, { withFileTypes: true }))
  .filter(
    (e) =>
      e.isFile() &&
      /^PrismRover-[\w.-]+\.(?:AppImage|deb|apk|dmg|exe)$/.test(e.name),
  )
  .map((e) => e.name)
  .sort();
if (!names.length) throw new Error("No installers in releases/");
const lines = [];
for (const name of names) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(join(out, name)))
    hash.update(chunk);
  lines.push(hash.digest("hex") + "  " + name);
}
await replace("SHA256SUMS.txt", (tmp) =>
  writeFile(tmp, lines.join("\n") + "\n"),
);
console.log(`releases/ — ${inputs.length} updated, ${names.length} installers`);
