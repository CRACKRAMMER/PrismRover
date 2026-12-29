import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifiedBi } from "./bi-release.mjs";
import { withBiService } from "../../scripts/bi-product.mjs";

const read = (name) =>
  JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8"));
const base = read("../../products/prism-rover/product.json");
const build = read("src-tauri/desktop.conf.json");
const bi = read("src-tauri/desktop-bi.conf.json");
const linux = "x86_64-unknown-linux-gnu";
test("no ambient native service, no trust on first use, identical frontend and base features", () => {
  assert.deepEqual(bi, {
    ...build,
    bundle: {
      ...build.bundle,
      externalBin: [...build.bundle.externalBin, "binaries/bih-workbench"],
    },
  });
  assert.throws(
    () => verifiedBi(undefined, linux, { targets: {} }),
    /No approved/,
  );
  assert.throws(
    () => verifiedBi(undefined, "arm64-android", {}),
    /Unsupported/,
  );
  const p = withBiService(base, {
    id: "bi.engine",
    binary: "example",
    protocol: "rpc1",
    sha256: "a".repeat(64),
  });
  assert.equal(p.defaultRole, "");
  assert.equal(p.productId, base.productId);
  assert.deepEqual(p.features, base.features);
  assert.deepEqual(
    p.tools.filter((t) => t.workflow).map((t) => t.id),
    ["bi.report", "bi.open"],
  );
  assert.deepEqual(p.agents[0].tools, [
    "bi.schema",
    "bi.report",
    "bi.query",
    "bi.selected",
    "bi.patch",
  ]);
  assert.throws(() => withBiService(p, p.services[0]));
});
test("offline provenance check binds target, rpc version, filename, length and bytes without executing anything", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "prism-bi-pin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publisherSpki = publicKey
    .export({ format: "der", type: "spki" })
    .toString("hex");
  const data = Buffer.from("inert test bytes");
  const sha256 = createHash("sha256").update(data).digest("hex");
  for (const target of [
    linux,
    "aarch64-apple-darwin",
    "x86_64-pc-windows-msvc",
  ]) {
    const name = target.includes("windows")
      ? "bih-workbench.exe"
      : "bih-workbench";
    const filename = join(dir, name);
    const stmt = Buffer.from(
      [
        "PrismRover/bi.engine/rpc1/1",
        target,
        name,
        "1.3.4",
        String(data.length),
        sha256,
        "",
      ].join("\n"),
    );
    const pin = {
      version: "1.3.4",
      sha256,
      bytes: data.length,
      signature: sign(null, stmt, privateKey).toString("hex"),
    };
    const verify = (patch = {}) =>
      verifiedBi(dir, target, {
        publisherSpki,
        targets: { [target]: { ...pin, ...patch } },
      });
    writeFileSync(filename, data);
    const accepted = verify();
    assert.deepEqual(accepted.bytes, data);
    assert.deepEqual(accepted.service, {
      binary: name,
      protocol: "rpc1",
      sha256,
      id: "bi.engine",
    });
    const installed = () =>
      verifiedBi(
        dir,
        target,
        { publisherSpki, targets: { [target]: pin } },
        true,
      );
    if (process.platform !== "win32" && !target.includes("windows")) {
      for (const mode of [0o644, 0o707, 0o4700]) {
        chmodSync(filename, mode);
        assert.throws(installed, /permissions/);
      }
      chmodSync(filename, 0o755);
      assert.deepEqual(installed().service, accepted.service);
    }
    if (target.includes("windows"))
      assert.deepEqual(installed().service, accepted.service);
    assert.throws(() => verify({ signature: "0".repeat(128) }));
    assert.throws(() => verify({ version: "1.3.5" }));
    assert.throws(() => verify({ bytes: 0 }));
    assert.throws(() => verify({ bytes: 16 * 1024 ** 3 }));
    writeFileSync(filename, Buffer.alloc(data.length));
    assert.throws(() => verify(), /approved bytes/);
    if (process.platform !== "win32") {
      const linked = join(dir, target);
      renameSync(filename, linked);
      writeFileSync(linked, data);
      symlinkSync(linked, filename);
      assert.throws(() => verify(), /regular/);
    }
    rmSync(filename);
  }
});
