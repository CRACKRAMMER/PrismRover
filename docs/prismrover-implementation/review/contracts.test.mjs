// Offline verification for the numbered handbook, kept out of all shipped code.
// It does not teach the daemon to accept unnegotiated wire methods.
import assert from "node:assert/strict";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { validate } from "../../../packages/extension-api/offline.mjs";
import { withBiService } from "../../../scripts/bi-product.mjs";

const file = (path) => new URL(path, import.meta.url);
const guide = readFileSync(file("../10-contract-cases.md"), "utf8");
const data = Array.from(guide.matchAll(/```json\n([\s\S]*?)\n```/g), (m) =>
  JSON.parse(m[1]),
);

function* fields(value, path = []) {
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (!Array.isArray(value)) yield [...path, key];
    yield* fields(child, [...path, key]);
  }
}

// Compile the cases together without writing synthetic TS into the repository.
// Require a diagnostic on each malformed example and none on the valid ones.
test("C01–C11 · the 18 numbered illustrations have complete typed fields", (t) => {
  assert.equal(data.length, 18);
  const lines = ['import type { Cases } from "./fixture-types";'];
  let mutations = 0;
  for (const [i, row] of data.entries()) {
    const emit = (value) =>
      lines.push(
        "const example" +
          lines.length +
          ": Cases[" +
          i +
          "] = " +
          JSON.stringify(value) +
          ";",
      );
    emit(row);
    for (const path of fields(row)) {
      for (const kind of ["missing", "wrong type"]) {
        const copy = structuredClone(row);
        const parent = path.slice(0, -1).reduce((v, k) => v[k], copy);
        const last = path.at(-1);
        if (kind === "missing") delete parent[last];
        else parent[last] = parent[last] === null ? false : null;
        // The compiler must reject each individual mutation. An accepted
        // mutation makes this generated negative type test fail with TS2578.
        lines.push(
          "// @ts-expect-error " + [i + 1, path.join("."), kind].join(" · "),
        );
        mutations++;
        emit(copy);
      }
    }
  }
  t.diagnostic(mutations + " field mutations");
  const dir = mkdtempSync(join(tmpdir(), "rover-contracts-"));
  try {
    const shapes = readFileSync(file("fixture-types.ts"), "utf8").replace(
      "../../../packages/protocol/schema",
      "./schema",
    );
    writeFileSync(join(dir, "fixture-types.ts"), shapes);
    copyFileSync(
      file("../../../packages/protocol/schema.ts"),
      join(dir, "schema.ts"),
    );
    writeFileSync(join(dir, "handbook-input.ts"), lines.join("\n"));
    const compiler = fileURLToPath(
      file("../../../node_modules/typescript/bin/tsc"),
    );
    try {
      execFileSync(
        process.execPath,
        [
          compiler,
          "--pretty",
          "false",
          "--noEmit",
          "--strict",
          "--target",
          "ES2022",
          "--skipLibCheck",
          "--module",
          "ESNext",
          "--moduleResolution",
          "Bundler",
          "handbook-input.ts",
        ],
        { cwd: dir, encoding: "utf8", timeout: 30000 },
      );
    } catch (error) {
      assert.fail(error.stdout || error.message);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("C01–C05 · receipt, queue, wait and explicit reference bind different identities", () => {
  const [send, reply, receipt, queue, wait, ref, draft] = data;
  assert.equal(send.id, reply.id);
  assert.deepEqual(reply.result, receipt.accepted);
  assert.equal(send.params.requestId, receipt.commandId);
  assert.equal(receipt.target.nodeId, send.params.expectedNodeId);
  assert.equal(receipt.target.worktreeId, send.params.expectedWorktreeId);
  assert.equal(wait.params.approved, false);
  assert.notEqual(wait.params.commandId, wait.params.requestId);
  assert.notEqual(ref.source.nodeId, ref.destination.nodeId);
  assert.equal(ref.destination.intentId, receipt.commandId);
  for (const obj of [receipt.target, queue.origin, ref.destination, draft])
    assert.equal(obj.threadId, send.params.threadId);
  assert.deepEqual(
    queue.parts.map((p) => p.kind),
    ["text", "file", "text", "reference", "skill"],
  );
});

test("C06 · SDK validates the complete package and denies omitted fields or a service", () => {
  const manifest = data[7];
  const files = [
    {
      path: manifest.assets[0],
      content: JSON.stringify({ title: "Local summary" }),
    },
  ];
  validate({ manifest, files });
  for (const field of Object.keys(manifest)) {
    const copy = structuredClone(manifest);
    delete copy[field];
    assert.throws(() => validate({ manifest: copy, files }), field);
  }
  assert.throws(() =>
    validate({ manifest: { ...manifest, services: [data[8].service] }, files }),
  );
});

test("C07–C10 · the host decides the BI allowlist, target and approval branch", () => {
  const [profile, hello, start, parts, patch, result, query, graph] =
    data.slice(8);
  const host = withBiService({ productId: "prism-rover" }, profile.service);
  const by = (method) => host.tools.find((t) => t.method === method);
  for (const tool of profile.tools) {
    const actual = by(tool.method);
    for (const key of ["service", "id", "timeoutSec", "ui", "agent"])
      assert.equal(actual[key], tool[key]);
  }
  assert.equal(by("query").permission, "bi.data.read");
  assert.equal(by("patch").permission, "bi.data.write");
  assert.equal(by("patch").ui, false);
  assert.equal(by("query").workflow, false);
  assert.deepEqual(
    host.tools
      .filter((t) => t.workflow)
      .map((t) => t.method)
      .sort(),
    ["open", "report"],
  );
  assert.equal(hello.params.version, start.result.version);
  assert.equal(hello.params.workspace, patch.params.context.workspaceId);
  assert.equal(patch.params.thread, patch.params.context.threadId);
  const selected = patch.params.context.values["bi.selection"];
  assert.equal(
    parts.parts.filter((p) => p.handle === parts.targetHandle).length,
    1,
  );
  assert.equal(result.result.resource, selected.path);
  assert.equal(result.result.widget, selected.widgetId);
  assert.equal(query.params.context, null);
  for (const { method, params } of [patch, query]) {
    const schema = by(method).parameters;
    for (const key of schema.required)
      assert.ok(Object.hasOwn(params.args, key));
    for (const key of Object.keys(params.args))
      assert.ok(Object.hasOwn(schema.properties, key));
  }
  const ids = new Set(graph.nodes.map((n) => n.stepId));
  assert.equal(ids.size, graph.nodes.length);
  for (const edge of graph.edges)
    assert.ok(ids.has(edge.from) && ids.has(edge.to));
  assert.deepEqual(
    graph.edges.filter((e) => e.to === "explain"),
    [{ from: "confirm", on: "approved", to: "explain" }],
  );
});

test("C11 · the example preview and requested application agree on both revisions", () => {
  const [preview, { params }] = data.slice(-2);
  assert.equal(preview.previewId, params.previewId);
  assert.equal(preview.revision, params.expectedRevision);
  assert.equal(preview.validation.targetRevision, preview.target.revision);
  assert.equal(
    preview.validation.targetRevision,
    params.expectedTargetRevision,
  );
  assert.equal(preview.validation.combination, preview.combination);
});
