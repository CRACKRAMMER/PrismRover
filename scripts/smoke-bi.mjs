#!/usr/bin/env node
// Linux/macOS only. Dedicated Cargo profile: the test service cannot be
// resolved by either the normal development binary or the release binary.
import { withBiService } from "./bi-product.mjs";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const temp = mkdtempSync(join(tmpdir(), "prism-bi-test-"));
const base = JSON.parse(
  readFileSync(join(root, "products/prism-rover/product.json"), "utf8"),
);
const fixture = readFileSync(join(root, "e2e/fixtures/fakeBiService.py"));
const service = {
  id: "bi.engine",
  binary: "bi-fixture",
  protocol: "rpc1",
  sha256: createHash("sha256").update(fixture).digest("hex"),
};
// The service file is the only test substitution. Keep the same features,
// permissions and empty default role as an opt-in desktop release.
const product = withBiService(base, service);
function run(bin, args, options = {}) {
  const child = spawnSync(bin, args, {
    cwd: root,
    stdio: "inherit",
    ...options,
  });
  if (child.status !== 0)
    throw child.error ?? new Error(bin + " failed (" + child.status + ")");
}
try {
  const config = [
    "--config",
    'profile.bi-contract.inherits="dev"',
    "--config",
    "profile.bi-contract.debug=0",
  ];
  const build = (buildId, files) => {
    run(
      "cargo",
      [
        "build",
        "--offline",
        "--locked",
        ...config,
        "--profile",
        "bi-contract",
        ...Object.keys(files).flatMap((name) => ["--bin", name]),
      ],
      {
        env: {
          ...process.env,
          PROVER_PRODUCT_JSON: JSON.stringify(product),
          ROVER_BUILD: buildId,
        },
      },
    );
    for (const [binary, destination] of Object.entries(files)) {
      const path = join(temp, destination);
      copyFileSync(
        resolve(
          root,
          process.env.CARGO_TARGET_DIR || "target",
          "bi-contract",
          binary,
        ),
        path,
      );
      chmodSync(path, 0o700);
    }
  };
  // The contract suite exercises the real desktop upgrade handshake against
  // a pending export, with two build identities and the same approved service.
  build("1800000001000", { proverd: "proverd", prover: "prover" });
  build("1800000002000", { proverd: "proverd-next" });
  copyFileSync(
    join(root, "e2e/fixtures/fakeBiService.py"),
    join(temp, service.binary),
  );
  chmodSync(join(temp, service.binary), 0o700);
  if (!process.argv.includes("--build-only")) {
    run(
      process.execPath,
      [
        join(root, "node_modules/@playwright/test/cli.js"),
        "test",
        "-c",
        "e2e/bi/playwright.config.ts",
        ...process.argv.slice(2),
      ],
      {
        env: {
          ...process.env,
          PROVERD: join(temp, "proverd"),
          PRISM_TEST_UPGRADE_BIN: join(temp, "proverd-next"),
          PROVER: join(temp, "prover"),
        },
      },
    );
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
