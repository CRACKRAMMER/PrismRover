import { it, expect, vi } from "vitest";
import type { Extension, Frame, Workbench } from "@prism-rover/extension-api";
import { ExtensionHost } from "@prism-rover/extension-host";
import example from "../../../../examples/sample-extension";
const test: Extension = {
  ...example,
  manifest: {
    ...example.manifest,
    id: "app",
    activationEvents: ["onCommand:app.open"],
    commands: [{ id: "app.open", title: "open" }],
    requires: { demo: "^1.0.0" },
  },
  activate(ctx) {
    ctx.commands.register("app.open", (api) => api.open("file"));
  },
};
it("lazy activation, dependency and cleanup", async () => {
  const host = new ExtensionHost("desktop"),
    open = vi.fn();
  host.register(example);
  host.register(test);
  expect(host.diagnostics().every((d) => !d.active)).toBe(true);
  await host.execute("app.open", { open } as unknown as Workbench);
  expect(open).toHaveBeenCalledWith("file");
  expect(host.diagnostics().every((d) => d.active)).toBe(true);
  host.deactivate("demo");
  expect(host.diagnostics().every((d) => !d.active)).toBe(true);
  host.dispose();
  expect(host.diagnostics()).toEqual([]);
});
it("rejects collisions, incompatible versions and partial activation", () => {
  const host = new ExtensionHost("mobile");
  host.register(example);
  expect(() => host.register(example)).toThrow();
  expect(() =>
    host.register({
      ...test,
      manifest: { ...test.manifest, engines: { rover: "^2.0.0" } },
    }),
  ).toThrow();
  const dispose = vi.fn();
  host.register({
    ...test,
    activate(ctx) {
      ctx.cleanup(dispose);
      ctx.views.register({
        id: "demo.bad",
        location: "home",
        component: () => null,
      });
    },
  });
  host.fire("onCommand:app.open");
  expect(dispose).toHaveBeenCalledOnce();
  expect(host.diagnostics()[1].error).toBeTruthy();
  expect(host.diagnostics()[0].active).toBe(true);
});
it("freezes an immutable queued context for its workspace and document", () => {
  const host = new ExtensionHost("desktop");
  const data = { revision: "1", path: "first", filters: { city: "北京" } };
  host.register({
    ...example,
    activate(ctx) {
      ctx.context.register("demo.current", () => data);
    },
  });
  host.fire("onStartup");
  const f = { workspace: { id: "w" }, threadId: "t" } as Frame;
  const snap = host.capture(f);
  data.path = "second";
  data.filters.city = "杭州";
  expect(snap).toEqual({
    workspaceId: "w",
    threadId: "t",
    values: {
      "demo.current": {
        revision: "1",
        path: "first",
        filters: { city: "北京" },
      },
    },
  });
  expect(host.capture({ ...f, readOnly: true })).toBeUndefined();
  data.path = "a".repeat(17000);
  expect(() => host.capture(f)).toThrow();
});

it("only exposes active prompts to providers owned by the extension", () => {
  const h = new ExtensionHost("desktop");
  const p = {
    name: "report",
    description: "Report",
    text: "Draft only",
    providers: ["app.writer"],
  };
  const addon = {
    ...test,
    activate() {},
    manifest: { ...test.manifest, requires: {}, prompts: [p] },
  };
  expect(() =>
    h.register({
      ...addon,
      manifest: {
        ...addon.manifest,
        prompts: [{ ...p, providers: ["other.writer"] }],
      },
    }),
  ).toThrow();
  h.register(addon);
  expect(h.prompts("app.writer")).toEqual([]);
  h.activate("app");
  expect(h.prompts("app.writer")).toEqual([p]);
  expect(h.prompts("app.other")).toEqual([]);
  h.dispose();
  expect(h.prompts("app.writer")).toEqual([]);
});

it("captures only inline references still present, in draft order", () => {
  const host = new ExtensionHost("desktop");
  host.register({
    ...example,
    activate(ctx) {
      ctx.context.register("demo.item", (_, items) => items.length ? { items } : undefined);
    },
  });
  host.fire("onStartup");
  const frame = { workspace: { id: "w" }, threadId: "t" } as Frame;
  const ref = (id: string) => ({ workspaceId: "w", key: "demo.item", value: { id } });
  const refs = [ref("b"), ref("a")];
  const snap = host.capture(frame, refs);
  refs[0].value.id = "changed";
  expect(snap?.values["demo.item"]).toEqual({ items: [{ id: "b" }, { id: "a" }] });
  expect(host.capture(frame, [])).toBeUndefined();
  expect(() => host.capture(frame, [{ ...ref("a"), workspaceId: "other" }])).toThrow();
  expect(() => host.capture(frame, [{ ...ref("a"), key: "unknown.item" }])).toThrow();
});
