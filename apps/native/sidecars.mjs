import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const version = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8")).version;
const pkg = "github.com/prism-rover/prover/apps/daemon/internal/daemon";
// Separate builds of the same app version may expose different RPCs.
const build = process.env.SOURCE_DATE_EPOCH ? Number(process.env.SOURCE_DATE_EPOCH)*1000 : Date.now();
if (!Number.isSafeInteger(build) || build <= 0) throw new Error("Invalid build timestamp");
const flags = `-s -w -X ${pkg}.Version=${version} -X ${pkg}.DesktopBuild=${build}`;
const target = execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(/^host: (.+)$/m)[1];
const output = resolve("src-tauri/binaries");
mkdirSync(output, { recursive: true });
const {productId} = JSON.parse(readFileSync("../../products/prism-rover/product.json","utf8"));
const base=productId==="prism-rover";
for (const name of base ? ["proverd","prover"] : ["proverd"]) {
  const file = base ? name : productId+"-host";
  const binary = resolve(output, file + "-" + target + (process.platform === "win32" ? ".exe" : ""));
  execFileSync("go", ["build", "-trimpath", "-ldflags", flags, "-o", binary, "./cmd/" + name], {
    cwd: "../daemon",
    env: { ...process.env, CGO_ENABLED: "0" },
    stdio: "inherit",
  });
}
execFileSync("cargo", ["build", "--release", "--locked", "--manifest-path", "../engine/Cargo.toml"], {
  env: { ...process.env, ROVER_BUILD: String(build) },
  stdio: "inherit",
});
const ext = process.platform === "win32" ? ".exe" : "";
copyFileSync(resolve("../engine/target/release/rover-engine" + ext), resolve(output, (base ? "rover-engine-" : productId+"-engine-") + target + ext));
