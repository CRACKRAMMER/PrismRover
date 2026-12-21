import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

// Separate builds of the same app version may expose different RPCs.
const build = process.env.SOURCE_DATE_EPOCH
  ? Number(process.env.SOURCE_DATE_EPOCH) * 1000
  : Date.now();
if (!Number.isSafeInteger(build) || build <= 0) {
  throw new Error("Invalid build timestamp");
}
const target = execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(
  /^host: (.+)$/m,
)[1];
const output = resolve("src-tauri/binaries");
mkdirSync(output, { recursive: true });
const { productId } = JSON.parse(
  readFileSync("../../products/prism-rover/product.json", "utf8"),
);
const base = productId === "prism-rover";
const ext = process.platform === "win32" ? ".exe" : "";

const packages = base
  ? ["-p", "proverd", "-p", "prover", "-p", "rover-engine"]
  : ["-p", "proverd", "-p", "rover-engine"];

execFileSync(
  "cargo",
  ["build", "--release", "--locked", "--manifest-path", "../../Cargo.toml", ...packages],
  {
    env: {
      ...process.env,
      ROVER_BUILD: String(build),
    },
    stdio: "inherit",
  },
);

const releaseDir = resolve("../../target/release");
const mappings = base
  ? [
      ["proverd", "proverd"],
      ["prover", "prover"],
      ["rover-engine", "rover-engine"],
    ]
  : [
      ["proverd", `${productId}-host`],
      ["rover-engine", `${productId}-engine`],
    ];

for (const [srcName, dstName] of mappings) {
  copyFileSync(
    resolve(releaseDir, srcName + ext),
    resolve(output, `${dstName}-${target}${ext}`),
  );
}
