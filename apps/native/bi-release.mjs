// Desktop release only. The operator supplies bytes, never a trust root,
// command, manifest or argument list. Pins live in the reviewed source tree.
import { createHash, createPublicKey, verify } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import { join } from "node:path";

const limit = 256 * 1024 * 1024;
const triples =
  /^(?:x86_64|aarch64)-(?:unknown-linux-gnu|pc-windows-msvc|apple-darwin)$/;
const valid = (condition, message) => {
  if (!condition) throw Error(message);
};
export function verifiedBi(directory, target, pins, installed = false) {
  valid(triples.test(target), "Unsupported BI target");
  const pin = pins?.targets?.[target];
  valid(pin && pins.publisherSpki, "No approved BI service for this target");
  valid(
    typeof directory === "string" && directory,
    "Set PRISM_BI_RELEASE_DIR to the unpacked official service folder",
  );
  const binary = target.includes("windows")
    ? "bih-workbench.exe"
    : "bih-workbench";
  const { version, sha256, signature, bytes: size } = pin;
  valid(
    typeof version === "string" &&
      /^(0|[1-9]\d{0,5})(\.(0|[1-9]\d{0,5})){2}$/.test(version) &&
      typeof sha256 === "string" &&
      /^[0-9a-f]{64}$/.test(sha256) &&
      Number.isSafeInteger(size) &&
      size > 0 &&
      size <= limit &&
      typeof signature === "string" &&
      /^[0-9a-f]{128}$/.test(signature) &&
      typeof pins.publisherSpki === "string" &&
      /^[0-9a-f]{88}$/.test(pins.publisherSpki),
    "Invalid BI release pin",
  );
  const key = createPublicKey({
    key: Buffer.from(pins.publisherSpki, "hex"),
    format: "der",
    type: "spki",
  });
  const statement = [
    "PrismRover/bi.engine/rpc1/1",
    target,
    binary,
    version,
    String(size),
    sha256,
    "",
  ].join("\n");
  valid(
    key.asymmetricKeyType === "ed25519" &&
      verify(null, Buffer.from(statement), key, Buffer.from(signature, "hex")),
    "Unverified BI release metadata",
  );
  valid(
    lstatSync(directory).isDirectory(),
    "BI release directory must not be linked",
  );
  const source = join(directory, binary);
  const info = lstatSync(source);
  valid(
    info.isFile() && info.size === size,
    "Expected the exact regular BI executable",
  );
  const fd = openSync(
    source,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const f = fstatSync(fd);
    valid(
      f.isFile() && f.size === size && f.ino === info.ino && f.dev === info.dev,
      "BI executable changed",
    );
    if (installed && !target.includes("windows")) {
      valid(
        process.platform !== "win32" &&
          (f.mode & 0o100) !== 0 &&
          !(f.mode & 0o6002),
        "Check installed Unix executable permissions on a compatible host",
      );
    }
    const bytes = Buffer.alloc(size);
    for (let offset = 0; offset < size; ) {
      const n = readSync(fd, bytes, offset, size - offset, offset);
      valid(n > 0, "Incomplete BI release");
      offset += n;
    }
    valid(
      fstatSync(fd).size === size &&
        createHash("sha256").update(bytes).digest("hex") === sha256,
      "BI executable does not match approved bytes",
    );
    return {
      bytes,
      version,
      service: { id: "bi.engine", binary, sha256, protocol: "rpc1" },
    };
  } finally {
    closeSync(fd);
  }
}
