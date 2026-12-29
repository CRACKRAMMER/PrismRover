import { it, expect } from "vitest";
import {
  currentReceipt,
  compatibleView,
  validRenewal,
  pendingCatalogReads,
  samePluginScope,
  renderTemplate,
  pluginKey,
  storedForm,
  formMarker,
} from "./plugin.logic";
import type { PluginPanel } from "@prism-rover/protocol";
const template: PluginPanel = {
  title: "Simple",
  description: "",
  template: "Notes for {{who}}: {{user}}",
  fields: [
    {
      id: "who",
      label: "Recipient",
      kind: "choice",
      options: ["Sales", "Finance"],
    },
    { id: "user", label: "Message", kind: "text", options: [] },
  ],
};
it("renders values once with no eval, bounds expansion and rejects foreign choices", () => {
  expect(
    renderTemplate(template, { who: "Sales", user: "<b>{{who}}</b>" }),
  ).toBe("Notes for Sales: <b>{{who}}</b>");
  expect(renderTemplate(template, { who: "Other", user: "A" })).toBe("");
  expect(
    renderTemplate(
      { ...template, template: "{{user}}".repeat(12) },
      { who: "Sales", user: "a".repeat(1024) },
    ),
  ).toBe("");
  expect(
    renderTemplate(
      { ...template, template: "{{unknown}}" },
      { who: "Sales", user: "A" },
    ),
  ).toBe("");
});
it("an isolated panel has no command capability, rejects late replies and does not transfer drafts", () => {
  const msg = { instance: "id", type: "rendered", seq: 1, api: "1.5.0" };
  expect(currentReceipt(msg, "id", 1)).toBe(true);
  for (const other of [
    { seq: 0 },
    { instance: "old" },
    { type: "invoke" },
    { command: "grant" },
    { api: "2" },
  ])
    expect(currentReceipt({ ...msg, ...other }, "id", 1)).toBe(false);
  const tab = { id: "a.b", command: "a.b.c", temporary: false, digest: "sha" };
  const key = pluginKey("scope", "one", tab);
  expect(pluginKey("scope", "two", tab)).not.toEqual(key);
  expect(pluginKey("scope", "one", { ...tab, digest: "other" })).not.toEqual(
    key,
  );
});

it("recovery lists only exact chat, host, plugin and digest keys", () => {
  const entry = {
    id: "fixture.summary",
    command: "fixture.summary.open",
    temporary: true,
    digest: "a".repeat(64),
  };
  const id = pluginKey("host", "chat", entry);
  expect(storedForm(id, "host", "chat")).toEqual({
    key: id,
    id: entry.id,
    digest: entry.digest,
    command: entry.command,
  });
  const copy = JSON.stringify([formMarker, id, "2".repeat(32)]);
  expect(storedForm(copy, "host", "chat")).toMatchObject({
    key: copy,
    id: entry.id,
    digest: entry.digest,
  });
  expect(storedForm(copy, "other", "chat")).toBeUndefined();
  expect(storedForm(copy, "host", "neighbor")).toBeUndefined();
  for (const key of [
    JSON.stringify(["window-file-v1", id, "2".repeat(32)]),
    JSON.stringify([formMarker, id, "not-a-branch"]),
    JSON.stringify([formMarker, copy, "3".repeat(32)]),
    "broken",
    '["plugin",',
    pluginKey("other", "chat", entry),
    pluginKey("host", "neighbor", entry),
    pluginKey("host", "chat", { ...entry, command: "other.command" }),
    pluginKey("host", "chat", { ...entry, digest: "unknown" }),
  ])
    expect(storedForm(key, "host", "chat")).toBeUndefined();
});

it("isolates approvals by host even when a shared transport reuses workspace IDs", () => {
  const a = {
    transport: {},
    activeNodeId: "A",
    activeWorktreeId: "1",
    access: "control",
  };
  expect(samePluginScope(a, { ...a })).toBe(true);
  for (const next of [
    { activeNodeId: "B" },
    { activeWorktreeId: "2" },
    { access: "view" },
    { transport: {} },
  ]) {
    expect(samePluginScope(a, { ...a, ...next })).toBe(false);
  }
});

it("shares pending catalog reads but never reuses a revoked or rejected response", async () => {
  const reads = pendingCatalogReads<number>();
  const transport = {};
  let counter = 0;
  const load = (host = "A", tree = "1", connection = transport) =>
    reads.read(connection, host, tree, async () => ++counter);
  const a = load();
  expect(load()).toBe(a);
  const b = load("B"),
    c = load("A", "2"),
    d = load("A", "1", {});
  reads.invalidate();
  const fresh = load();
  expect(await Promise.all([a, b, c, d, fresh])).toEqual([1, 2, 3, 4, 5]);
  await expect(
    reads.read(transport, "A", "1", async () => {
      throw Error("offline");
    }),
  ).rejects.toThrow("offline");
  expect(await load()).toBe(6);
});

it("a command palette reopened before a slow response starts a fresh read", async () => {
  const reads = pendingCatalogReads<number>();
  const owner = {};
  let resolve!: (v: number) => void;
  const stale = reads.read(
    owner,
    "A",
    "1",
    () =>
      new Promise<number>((r) => {
        resolve = r;
      }),
  );
  await Promise.resolve();
  const fresh = reads.read(owner, "A", "1", async () => 2);
  expect(fresh).not.toBe(stale);
  expect(await fresh).toBe(2);
  resolve(1);
  expect(await stale).toBe(1);
});

it("requires an affirmative lease and a compatible, renderable panel", () => {
  const view = {
    kind: "declarative" as const,
    lease: "fixture",
    apiVersion: "1.5.0",
    permissions: [],
    panel: template,
  };
  expect(compatibleView(view)).toBe(true);
  for (const wrong of [
    { lease: " " },
    { apiVersion: "2.0.0" },
    { kind: "unknown" },
    { permissions: [{ id: "shell" }] },
    { panel: null },
    { panel: { ...template, fields: [{}] } },
    { panel: { ...template, template: [] } },
  ])
    expect(compatibleView({ ...view, ...wrong } as typeof view)).toBe(false);
  expect(validRenewal({ renewed: true })).toBe(true);
  for (const invalid of [
    null,
    {},
    true,
    { closed: true },
    { renewed: false },
    { renewed: 1 },
    { renewed: "true" },
    { renewed: true, closed: true },
  ])
    expect(validRenewal(invalid)).toBe(false);
});
