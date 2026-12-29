import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { fileURLToPath } from "node:url";
import { load, validate, pack, inspect, mockHost } from "./offline.mjs";
const dir = (name) =>
  fileURLToPath(new URL("examples/" + name + "/", import.meta.url));
test("public SDK builds a working sample offline and disposes its registrations", async () => {
  const bundle = await load(dir("summary"));
  const first = pack(bundle, generateKeyPairSync("ed25519").privateKey);
  assert.deepEqual(inspect(first), bundle);
  const demo = mockHost(first);
  const id = demo.commands()[0].id;
  assert.equal(demo.open(id).title, "Weekly summary");
  demo.dispose();
  assert.deepEqual(demo.commands(), []);
  assert.throws(() => demo.open(id));
  assert.throws(() => inspect(first.replace("Weekly", "Edited")), /integrity/);
});
test("invalid packages and asset traversal fail before activation", async () => {
  await assert.rejects(load(dir("invalid")), /Native services/);
  const bundle = await load(dir("summary"));
  for (const change of [
    (m) => (m.engines.rover = "^3.4.5"),
    (m) => m.permissions.push({ id: "network", reason: "implicit" }),
    (m) => m.contributes.commands.push(m.contributes.commands[0]),
    (m) => (m.assets[0] = "../unsafe.json"),
    (m) => (m.entry = "main.js"),
    (m) => (m.dataSchema = 2),
    (m) => (m.surfaces = ["mobile"]),
    (m) => m.activationEvents.push("file:../secret"),
  ]) {
    const copy = structuredClone(bundle);
    change(copy.manifest);
    assert.throws(() => validate(copy));
  }
});
