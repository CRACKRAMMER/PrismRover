#!/usr/bin/env node
// Offline packaging for untrusted data-only plugins. No installer hooks,
// dependency download, scripts supplied by the project, or host credentials.
import {
  generateKeyPairSync,
  createPublicKey,
  sign,
  verify,
} from "node:crypto";
import { lstat, realpath, writeFile, open } from "node:fs/promises";
import { constants } from "node:fs";
import { join, resolve } from "node:path";
export const API = "1.5.0";
const DOMAIN = "PRISMROVER:PLUGIN:1\n";
const slug =
  /^(?!(?:constructor|prototype|con|prn|aux|nul|lpt\d|com\d)$)[a-z][a-z0-9-]{0,39}$/;
const check = (ok, why) => {
  if (!ok) throw new Error(why);
};
const unique = (a) => Array.isArray(a) && a.length === new Set(a).size;
const isText = (v, limit) =>
  typeof v === "string" &&
  v.trim().length &&
  Buffer.byteLength(v) <= limit &&
  !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(v);
function shape(obj, keys, optional = []) {
  check(
    obj &&
      Object.getPrototypeOf(obj) === Object.prototype &&
      keys.every((k) => Object.hasOwn(obj, k)) &&
      Object.keys(obj).every((k) => keys.includes(k) || optional.includes(k)),
    "Invalid or undeclared fields in " + keys.join(", "),
  );
}
const safePath = (path) =>
  typeof path === "string" &&
  /^views\/[a-z][a-z0-9-]*\.json$/.test(path) &&
  slug.test(path.slice(6, -5));
export function validate({ manifest: m, files }) {
  shape(m, [
    "manifestVersion",
    "id",
    "publisher",
    "version",
    "engines",
    "surfaces",
    "activationEvents",
    "requires",
    "permissions",
    "contributes",
    "assets",
    "services",
    "dataSchema",
  ]);
  shape(m.engines, ["rover"]);
  shape(m.contributes, ["commands", "views"]);
  check(
    m.manifestVersion === 1 &&
      m.dataSchema === 1 &&
      ["1.5.0", "^1.5.0", ">=1.5.0 <2.0.0"].includes(m.engines.rover),
    "Unsupported plugin API or data version",
  );
  check(
    JSON.stringify(m.surfaces) === '["desktop"]' &&
      JSON.stringify(m.services) === "[]" &&
      JSON.stringify(m.requires) === "[]",
    "Native services or dependencies not supported",
  );
  check(
    typeof m.publisher === "string" &&
      slug.test(m.publisher) &&
      ![
        "bi",
        "prism",
        "prismrover",
        "system",
        "host",
        "builtin",
        "rover",
        "official",
      ].includes(m.publisher) &&
      m.id.startsWith(m.publisher + ".") &&
      slug.test(m.id.slice(m.publisher.length + 1)),
    "Invalid namespace",
  );
  check(
    typeof m.version === "string" &&
      /^(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}$/.test(m.version),
    "Stable version required",
  );
  const { commands, views } = m.contributes;
  check(
    Array.isArray(files) &&
      files.length &&
      files.length <= 16 &&
      Array.isArray(commands) &&
      commands.length &&
      commands.length <= 16 &&
      Array.isArray(views) &&
      views.length === files.length &&
      unique(m.assets) &&
      m.assets.length === files.length &&
      unique(m.activationEvents) &&
      m.activationEvents.length <= 32,
    "Invalid package size or repeated asset",
  );
  check(
    Array.isArray(m.permissions) && unique(m.permissions.map((v) => v.id)),
    "Duplicate capability",
  );
  for (const p of m.permissions) {
    shape(p, ["id", "reason"]);
    check(
      ["draft.insert", "workflow.template"].includes(p.id) &&
        isText(p.reason, 256),
      "Invalid permission",
    );
  }
  const all = [...commands, ...views];
  check(
    unique(all.map((c) => c.id)) &&
      all.every(
        (c) =>
          c.id.startsWith(m.id + ".") && slug.test(c.id.slice(m.id.length + 1)),
      ),
    "Invalid or duplicate contribution",
  );
  for (const c of commands) {
    shape(c, ["id", "title", "view"]);
    check(
      views.some((v) => v.id === c.view) &&
        isText(c.title, 100) &&
        m.activationEvents.includes("command:" + c.id),
      "Unknown command or view",
    );
  }
  for (const event of m.activationEvents)
    check(
      commands.some((c) => event === "command:" + c.id) ||
        (event.startsWith("file:") && slug.test(event.slice(5))),
      "Invalid activation",
    );
  check(
    unique(views.map((v) => v.asset)) && unique(files.map((f) => f.path)),
    "Duplicate asset",
  );
  for (const v of views) {
    shape(v, ["id", "asset", "kind"]);
    check(
      ["declarative", "isolated"].includes(v.kind) &&
        commands.some((c) => c.view === v.id) &&
        m.assets.includes(v.asset) &&
        safePath(v.asset),
      "Invalid view",
    );
    const file = files.find((f) => f.path === v.asset);
    shape(file, ["path", "content"]);
    check(
      typeof file.content === "string" &&
        Buffer.byteLength(file.content) <= 16384,
      "Invalid asset",
    );
    const p = JSON.parse(file.content);
    shape(p, ["title"], ["description", "template", "fields"]);
    check(
      isText(p.title, 100) &&
        (p.description === undefined ||
          p.description === "" ||
          isText(p.description, 500)),
      "Invalid title or description",
    );
    const fields = p.fields ?? [];
    check(
      Array.isArray(fields) &&
        fields.length <= 12 &&
        unique(fields.map((f) => f.id)),
      "Invalid fields",
    );
    for (const field of fields) {
      shape(field, ["id", "kind", "label"], ["options"]);
      check(
        typeof field.id === "string" &&
          slug.test(field.id) &&
          isText(field.label, 100) &&
          ["text", "multiline", "choice"].includes(field.kind),
        "Unknown field",
      );
      const opts = field.options ?? [];
      check(
        unique(opts) &&
          opts.every((o) => isText(o, 100)) &&
          (field.kind === "choice"
            ? opts.length >= 2 && opts.length <= 20
            : !opts.length),
        "Invalid options",
      );
    }
    if (p.template !== undefined) {
      check(
        m.permissions.length &&
          typeof p.template === "string" &&
          p.template.trim() &&
          Buffer.byteLength(p.template) <= 4096 &&
          p.template
            .split("\n")
            .every((line) => !line.trim() || isText(line, 4096)),
        "Template needs a permission",
      );
      check(
        !/\{\{|\}\}/.test(
          p.template.replace(/\{\{([a-z0-9-]+)\}\}/g, (_, id) => {
            check(
              fields.some((f) => f.id === id),
              "Unknown template field",
            );
            return "";
          }),
        ),
        "Invalid template reference",
      );
    }
  }
  check(
    Buffer.byteLength(JSON.stringify({ manifest: m, files })) <= 262144,
    "Plugin too large",
  );
}
async function read(path, limit) {
  const meta = await lstat(path);
  check(
    meta.isFile() && !meta.isSymbolicLink() && meta.size <= limit,
    "Expected bounded regular file",
  );
  const fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const data = Buffer.alloc(limit + 1);
    let n = 0;
    while (n <= limit) {
      const { bytesRead } = await fd.read(data, n, data.length - n, null);
      if (!bytesRead) break;
      n += bytesRead;
    }
    check(n <= limit, "Asset too large");
    return new TextDecoder("utf-8", { fatal: true }).decode(
      data.subarray(0, n),
    );
  } finally {
    await fd.close();
  }
}
export async function load(root) {
  const base = await realpath(root);
  const manifest = JSON.parse(await read(join(base, "manifest.json"), 65536));
  const files = [];
  const dir = join(base, "views");
  if (manifest.assets?.length)
    check(
      (await lstat(dir)).isDirectory() && (await realpath(dir)) === dir,
      "No linked views allowed",
    );
  check(
    unique(manifest.assets) && manifest.assets.length <= 16,
    "Invalid assets",
  );
  for (const path of manifest.assets) {
    check(safePath(path), "Unsafe asset path");
    files.push({ path, content: await read(join(base, path), 16384) });
  }
  const bundle = { manifest, files };
  validate(bundle);
  return bundle;
}
export function pack(bundle, privateKey) {
  validate(bundle);
  const payload = JSON.stringify(bundle);
  const publicJwk = createPublicKey(privateKey).export({ format: "jwk" });
  check(publicJwk.crv === "Ed25519", "Ed25519 signing key required");
  const publicKey = Buffer.from(publicJwk.x, "base64url").toString("hex");
  const signature = sign(
    null,
    Buffer.from(DOMAIN + payload),
    privateKey,
  ).toString("hex");
  return JSON.stringify({ payload, publicKey, signature });
}
export function inspect(input) {
  check(Buffer.byteLength(input) <= 524288, "Oversize package");
  const envelope = JSON.parse(input);
  shape(envelope, ["publicKey", "signature", "payload"]);
  const { publicKey, signature, payload } = envelope;
  check(
    /^[a-f0-9]{64}$/.test(publicKey) &&
      /^[a-f0-9]{128}$/.test(signature) &&
      Buffer.byteLength(payload) <= 262144,
    "Bad envelope",
  );
  const key = createPublicKey({
    key: {
      kty: "OKP",
      crv: "Ed25519",
      x: Buffer.from(publicKey, "hex").toString("base64url"),
    },
    format: "jwk",
  });
  check(
    verify(
      null,
      Buffer.from(DOMAIN + payload),
      key,
      Buffer.from(signature, "hex"),
    ),
    "Package integrity check failed",
  );
  const bundle = JSON.parse(payload);
  shape(bundle, ["manifest", "files"]);
  validate(bundle);
  return bundle;
}
export function mockHost(input) {
  const { manifest, files } = inspect(input);
  let active = true;
  return {
    commands: () =>
      active ? structuredClone(manifest.contributes.commands) : [],
    open(id) {
      const c = manifest.contributes.commands.find((c) => c.id === id);
      check(c && active, "Inactive or unknown command");
      const view = manifest.contributes.views.find((v) => v.id === c.view);
      return JSON.parse(files.find((f) => f.path === view.asset).content);
    },
    dispose() {
      active = false;
    },
  };
}

export async function main([operation, path, key, out]) {
  if (operation === "keygen" && path) {
    const { privateKey } = generateKeyPairSync("ed25519");
    await writeFile(path, privateKey.export({ format: "pem", type: "pkcs8" }), {
      mode: 0o600,
      flag: "wx",
    });
  } else if (operation === "pack" && out) {
    const input = await load(resolve(path));
    const envelope = pack(input, await read(key, 2048));
    inspect(envelope);
    await writeFile(out, envelope, { flag: "wx", mode: 0o600 });
  } else if (operation === "check" && path) {
    const { manifest } = await load(resolve(path));
    console.log(manifest.id, manifest.version, "API", API);
  } else if (operation === "inspect" && path) {
    const host = mockHost(await read(path, 524288));
    for (const item of host.commands())
      console.log(item.id, host.open(item.id).title);
    host.dispose();
  } else
    throw Error(
      "Usage: cli.mjs keygen <key> | check <dir> | pack <dir> <key> <out.prplugin> | inspect <file>",
    );
}
