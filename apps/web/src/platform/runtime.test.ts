import { it, expect, vi, beforeEach } from "vitest";
import type { Extension, Frame, Workbench } from "@prism-rover/extension-api";
import { ExtensionHost } from "@prism-rover/extension-host";
import example from "../../../../examples/sample-extension";

const mockStoreState = {
  state: {
    worktrees: [
      {
        id: "wt_1",
        repoId: "repo_1",
        name: "main",
        branch: "main",
        path: "/tmp/proj",
        targetId: "local",
        isMain: true,
        status: "ready",
        createdAt: "2026-01-01T00:00:00Z",
        capabilities: ["files", "git", "terminal", "chat", "context"] as string[],
      },
    ],
    activeWorktreeId: "wt_1" as string | null,
    nodes: [
      {
        id: "local",
        name: "Local",
        kind: "local" as const,
        host: "127.0.0.1",
        status: "online" as const,
        activeAgents: 0,
        pendingPermissions: 0,
      },
    ],
    activeNodeId: "local" as string | null,
    activeThreadId: "th_parent" as string | null,
    threads: [
      {
        id: "th_parent",
        worktreeId: "wt_1",
        repoId: "repo_1",
        targetId: "local",
        title: "Demo Assistant",
        provider: "api" as const,
        roleId: "demo.assistant",
        status: "idle" as const,
        viewMode: "chat" as const,
        policy: "auto" as const,
        turnCount: 0,
        additions: 0,
        deletions: 0,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ],
    access: "control" as "control" | "view",
    locale: "en",
    transport: {
      call: vi.fn(),
    },
    refreshAll: vi.fn(async () => {}),
    selectThread: vi.fn(async () => {}),
    openFileInEditor: vi.fn(),
    openBrowser: vi.fn(),
    showToast: vi.fn(),
  },
};

vi.mock("./index", () => ({
  platform: { isMobileOS: false },
}));

vi.mock("@/store/useWorkbenchStore", () => ({
  useWorkbenchStore: {
    getState: () => mockStoreState.state,
  },
}));

vi.mock("@/store/documents", () => ({
  scopeOf: (s: { activeNodeId: string | null; activeWorktreeId: string | null }) =>
    JSON.stringify([s.activeNodeId, s.activeWorktreeId]),
  useDocuments: {
    getState: () => ({ tabs: [], active: null }),
  },
}));

beforeEach(() => {
  mockStoreState.state.transport.call.mockReset();
  mockStoreState.state.refreshAll.mockReset();
  mockStoreState.state.selectThread.mockReset();
});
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
it("built-in form recovery is scoped to one local workspace and loses access on downgrade", async () => {
  const { workbench } = await import("./runtime");
  const demo = workbench("demo");
  const other = workbench("other");
  const state = mockStoreState.state;
  try {
    demo.state.set("notebook", { page: 1 });
    other.state.set("hidden", { page: 2 });
    expect(demo.state.keys?.()).toEqual(["notebook"]);
    expect(demo.state.get("hidden")).toBeUndefined();
    state.activeWorktreeId = "different";
    expect(demo.state.keys?.()).toEqual([]);
    expect(demo.state.get("notebook")).toBeUndefined();
    expect(() => demo.state.set("notebook", { page: 3 })).toThrow();
    state.activeWorktreeId = "wt_1";
    state.access = "view";
    expect(demo.state.keys?.()).toEqual([]);
    expect(workbench("demo").state.get("notebook")).toBeUndefined();
  } finally {
    state.activeWorktreeId = "wt_1";
    state.access = "control";
    expect(demo.state.get("notebook")).toEqual({ page: 1 });
    demo.state.set("notebook");
    other.state.set("hidden");
  }
});

it("rechecks the durable draft when a background window misses a storage event", async () => {
  const { workbench } = await import("./runtime");
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  const { state } = workbench("demo");
  try {
    state.set("delay", { page: 1 });
    const key = Array.from(values.keys())[0];
    values.set(key, JSON.stringify({ page: 2 }));
    expect(state.get("delay")).toEqual({ page: 2 });
    values.delete(key);
    expect(state.get("delay")).toBeUndefined();
  } finally {
    state.set("delay");
    vi.unstubAllGlobals();
  }
});

it("returns a pending built-in writer lease when a device loses access", async () => {
  const { workbench } = await import("./runtime");
  const store = mockStoreState.state;
  const released = vi.fn();
  const request = vi.fn(async (_key: string, _options: unknown, grant: (v: object) => Promise<void>) => {
    store.access = "view";
    await grant({});
    released();
  });
  vi.stubGlobal("navigator", { locks: { request } });
  try {
    const { state } = workbench("demo");
    await expect(state.claimWriter!("draft")).rejects.toThrow("Workspace changed");
    await expect(state.claimWriter!("draft")).rejects.toThrow("Workspace changed");
    expect(request).toHaveBeenCalledTimes(1);
    expect(released).toHaveBeenCalledTimes(1);
  } finally {
    store.access = "control";
    vi.unstubAllGlobals();
  }
});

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
  const refs = [{ workspaceId: "w", key: "demo.current", value: structuredClone(data) }];
  expect(() => host.capture(f, [{ ...refs[0], value: { path: "first" } }])).toThrow();
  expect(host.capture(f)).toBeUndefined();
  const snap = host.capture(f, refs);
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
  expect(() => host.capture({ ...f, readOnly: true }, refs)).toThrow();
  data.path = "a".repeat(17000);
  expect(() => host.capture(f, refs)).toThrow();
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

it("P1-27: rejects unsupported conversation history import with zero thread.create RPC calls", async () => {
  const { workbench } = await import("./runtime");
  mockStoreState.state.worktrees[0] = {
    ...mockStoreState.state.worktrees[0],
    capabilities: ["files", "git", "terminal", "chat", "context"],
  };
  mockStoreState.state.transport.call.mockResolvedValue({
    thread: { id: "th_empty_bug" },
  });

  const api = workbench("demo");
  await expect(
    api.importConversation?.("Imported Conversation", [
      { role: "user", text: "What was Q3 revenue?" },
      { role: "assistant", text: "Q3 revenue was 88." },
    ]),
  ).rejects.toThrow(/structured conversation history import/i);

  const threadCreateCalls = mockStoreState.state.transport.call.mock.calls.filter(
    ([method]) => method === "thread.create",
  );
  expect(threadCreateCalls).toHaveLength(0);
  expect(mockStoreState.state.transport.call).not.toHaveBeenCalled();
  expect(mockStoreState.state.refreshAll).not.toHaveBeenCalled();
  expect(mockStoreState.state.selectThread).not.toHaveBeenCalled();
});

it("P1-27: rejects empty conversation history with zero RPC calls", async () => {
  const { workbench } = await import("./runtime");
  mockStoreState.state.worktrees[0] = {
    ...mockStoreState.state.worktrees[0],
    capabilities: ["files", "chat", "structuredHistoryImport"],
  };
  const api = workbench("demo");
  await expect(api.importConversation?.("Empty", [])).rejects.toThrow(/non-empty/i);
  expect(mockStoreState.state.transport.call).not.toHaveBeenCalled();
});

it("P1-27: verifies imported event count and order on hosts advertising structured history import", async () => {
  const { workbench } = await import("./runtime");
  mockStoreState.state.worktrees[0] = {
    ...mockStoreState.state.worktrees[0],
    capabilities: ["files", "chat", "structuredHistoryImport"],
  };
  const history = [
    { role: "user" as const, text: "First question" },
    { role: "assistant" as const, text: "First answer" },
    { role: "user" as const, text: "Follow-up" },
    { role: "assistant" as const, text: "Final answer" },
  ];

  mockStoreState.state.transport.call.mockImplementation(async (method: string) => {
    if (method === "thread.import") {
      return { thread: { id: "th_imported_ok" } };
    }
    if (method === "thread.events") {
      return {
        events: [
          { id: "e1", eventId: 10, threadId: "th_imported_ok", turn: 1, kind: "user_message", timestamp: "2026-01-01T00:00:00Z", payload: { text: "First question" } },
          { id: "e2", eventId: 11, threadId: "th_imported_ok", turn: 1, kind: "assistant_message", timestamp: "2026-01-01T00:00:00Z", payload: { text: "First answer" } },
          { id: "e3", eventId: 12, threadId: "th_imported_ok", turn: 2, kind: "user_message", timestamp: "2026-01-01T00:00:00Z", payload: { text: "Follow-up" } },
          { id: "e4", eventId: 13, threadId: "th_imported_ok", turn: 2, kind: "assistant_message", timestamp: "2026-01-01T00:00:00Z", payload: { text: "Final answer" } },
        ],
      };
    }
    throw new Error(`unexpected RPC: ${method}`);
  });

  const api = workbench("demo");
  await api.importConversation?.("Generic Imported Chat", history);

  expect(mockStoreState.state.transport.call.mock.calls.map(([m]) => m)).toEqual([
    "thread.import",
    "thread.events",
  ]);
  expect(mockStoreState.state.refreshAll).toHaveBeenCalledOnce();
  expect(mockStoreState.state.selectThread).toHaveBeenCalledWith("th_imported_ok");
});

it("P1-27: fails closed when host-side import persists empty, truncated, or reordered events", async () => {
  const { workbench } = await import("./runtime");
  mockStoreState.state.worktrees[0] = {
    ...mockStoreState.state.worktrees[0],
    capabilities: ["files", "chat", "structuredHistoryImport"],
  };
  const history = [
    { role: "user" as const, text: "Prompt A" },
    { role: "assistant" as const, text: "Reply A" },
  ];

  // Case 1: Host silently dropped messages and left an empty thread
  mockStoreState.state.transport.call.mockImplementation(async (method: string) => {
    if (method === "thread.import") return { thread: { id: "th_broken_empty" } };
    if (method === "thread.events") return { events: [] };
    throw new Error(`unexpected RPC: ${method}`);
  });
  await expect(workbench("demo").importConversation?.("Broken Empty", history)).rejects.toThrow(
    /expected 2 persisted message events, got 0/i,
  );
  expect(mockStoreState.state.selectThread).not.toHaveBeenCalled();

  // Case 2: Host returned scrambled/reordered messages
  mockStoreState.state.transport.call.mockReset();
  mockStoreState.state.transport.call.mockImplementation(async (method: string) => {
    if (method === "thread.import") return { thread: { id: "th_broken_order" } };
    if (method === "thread.events") {
      return {
        events: [
          { id: "e1", eventId: 2, threadId: "th_broken_order", turn: 1, kind: "assistant_message", timestamp: "2026-01-01T00:00:00Z", payload: { text: "Reply A" } },
          { id: "e2", eventId: 1, threadId: "th_broken_order", turn: 1, kind: "user_message", timestamp: "2026-01-01T00:00:00Z", payload: { text: "Prompt A" } },
        ],
      };
    }
    throw new Error(`unexpected RPC: ${method}`);
  });
  await expect(workbench("demo").importConversation?.("Broken Order", history)).rejects.toThrow(
    /verification failed/i,
  );
  expect(mockStoreState.state.selectThread).not.toHaveBeenCalled();

  // Case 3: Invalid incomplete conversation rejected before any RPC
  mockStoreState.state.transport.call.mockReset();
  await expect(
    workbench("demo").importConversation?.("Incomplete", [{ role: "user", text: "Unanswered" }]),
  ).rejects.toThrow(/completed conversation/i);
  expect(mockStoreState.state.transport.call).not.toHaveBeenCalled();
});

it("P1-28: ExtensionHost.capture invokes ONLY explicitly referenced context providers", async () => {
  const { ExtensionHost } = await import("@prism-rover/extension-host");
  const { apiVersion } = await import("@prism-rover/extension-api");
  const extHost = new ExtensionHost("desktop");
  const ambientSpy = vi.fn(() => ({ secret: "should-never-leak" }));
  const chartSpy = vi.fn((_frame, refs) => ({ selected: refs }));

  extHost.register({
    manifest: {
      id: "acme.analytics",
      name: "Acme Analytics",
      version: "1.0.0",
      engines: { rover: `^${apiVersion}` },
      activationEvents: ["onStartup"],
    },
    activate(ctx) {
      ctx.context.register("acme.analytics.ambient", ambientSpy);
      ctx.context.register("acme.analytics.chart", chartSpy);
    },
  });
  extHost.activate("acme.analytics");

  const frame = {
    workspace: {
      id: "wt_1",
      name: "main",
      root: "/tmp/wt_1",
      projectId: "repo_1",
      hostId: "local",
      remote: false,
      kind: "git" as const,
      capabilities: ["chat" as const],
    },
    threadId: "th_1",
    language: "en" as const,
    surface: "desktop" as const,
    readOnly: false,
  };

  // 1. With NO explicit references -> ZERO providers invoked!
  expect(extHost.capture(frame, [])).toBeUndefined();
  expect(ambientSpy).not.toHaveBeenCalled();
  expect(chartSpy).not.toHaveBeenCalled();

  // 2. With explicit reference to `chart` ONLY -> `chart` invoked once, `ambient` STILL 0 times!
  const captured = extHost.capture(frame, [
    { workspaceId: "wt_1", key: "acme.analytics.chart", value: { id: "c1" } },
  ]);
  expect(chartSpy).toHaveBeenCalledTimes(1);
  expect(ambientSpy).not.toHaveBeenCalled();
  expect(captured?.values).toEqual({
    "acme.analytics.chart": { selected: [{ id: "c1" }] },
  });
});

it("P1-28: rejects added fields, reordered selections, changed recipients and mutations by a selected context provider", () => {
  const host = new ExtensionHost("desktop");
  const ambient = vi.fn();
  let operation = "";
  host.register({
    ...example,
    activate(ctx) {
      ctx.context.register("demo.ambient", ambient);
      ctx.context.register("demo.scoped", (frame, values) => {
        const [first, second] = values;
        if (operation === "append") return { references: [...values, { id: "other" }] };
        if (operation === "reorder") return { references: [second, first] };
        if (operation === "alias") return { references: values, extra: "NOT_SELECTED" };
        if (operation === "mutate") first.id = "substitution";
        if (operation === "recipient") frame.threadId = "other";
        return { references: values };
      });
    },
  });
  host.fire("onStartup");
  const frame = { workspace: { id: "w" }, threadId: "origin" } as Frame;
  const refs = ["a", "b"].map(id => ({ workspaceId: "w", key: "demo.scoped", value: { id } }));
  for (operation of ["append", "reorder", "alias", "mutate"]) {
    expect(() => host.capture(frame, refs), operation).toThrow();
    expect(refs[0].value.id).toBe("a");
  }
  operation = "recipient";
  expect(host.capture(frame, refs)).toMatchObject({
    workspaceId: "w", threadId: "origin",
    values: { "demo.scoped": { references: [{ id: "a" }, { id: "b" }] } },
  });
  expect(frame.threadId).toBe("origin");
  expect(ambient).not.toHaveBeenCalled();
});
