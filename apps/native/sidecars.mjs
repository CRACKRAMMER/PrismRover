import { execFileSync } from "node:child_process";
import { verifiedBi } from "./bi-release.mjs";
import { withBiService } from "../../scripts/bi-product.mjs";
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  mkdtempSync,
  writeFileSync,
  renameSync,
  rmSync,
} from "node:fs";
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
const product = JSON.parse(
  readFileSync("../../products/prism-rover/product.json", "utf8"),
);
const { productId } = product;
const base = productId === "prism-rover";
const env = { ...process.env, ROVER_BUILD: String(build) };
// Ordinary builds must not inherit a test product or native service profile.
if (base) delete env.PROVER_PRODUCT_JSON;
const release = process.argv.includes("--bi")
  ? verifiedBi(
      process.env.PRISM_BI_RELEASE_DIR,
      target,
      JSON.parse(
        readFileSync("../../products/prism-rover/bi-pins.json", "utf8"),
      ),
    )
  : null;
if (release) {
  env.PROVER_PRODUCT_JSON = JSON.stringify(
    withBiService(product, release.service),
  );
}

const ext = process.platform === "win32" ? ".exe" : "";

const packages = base
  ? ["-p", "proverd", "-p", "prover", "-p", "rover-engine"]
  : ["-p", "proverd", "-p", "rover-engine"];

execFileSync(
  "cargo",
  [
    "build",
    "--release",
    "--locked",
    "--manifest-path",
    "../../Cargo.toml",
    ...packages,
  ],
  {
    env,
    stdio: "inherit",
  },
);

const releaseDir = resolve(
  process.env.CARGO_TARGET_DIR || "../../target",
  "release",
);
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

if (release) {
  // Stage exactly the verified buffer. Reopening the source is racy.
  const dir = mkdtempSync(resolve(output, ".stage-"));
  try {
    const executable = resolve(dir, "service");
    writeFileSync(executable, release.bytes, { flag: "wx", mode: 0o700 });
    renameSync(executable, resolve(output, "bih-workbench-" + target + ext));
    console.log(
      "Verified BI Harness",
      release.version,
      target,
      release.service.sha256,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
