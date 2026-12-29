import { afterEach, expect, it, vi } from "vitest";
import { capturePairingToken, requirePreviewEndpoint, scrubSecrets, WsRoverTransport } from "../src/transport/ws";
import { LiveRoverTransport } from "../src/transport/live";
import { PROTOCOL_VERSION } from "@prism-rover/protocol";

const vault = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), delete: vi.fn() }));
const nativeApi = vi.hoisted(() => ({
  connectNode: vi.fn(),
  closeSshGateway: vi.fn(async()=>{}),
  pinHostFingerprint: vi.fn(),
  disconnectNode: vi.fn(),
  listPinnedHosts: vi.fn(async () => ({})),
  listenRpcEvents: vi.fn(async () => () => {}),
  listenDisconnect: vi.fn(async () => () => {}),
  rpcCall: vi.fn(),
  localEngineStatus: vi.fn(),
  stageEngineUpgrade: vi.fn(async () => {}),
}));
const mockPlatform = vi.hoisted(() => ({
  kind: "dev" as "dev" | "tauri",
  isMobileOS: false,
  secureStore: vault,
  native: nativeApi,
}));
vi.mock("@/platform", () => ({ platform: mockPlatform }));

afterEach(() => {
  mockPlatform.kind = "dev";
  mockPlatform.isMobileOS = false;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vault.get.mockReset();
  vault.set.mockReset();
  vault.delete.mockReset();
  nativeApi.connectNode.mockReset();
  nativeApi.pinHostFingerprint.mockReset();
  nativeApi.disconnectNode.mockReset();
  nativeApi.listPinnedHosts.mockReset().mockResolvedValue({});
  nativeApi.listenRpcEvents.mockReset().mockResolvedValue(() => {});
  nativeApi.listenDisconnect.mockReset().mockResolvedValue(() => {});
  nativeApi.rpcCall.mockReset();
});

it("removes pairing parameters from history even if saving fails and scrubs secrets from errors", async () => {
  const replaceState = vi.fn();
  const secret = "loopback-secret-token-xyz";
  vi.stubGlobal("window", {
    location: new URL(
      `http://localhost/test?other=1&token=${secret}#workspace`,
    ),
    history: { replaceState },
  });
  vault.set.mockRejectedValueOnce(Error(`Storage unavailable for ${secret}`));
  let caught: unknown;
  try {
    await capturePairingToken();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toContain("Storage unavailable");
  expect((caught as Error).message).not.toContain(secret);
  expect(replaceState).toHaveBeenCalledWith(
    null,
    "",
    "/test?other=1#workspace",
  );
});

it("never redirects an offline primary or a removed route to another open host", async () => {
  const ws = new WsRoverTransport("http://localhost");
  const { conns, routes } = ws as unknown as {
    conns: Map<string, unknown>;
    routes: Map<string, string>;
  };
  const remote = vi.fn();
  conns.set("primary", { state: { phase: "idle" }, call: vi.fn().mockRejectedValue(Error("offline")) });
  conns.set("other", { state: { phase: "open" }, call: remote });
  await expect(ws.call("repo.list", {})).rejects.toThrow();
  expect(remote).not.toHaveBeenCalled();
  const primary = vi.fn();
  conns.set("primary", { state: { phase: "open" }, call: primary });
  routes.set("old-thread", "removed");
  await expect(ws.call("thread.get", { threadId: "old-thread" })).rejects.toThrow("unavailable");
  expect(primary).not.toHaveBeenCalled();
});

it("keeps telemetry separate from reconnects and survives a full store after log reset", async () => {
  const base = new URL("http://localhost");
  vi.stubGlobal("location", base);
  vi.stubGlobal("window", {
    location: base,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal("document", {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => (key.includes("lastEventId") ? "500" : null),
    setItem: () => {
      throw Error("Quota");
    },
  });
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    onopen = () => {};
    onmessage = (_e: { data: string }) => {};
    close() {}
    constructor() {
      sockets.push(this);
    }
    message(data: object) {
      this.onmessage({ data: JSON.stringify({ jsonrpc: "2.0", ...data }) });
    }
    send(raw: string) {
      const { id, method } = JSON.parse(raw);
      if (method === "sync.hello")
        this.message({
          id,
          result: {
            node: {
              id: "local",
              capabilities: {},
              protocolVersion: PROTOCOL_VERSION,
            },
            missedEvents: [],
            truncated: false,
            latestEventId: 5,
          },
        });
      else this.message({ id, result: {} });
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  const ws = new WsRoverTransport();
  const opened = vi.fn(),
    updates = vi.fn(),
    output = vi.fn();
  ws.onState((s) => {
    if (s.phase === "open") opened();
  });
  ws.onNodes(updates);
  ws.on("pty.output", output);
  try {
    await ws.connect();
    sockets[0].onopen();
    await vi.waitFor(() => expect(ws.getState().phase).toBe("open"));
    await ws.connect();
    expect(sockets).toHaveLength(1);
    const before = updates.mock.calls.length;
    sockets[0].message({
      method: "node.telemetry",
      params: { telemetry: {} },
      eventId: 6,
    });
    for (const eventId of [7, 7, 8])
      sockets[0].message({
        method: "pty.output",
        params: { sessionId: "one" },
        eventId,
      });
    expect(output).toHaveBeenCalledTimes(2);
    expect(updates).toHaveBeenCalledTimes(before + 1);
    expect(opened).toHaveBeenCalledTimes(1);
  } finally {
    ws.disconnect();
  }
});

// ============================================================================
// P1-61: URL-token restrictions, Tauri isolation, loopback strip, secret scrubbing
// ============================================================================

it("P1-61: loopback browser E2E mode captures token and strips ?token= from URL history immediately", async () => {
  const replaceState = vi.fn();
  const tok = "e2e-loopback-once-token";
  vi.stubGlobal("window", {
    location: new URL(`http://127.0.0.1:4173/work?keep=yes&token=${tok}#tab`),
    history: { replaceState },
  });
  vault.set.mockResolvedValueOnce(undefined);
  await expect(capturePairingToken()).resolves.toBe(true);
  expect(replaceState).toHaveBeenCalledWith(null, "", "/work?keep=yes#tab");
  expect(vault.set).toHaveBeenCalledWith("token.primary", JSON.stringify({ url:"ws://127.0.0.1:4173/ws", token:tok }));
});

it("P1-61: non-loopback URL token is rejected, stripped from history, never persisted, and never echoed", async () => {
  const replaceState = vi.fn();
  const secret = "tok-non-loopback-secret-999";
  vi.stubGlobal("window", {
    location: new URL(`https://remote.example.com/app?keep=1&token=${secret}#sec`),
    history: { replaceState },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal("document", {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  const wsCtor = vi.fn();
  vi.stubGlobal("WebSocket", wsCtor);

  let errMsg = "";
  try {
    await capturePairingToken();
  } catch (e) {
    errMsg = (e as Error).message;
  }
  expect(errMsg).toMatch(/loopback/i);
  expect(errMsg).not.toContain(secret);
  expect(replaceState).toHaveBeenCalledWith(null, "", "/app?keep=1#sec");
  expect(vault.set).not.toHaveBeenCalled();

  const ws = new WsRoverTransport("http://127.0.0.1:7420");
  await expect(
    ws.connect({ url: "https://remote.example.com:7420", token: secret }),
  ).rejects.toThrow(/loopback/i);
  await expect(
    ws.addNode({ kind: "tailscale", name: "remote", url: `https://remote.example.com:7420?token=${secret}`, token: secret }),
  ).rejects.toThrow(/loopback/i);
  expect(wsCtor).not.toHaveBeenCalled();
});

it("P1-61: Tauri native mode refuses URL-token fallback and keeps credentials strictly in native transport", async () => {
  mockPlatform.kind = "tauri";
  const replaceState = vi.fn();
  const secret = "native-only-secret-abc";
  vi.stubGlobal("window", {
    location: new URL(`tauri://localhost/?token=${secret}`),
    history: { replaceState },
  });
  const wsCtor = vi.fn();
  vi.stubGlobal("WebSocket", wsCtor);

  // capturePairingToken strips history and refuses to persist URL token in Tauri mode.
  await expect(capturePairingToken()).resolves.toBe(false);
  expect(replaceState).toHaveBeenCalledWith(null, "", "/");
  expect(vault.set).not.toHaveBeenCalled();

  // Direct browser WsRoverTransport refuses to operate in Tauri runtime.
  const ws = new WsRoverTransport("http://127.0.0.1:7420");
  await expect(ws.connect({ url: "http://127.0.0.1:7420", token: secret })).rejects.toThrow(/Tauri/i);
  expect(wsCtor).not.toHaveBeenCalled();

  // LiveRoverTransport rejects URLs with ?token= and scrubs secrets from any native error.
  const live = new LiveRoverTransport();
  await expect(
    live.addNode({
      name: "remote",
      kind: "tailscale",
      url: `wss://host.example:7420/ws?token=${secret}`,
      pinnedFingerprint: "AA".repeat(32),
      token: secret,
    }),
  ).rejects.toThrow(/forbidden/i);
  expect(nativeApi.connectNode).not.toHaveBeenCalled();

  nativeApi.connectNode.mockRejectedValueOnce(new Error(`dial failed with Bearer ${secret} and ?token=${secret}`));
  let nativeErr = "";
  try {
    await live.addNode({
      name: "remote",
      kind: "tailscale",
      url: "wss://host.example:7420/ws",
      pinnedFingerprint: "AA".repeat(32),
      token: secret,
    });
  } catch (e) {
    nativeErr = (e as Error).message;
  }
  expect(nativeErr).toContain("[REDACTED]");
  expect(nativeErr).not.toContain(secret);
  expect(wsCtor).not.toHaveBeenCalled();
});

it("P1-61: browser IPC loss or a stale remote entry cannot start a loopback preview",()=>{
  vi.stubGlobal("window",{location:new URL("tauri://localhost")});
  expect(()=>requirePreviewEndpoint("http://127.0.0.1:1234")).toThrow(/loopback/i);
  vi.stubGlobal("window",{location:new URL("https://tauri.localhost")});
  expect(()=>requirePreviewEndpoint("http://127.0.0.1:1234")).toThrow(/loopback/i);
  vi.stubGlobal("window",{location:new URL("http://127.0.0.1:1235")});
  for(const url of ["file://localhost/","https://remote.invalid","ws://a:b@127.0.0.1", "ws://127.0.0.1/ws?Token=bad"])
    expect(()=>requirePreviewEndpoint(url)).toThrow(/loopback/i);
  expect(()=>requirePreviewEndpoint("http://127.0.0.1:1234")).not.toThrow();
  expect(scrubSecrets("bad rover-auth.encoded_Value-X")).toEqual("bad [REDACTED]");
});

it("P1-61: scrubSecrets redacts raw, URL-encoded, query-param, and Bearer tokens", () => {
  const token = "s3cr3t/tok+en=42";
  const raw = `failed http://127.0.0.1/ws?token=${encodeURIComponent(token)} Authorization: Bearer ${token} raw=${token}`;
  const cleaned = scrubSecrets(raw, [token]);
  expect(cleaned).not.toContain(token);
  expect(cleaned).not.toContain(encodeURIComponent(token));
  expect(cleaned).toContain("[REDACTED]");
});

// ============================================================================
// P1-59: Filtered private events, scannedThrough, bounded replay, authEpoch, connectionEpoch
// ============================================================================

it("P1-59: skips filtered private events in live push and replay using scannedThrough without false gap reconnect loops", async () => {
  mockPlatform.kind = "tauri";
  vi.stubGlobal("window", { location: new URL("http://localhost") });
  let pushListener!: (ev: { nodeId: string; method: string; params: unknown; eventId?: number }) => void;
  let disconnectListener!: (handle: string) => void;
  nativeApi.listenRpcEvents.mockImplementation(async (cb) => {
    pushListener = cb;
    return () => {};
  });
  nativeApi.listenDisconnect.mockImplementation(async (cb) => {
    disconnectListener = cb;
    return () => {};
  });

  const live = new LiveRoverTransport();
  const received: number[] = [];
  const resyncCalls = vi.fn();
  live.on("thread.event", (_p, meta) => {
    if (meta.eventId) received.push(meta.eventId);
  });
  live.onResync(resyncCalls);

  // Initial connect at cursor 100, authEpoch 1.
  nativeApi.rpcCall
    .mockResolvedValueOnce(peerInfo("hostA"))
    .mockResolvedValueOnce({
      node: { id: "hostA", protocolVersion: PROTOCOL_VERSION },
      latestEventId: 100,
      missedEvents: [],
      truncated: false,
      scannedThrough: 100,
      authEpoch: 1,
      oldestEventId: 1,
      snapshotRequired: false,
    });
  await live.addNode({
    name: "hostA",
    kind: "tailscale",
    expectedHost: "hostA",
    url: "wss://host-a.example/ws",
    pinnedFingerprint: "AA".repeat(32),
  });
  const handle1 = nativeApi.connectNode.mock.calls[0][0].nodeId;

  // Live pushes arrive with private event 102 filtered out by server -> [101, 103].
  pushListener({ nodeId: handle1, method: "thread.event", params: { msg: "pub-101" }, eventId: 101 });
  pushListener({ nodeId: handle1, method: "thread.event", params: { msg: "pub-103" }, eventId: 103 });
  expect(received).toEqual([101, 103]);
  // MUST NOT have triggered a false gap disconnect or resync!
  expect(nativeApi.disconnectNode).not.toHaveBeenCalled();
  expect(resyncCalls).not.toHaveBeenCalled();

  // Simulate disconnect and reconnect where events 104 (private), 105 (public), 106 (private), 107 (public), 108 (private tail) occurred.
  disconnectListener(handle1);
  nativeApi.rpcCall
    .mockResolvedValueOnce(peerInfo("hostA"))
    .mockResolvedValueOnce({
      node: { id: "hostA", protocolVersion: PROTOCOL_VERSION },
      latestEventId: 108,
      missedEvents: [
        { eventId: 105, stream: "thread:t1", method: "thread.event", payload: { msg: "pub-105" }, createdAt: "" },
        { eventId: 107, stream: "thread:t1", method: "thread.event", payload: { msg: "pub-107" }, createdAt: "" },
      ],
      truncated: false,
      scannedThrough: 108,
      authEpoch: 1,
      oldestEventId: 1,
      snapshotRequired: false,
    });
  await live.addNode({
    name: "hostA",
    kind: "tailscale",
    expectedHost: "hostA",
    url: "wss://host-a.example/ws",
    pinnedFingerprint: "AA".repeat(32),
  });
  // Verify sync.hello sent cursor 103 (not stuck at 101).
  expect(nativeApi.rpcCall.mock.calls[3][1]).toBe("sync.hello");
  expect(nativeApi.rpcCall.mock.calls[3][2].lastEventId).toBe(103);
  expect(received).toEqual([101, 103, 105, 107]);
  const state = live.getState();
  expect(state.phase).toBe("open");
  if (state.phase === "open") {
    expect(state.recovery?.gap).toBe(false);
    expect(state.recovery?.scannedThrough).toBe(108);
  }
  expect(resyncCalls).not.toHaveBeenCalled();
  live.disconnect();
});

it("P1-59: paginates >500 events across all-private pages, falls back to snapshot past 5000 budget, and rebuilds on authEpoch change", async () => {
  mockPlatform.kind = "tauri";
  vi.stubGlobal("window", { location: new URL("http://localhost") });
  let pushListener!: (ev: { nodeId: string; method: string; params: unknown; eventId?: number }) => void;
  nativeApi.listenRpcEvents.mockImplementation(async (cb) => {
    pushListener = cb;
    return () => {};
  });

  const live = new LiveRoverTransport();
  const needsYouSnapshots: string[] = [];
  const resyncHosts: string[] = [];
  live.onResync((nodeId) => {
    resyncHosts.push(nodeId);
    // Simulate authorized refreshAll fetching pending Needs You items.
    needsYouSnapshots.push(`refreshed:${nodeId}`);
  });
  const seenIds: number[] = [];
  live.on("needsYou.updated", (_p, meta) => {
    if (meta.eventId) seenIds.push(meta.eventId);
  });

  // 1. Connect initially at cursor 100, authEpoch 1.
  nativeApi.rpcCall
    .mockResolvedValueOnce(peerInfo("hostB"))
    .mockResolvedValueOnce({
      node: { id: "hostB", protocolVersion: PROTOCOL_VERSION },
      latestEventId: 100,
      missedEvents: [],
      truncated: false,
      scannedThrough: 100,
      authEpoch: 1,
      oldestEventId: 1,
      snapshotRequired: false,
    });
  await live.addNode({
    name: "hostB",
    kind: "tailscale",
    expectedHost: "hostB",
    url: "wss://host-b.example/ws",
    pinnedFingerprint: "BB".repeat(32),
  });

  // 2. Reconnect after >500 events where page 1 is all-private (events: [], scannedThrough: 600)
  //    and page 2 has visible Needs You event 1150 (scannedThrough: 1150, hasMore: false).
  nativeApi.rpcCall
    .mockResolvedValueOnce(peerInfo("hostB"))
    .mockResolvedValueOnce({
      node: { id: "hostB", protocolVersion: PROTOCOL_VERSION },
      latestEventId: 1150,
      missedEvents: [],
      truncated: true,
      scannedThrough: 600,
      authEpoch: 1,
      oldestEventId: 1,
      snapshotRequired: false,
    })
    .mockResolvedValueOnce({
      events: [{ eventId: 1150, stream: "needs_you", method: "needsYou.updated", payload: { items: [{ id: "ny_1" }] }, createdAt: "" }],
      latestEventId: 1150,
      hasMore: false,
      scannedThrough: 1150,
      authEpoch: 1,
      oldestEventId: 1,
      snapshotRequired: false,
    });
  await live.addNode({
    name: "hostB",
    kind: "tailscale",
    expectedHost: "hostB",
    url: "wss://host-b.example/ws",
    pinnedFingerprint: "BB".repeat(32),
  });
  expect(seenIds).toEqual([1150]);
  expect(resyncHosts).toEqual([]);

  // 3. Reconnect after >5000 events (500 from sync.hello + 9 replay pages = 5000 events with hasMore: true)
  //    must bound pagination cleanly at budget and trigger authorized snapshot rebuild without looping forever.
  nativeApi.rpcCall.mockResolvedValueOnce(peerInfo("hostB"));
  nativeApi.rpcCall.mockResolvedValueOnce({
    node: { id: "hostB", protocolVersion: PROTOCOL_VERSION },
    latestEventId: 7500,
    missedEvents: Array.from({ length: 500 }, (_, i) => ({
      eventId: 1151 + i,
      stream: "thread:t1",
      method: "thread.event",
      payload: {},
      createdAt: "",
    })),
    truncated: true,
    scannedThrough: 1650,
    authEpoch: 1,
    oldestEventId: 1,
    snapshotRequired: false,
  });
  for (let p = 0; p < 9; p++) {
    const start = 1651 + p * 500;
    nativeApi.rpcCall.mockResolvedValueOnce({
      events: Array.from({ length: 500 }, (_, i) => ({
        eventId: start + i,
        stream: "thread:t1",
        method: "thread.event",
        payload: {},
        createdAt: "",
      })),
      latestEventId: 7500,
      hasMore: true,
      scannedThrough: start + 499,
      authEpoch: 1,
      oldestEventId: 1,
      snapshotRequired: false,
    });
  }
  await live.addNode({
    name: "hostB",
    kind: "tailscale",
    expectedHost: "hostB",
    url: "wss://host-b.example/ws",
    pinnedFingerprint: "BB".repeat(32),
  });
  expect(resyncHosts).toEqual(["hostB"]);
  expect(needsYouSnapshots).toEqual(["refreshed:hostB"]);
  const stAfterBudget = live.getState();
  expect(stAfterBudget.phase).toBe("open");
  if (stAfterBudget.phase === "open") {
    expect(stAfterBudget.recovery?.gap).toBe(true);
    expect(stAfterBudget.recovery?.snapshotRequired).toBe(true);
  }

  // 4. authEpoch change on reconnect (1 -> 2) triggers authorized snapshot rebuild.
  nativeApi.rpcCall
    .mockResolvedValueOnce(peerInfo("hostB"))
    .mockResolvedValueOnce({
      node: { id: "hostB", protocolVersion: PROTOCOL_VERSION },
      latestEventId: 7502,
      missedEvents: [{ eventId: 7502, stream: "needs_you", method: "needsYou.updated", payload: {}, createdAt: "" }],
      truncated: false,
      scannedThrough: 7502,
      authEpoch: 2,
      oldestEventId: 1,
      snapshotRequired: false,
    });
  await live.addNode({
    name: "hostB",
    kind: "tailscale",
    expectedHost: "hostB",
    url: "wss://host-b.example/ws",
    pinnedFingerprint: "BB".repeat(32),
  });
  expect(resyncHosts).toEqual(["hostB", "hostB"]);
  expect(seenIds).toEqual([1150]); // Delta skipped because authEpoch changed -> snapshot rebuild owns state!

  // 5. Mid-session device.accessChanged bumping authEpoch (2 -> 3) triggers resync immediately.
  const latestHandle = nativeApi.connectNode.mock.calls.at(-1)?.[0].nodeId;
  pushListener({ nodeId: latestHandle, method: "device.accessChanged", params: { access: "view", authEpoch: 3 } });
  expect(resyncHosts).toEqual(["hostB", "hostB", "hostB"]);

  live.disconnect();
});

it("P1-59: drops stale push events and stale RPC responses from old connectionEpoch", async () => {
  mockPlatform.kind = "tauri";
  vi.stubGlobal("window", { location: new URL("http://localhost") });
  let pushListener!: (ev: { nodeId: string; method: string; params: unknown; eventId?: number }) => void;
  nativeApi.listenRpcEvents.mockImplementation(async (cb) => {
    pushListener = cb;
    return () => {};
  });

  const live = new LiveRoverTransport();
  const seen: number[] = [];
  live.on("thread.event", (_p, meta) => {
    if (meta.eventId) seen.push(meta.eventId);
  });

  // Epoch 1 connect
  nativeApi.rpcCall
    .mockResolvedValueOnce(peerInfo("hostC"))
    .mockResolvedValueOnce({
      node: { id: "hostC", protocolVersion: PROTOCOL_VERSION },
      latestEventId: 10,
      missedEvents: [],
      truncated: false,
      scannedThrough: 10,
      authEpoch: 1,
      oldestEventId: 1,
      snapshotRequired: false,
    });
  await live.addNode({
    name: "hostC",
    kind: "tailscale",
    expectedHost: "hostC",
    url: "wss://host-c.example/ws",
    pinnedFingerprint: "CC".repeat(32),
  });
  const handleEpoch1 = nativeApi.connectNode.mock.calls[0][0].nodeId;

  // Start an in-flight RPC on epoch 1 that resolves AFTER epoch 2 replaces the connection.
  let resolveStaleRpc!: (v: unknown) => void;
  nativeApi.rpcCall.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveStaleRpc = resolve;
      }),
  );
  const inflightEpoch1 = live.call("repo.list", undefined, { nodeId: "hostC" });

  // Epoch 2 connect replaces handleEpoch1
  nativeApi.rpcCall
    .mockResolvedValueOnce(peerInfo("hostC"))
    .mockResolvedValueOnce({
      node: { id: "hostC", protocolVersion: PROTOCOL_VERSION },
      latestEventId: 12,
      missedEvents: [
        { eventId: 11, stream: "thread:t1", method: "thread.event", payload: {}, createdAt: "" },
        { eventId: 12, stream: "thread:t1", method: "thread.event", payload: {}, createdAt: "" },
      ],
      truncated: false,
      scannedThrough: 12,
      authEpoch: 1,
      oldestEventId: 1,
      snapshotRequired: false,
    });
  await live.addNode({
    name: "hostC",
    kind: "tailscale",
    expectedHost: "hostC",
    url: "wss://host-c.example/ws",
    pinnedFingerprint: "CC".repeat(32),
  });
  const handleEpoch2 = nativeApi.connectNode.mock.calls[1][0].nodeId;

  // Resolve stale epoch 1 RPC -> MUST reject as stale epoch!
  resolveStaleRpc({ repositories: [{ id: "stale" }] });
  await expect(inflightEpoch1).rejects.toThrow(/epoch/i);

  // Late push event arriving on old handleEpoch1 with high eventId 999 -> MUST be dropped!
  pushListener({ nodeId: handleEpoch1, method: "thread.event", params: { stale: true }, eventId: 999 });
  // Valid push event on handleEpoch2 with eventId 13 -> MUST still be accepted (cursor was NOT corrupted to 999)!
  pushListener({ nodeId: handleEpoch2, method: "thread.event", params: { fresh: true }, eventId: 13 });
  expect(seen).toEqual([11, 12, 13]);

  live.disconnect();
});

it("P1-59 (WsRoverTransport): handles filtered private live/replay events with scannedThrough without gap-closing socket", async () => {
  const base = new URL("http://127.0.0.1:4173");
  vi.stubGlobal("location", base);
  vi.stubGlobal("window", {
    location: base,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal("document", {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  const storage = new Map<string, string>([["prismrover.lastEventId.primary", "100"]]);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storage.set(k, v);
    },
  });
  const sockets: MockWs[] = [];
  const closeCalls: Array<{ code?: number; reason?: string }> = [];
  class MockWs {
    static OPEN = 1;
    readyState = 1;
    onopen = () => {};
    onmessage = (_e: { data: string }) => {};
    onclose = (_e: { code: number; reason: string }) => {};
    close(code?: number, reason?: string) {
      closeCalls.push({ code, reason });
    }
    constructor(public readonly url: string) {
      sockets.push(this);
    }
    message(data: object) {
      this.onmessage({ data: JSON.stringify({ jsonrpc: "2.0", ...data }) });
    }
    send(raw: string) {
      const { id, method } = JSON.parse(raw);
      if (method === "sync.hello") {
        this.message({
          id,
          result: {
            node: { id: "local", capabilities: {}, protocolVersion: PROTOCOL_VERSION },
            latestEventId: 103,
            missedEvents: [
              { eventId: 101, stream: "thread:t1", method: "thread.event", payload: { msg: "pub-101" }, createdAt: "" },
              { eventId: 103, stream: "thread:t1", method: "thread.event", payload: { msg: "pub-103" }, createdAt: "" },
            ],
            truncated: false,
            scannedThrough: 103,
            authEpoch: 1,
            oldestEventId: 1,
            snapshotRequired: false,
          },
        });
      } else {
        this.message({ id, result: {} });
      }
    }
  }
  vi.stubGlobal("WebSocket", MockWs);
  const ws = new WsRoverTransport("http://127.0.0.1:7420");
  const received: number[] = [];
  const resync = vi.fn();
  const handlerErrors = vi.spyOn(console, "error");
  ws.on("thread.event", (_p, meta) => {
    if (meta.eventId) received.push(meta.eventId);
  });
  ws.onResync(resync);
  try {
    await ws.connect();
    sockets[0].onopen();
    await vi.waitFor(() => expect(ws.getState().phase).toBe("open"));
    // Each CJK character costs three UTF-8 bytes. Reject before the daemon closes its 2 MiB socket.
    await expect(ws.call("thread.prompt", {threadId:"th-ok",text:"字".repeat(710_000)}))
      .rejects.toThrow("2 MiB");
    expect(ws.getState().phase).toBe("open");
    // Private event 104 filtered out live; client receives public 105 cleanly with zero close/reconnect!
    sockets[0].message({ method: "thread.event", params: { msg: "pub-105" }, eventId: 105 });
    expect(received).toEqual([101, 103, 105]);
    expect(closeCalls).toEqual([]);
    expect(resync).not.toHaveBeenCalled();
    expect(storage.get("prismrover.lastEventId.primary")).toBe("105");
    for (const eventId of [-1, "108", Number.MAX_SAFE_INTEGER+1]) {
      sockets[0].message({method:"thread.event",params:{},eventId});
    }
    sockets[0].message({method:"__resync",params:{},eventId:110});
    expect(resync).not.toHaveBeenCalled();
    expect(received).toEqual([101,103,105]);
    expect(storage.get("prismrover.lastEventId.primary")).toBe("105");
    // Incomplete pushed envelopes must not crash the route learner or poison future routes.
    sockets[0].message({ method: "permission.requested", params: {}, eventId: 106 });
    sockets[0].message({ method: "thread.event", params: { event: { threadId: "th-ok" } }, eventId: 107 });
    expect(received).toEqual([101, 103, 105, 107]);
    expect(handlerErrors).not.toHaveBeenCalled();
  } finally {
    handlerErrors.mockRestore();
    ws.disconnect();
  }
});

it("publishes replacement links only after pin and replay finish, keeping an active link on failure", async()=>{
  mockPlatform.kind="tauri";
  vi.stubGlobal("window",{location:new URL("http://localhost")});
  let push!: (ev: {nodeId:string;method:string;params:unknown;eventId:number})=>void;
  nativeApi.listenRpcEvents.mockImplementation(async(cb)=>{push=cb;return ()=>{};});
  const live=new LiveRoverTransport();
  const req={kind:"tailscale" as const,name:"desk",expectedHost:"desk",url:"wss://example.test/ws",pinnedFingerprint:"AB".repeat(32)};
  const hello=(latest:number, ids:number[])=>({node:peerInfo(),latestEventId:latest,authEpoch:1,truncated:false,scannedThrough:latest,
    missedEvents:ids.map(eventId=>({eventId,method:"thread.event",createdAt:"",payload:{}}))});
  const pair=(latest:number,ids:number[])=>nativeApi.rpcCall.mockResolvedValueOnce(peerInfo("desk")).mockResolvedValueOnce(hello(latest,ids));
  const seen:number[]=[];
  live.on("thread.event",(_,m)=>seen.push(m.eventId!));
  pair(10,[]);
  await live.addNode(req);
  const original=nativeApi.connectNode.mock.calls[0][0].nodeId;
  const send=(eventId:number)=>push({nodeId:original,eventId,method:"thread.event",params:{}});
  pair(12,[11,12]);
  nativeApi.pinHostFingerprint.mockRejectedValueOnce(Error("vault unavailable"));
  await expect(live.addNode(req)).rejects.toThrow(/vault/);
  expect(seen).toEqual([]);
  send(11);
  nativeApi.rpcCall.mockResolvedValueOnce({repositories:[]});
  await live.call("repo.list",undefined,{nodeId:"desk"});
  expect(nativeApi.rpcCall.mock.calls.at(-1)?.[0]).toBe(original);
  pair(13,[12,13]);
  nativeApi.pinHostFingerprint.mockImplementationOnce(async()=>send(12));
  await live.addNode(req);
  expect(nativeApi.rpcCall.mock.calls.at(-1)?.[2].lastEventId).toBe(11);
  expect(seen).toEqual([11,12,13]);
  expect(nativeApi.disconnectNode).toHaveBeenCalledWith(original);
  live.disconnect();
});
it("removed or closed hosts cannot be resurrected by an in-flight handshake", async()=>{
  mockPlatform.kind="tauri";
  vi.stubGlobal("window",{location:new URL("http://localhost")});
  const live=new LiveRoverTransport();
  const req={kind:"tailscale" as const,name:"target",expectedHost:"target",url:"wss://example.test/ws",pinnedFingerprint:"AA".repeat(32)};
  for (const action of ["remove","close"]){
    let finish!:(v:unknown)=>void;
    nativeApi.rpcCall.mockImplementationOnce(()=>new Promise(r=>finish=r));
    const pending=live.addNode(req);
    await vi.waitFor(()=>expect(finish).toBeDefined());
    if(action==="remove")await live.removeNode("target");else live.disconnect();
    finish({id:"target"});
    await expect(pending).rejects.toThrow(/removed|closed|superseded/i);
    expect(live.listNodes()).toEqual([]);
    expect(nativeApi.rpcCall.mock.calls.filter(call=>call[1]==="sync.hello")).toHaveLength(0);
  }
  live.disconnect();
});

it("checks endpoint aliases and the expected device before forwarding a bearer", async () => {
  mockPlatform.kind = "tauri";
  vi.stubGlobal("window", {location:new URL("http://localhost")});
  const transport = new LiveRoverTransport();
  const older="AA".repeat(32);
  const req={kind:"tailscale" as const,name:"desk",expectedHost:"desk",url:"https://EXAMPLE.test:443/",pinnedFingerprint:"AB".repeat(32),token:"fixture"};
  for(const key of ["wss://example.test/ws","node:desk"]) {
    nativeApi.listPinnedHosts.mockResolvedValue({[key]:older});
    await expect(transport.addNode(req)).rejects.toThrow(/fingerprint/i);
  }
  expect(nativeApi.connectNode).not.toHaveBeenCalled();
  expect(nativeApi.pinHostFingerprint).not.toHaveBeenCalled();
});
it("rejects a host reporting a different identity certificate before syncing", async () => {
  mockPlatform.kind = "tauri";
  vi.stubGlobal("window", {location:new URL("http://localhost")});
  const transport = new LiveRoverTransport();
  nativeApi.rpcCall.mockResolvedValueOnce({...peerInfo(),dtlsFingerprint:"12".repeat(32)});
  await expect(transport.addNode({kind:"tailscale",name:"desk",url:"wss://host/ws",pinnedFingerprint:"AB".repeat(32)})).rejects.toThrow(/fingerprint/i);
  expect(nativeApi.rpcCall).toHaveBeenCalledTimes(1);
  expect(nativeApi.pinHostFingerprint).not.toHaveBeenCalled();
  expect(nativeApi.disconnectNode).toHaveBeenCalledOnce();
});

it("keeps an SSH gateway scoped to its device and closes it on replacement or removal",async()=>{
  mockPlatform.kind="tauri";
  vi.stubGlobal("window",{location:new URL("http://localhost")});
  const transport=new LiveRoverTransport();
  const req={kind:"tailscale" as const,name:"remote",expectedHost:"desk",url:"ssh",sshGateway:"tunnel-A",pinnedFingerprint:"AB".repeat(32)};
  await expect(transport.addNode({...req,token:"fixture"})).rejects.toThrow(/SSH gateway/);
  await expect(transport.addNode({...req,url:"wss://example.test/ws"})).rejects.toThrow(/SSH gateway/);
  expect(nativeApi.connectNode).not.toHaveBeenCalled();
  const accept=()=>nativeApi.rpcCall.mockResolvedValueOnce({...peerInfo(),dtlsFingerprint:req.pinnedFingerprint})
    .mockResolvedValueOnce(syncResult(peerInfo(),0));
  accept();
  await transport.addNode(req);
  expect(nativeApi.connectNode).toHaveBeenCalledWith(expect.objectContaining({sshGateway:"tunnel-A",wsUrl:"ssh",expectedHost:"desk",authToken:undefined}));
  expect(transport.listNodes()[0].linkKind).toBe("ssh_gateway");
  expect(vault.set).not.toHaveBeenCalled();
  accept();
  await transport.addNode({...req,sshGateway:"tunnel-B"});
  expect(nativeApi.closeSshGateway).toHaveBeenCalledWith("tunnel-A");
  await transport.removeNode("desk");
  expect(nativeApi.closeSshGateway).toHaveBeenCalledWith("tunnel-B");
  transport.disconnect();
  expect(nativeApi.closeSshGateway).toHaveBeenCalledTimes(2);
});

it("delivers native PTY and streaming events with omitted or legacy null ids without moving the replay cursor", async () => {
  mockPlatform.kind = "tauri";
  vi.stubGlobal("window", {location:new URL("http://localhost")});
  let push!: (event:unknown)=>void;
  nativeApi.listenRpcEvents.mockImplementation(async cb => {push=cb;return ()=>{};});
  const live = new LiveRoverTransport();
  const req = {kind:"tailscale" as const, name:"desk",expectedHost:"desk",url:"wss://example.test/ws",pinnedFingerprint:"AB".repeat(32)};
  nativeApi.rpcCall.mockResolvedValueOnce(peerInfo("desk")).mockResolvedValueOnce(
    syncResult());
  await live.addNode(req);
  const nodeId = nativeApi.connectNode.mock.calls[0][0].nodeId;
  const seen: unknown[]=[];
  live.on("pty.changed",({session},meta)=>seen.push([session.id,meta.eventId]));
  for (const id of [null,undefined,"bad",-1,11,11,0]) {
    push({nodeId,method:"pty.changed",params:{session:{id:"shell"}},eventId:id});
  }
  expect(seen).toEqual([["shell",undefined],["shell",undefined],["shell",11],["shell",0]]);
  live.disconnect();
});


function previewBrowser() {
  const vaultData = new Map<string, string>();
  vault.get.mockImplementation(async key => vaultData.get(key) ?? null);
  vault.set.mockImplementation(async (key, entry) => { vaultData.set(key, entry); });
  vault.delete.mockImplementation(async key => { vaultData.delete(key); });
  const events = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
  vi.stubGlobal("location", new URL("http://localhost"));
  vi.stubGlobal("window", { location, ...events });
  vi.stubGlobal("document", events);
  vi.stubGlobal("localStorage", { getItem: () => null });
  const opened: { url: string; authenticated: boolean }[] = [];
  vi.stubGlobal("WebSocket", class {
    constructor(url: string, protocols?: string[]) { opened.push({ url, authenticated: !!protocols?.length }); }
    close() { /* no I/O */ }
  });
  return { vaultData, opened };
}

it("P1-61: a dev credential cannot follow another loopback port after a partial write or two tabs switching hosts", async () => {
  const { vaultData, opened } = previewBrowser();
  const live = new LiveRoverTransport();
  try {
    await live.connect({url:"http://127.0.0.1:8001",token:"fake-local-a"});
    expect(opened).toEqual([{url:"ws://127.0.0.1:8001/ws",authenticated:true}]);
    live.disconnect();
    vaultData.set("live_primary_url","http://127.0.0.1:8002");
    await live.connect();
    expect(opened).toHaveLength(1);
    expect(live.getState().phase).toBe("unauthorized");
    expect(vaultData.has("live_primary_token")).toBe(false);
    await live.connect({url:"http://127.0.0.1:8002",token:"fake-local-b"});
    expect(opened.at(-1)).toEqual({url:"ws://127.0.0.1:8002/ws",authenticated:true});
  } finally {
    live.disconnect();
  }
});

it("P1-61: invalid persisted preview credentials stop retries without echoing their contents", async () => {
  const { vaultData, opened } = previewBrowser();
  const host = "http://127.0.0.1:8003";
  vaultData.set("live_primary_url",host);
  vaultData.set("token.primary",JSON.stringify({url:host,token:"invalid\nvalue"}));
  const live = new LiveRoverTransport();
  try {
    await live.connect();
    expect(opened).toHaveLength(0);
    expect(live.getState().phase).toBe("unauthorized");
    expect(JSON.stringify(live.getState())).not.toContain("invalid");
  } finally {
    live.disconnect();
  }
});

it("P1-61: remove all token variants from history and reject ambiguous loopback links",async()=>{
  const replaceState=vi.fn();
  vi.stubGlobal("window",{location:new URL("http://localhost/?Token=first&keep=1&token=second#tab"),history:{replaceState}});
  await expect(capturePairingToken()).rejects.toThrow(/ambiguous/i);
  expect(replaceState).toHaveBeenCalledWith(null,"","/?keep=1#tab");
  expect(vault.set).not.toHaveBeenCalled();
});


it("P1-61: disconnect cancels outstanding preview credential lookups and delayed endpoint selection",async()=>{
  const { opened } = previewBrowser();
  const live = new LiveRoverTransport();
  let select!: (url: string) => void;
  vault.get.mockReturnValueOnce(new Promise<string>((resolve)=>{select=resolve;}));
  const pending=live.connect();
  live.disconnect();
  select("http://127.0.0.1:8000");
  await pending;
  expect(opened).toHaveLength(0);
  expect(live.getState().phase).toBe("closed");
});

const nativePeer = {
  kind: "tailscale" as const,
  url: "wss://desk.test/ws",
  name: "Desk",
  pinnedFingerprint: "EF".repeat(32),
  expectedHost: "desk",
};
function peerInfo(id = "desk", protocolVersion: string = PROTOCOL_VERSION) {
  return { id, protocolVersion };
}
function syncResult(node = peerInfo(), latestEventId = 10) {
  return { node, latestEventId, missedEvents: [], truncated: false, authEpoch: 1, scannedThrough: latestEventId };
}

it.each([
  ["wrong synchronization identity",peerInfo(),peerInfo("other"),"desk"],
  ["mismatched wire version",peerInfo(),peerInfo("desk","2.0.0"),"desk"],
  ["unknown node version",peerInfo("desk","2.0.0"),peerInfo(),"desk"],
  ["conflicting handshake on a manually added address",peerInfo(),peerInfo("other"),undefined],
] as const)("keeps %s offline, including the initial connection",async(_,info,node,expectedHost)=>{
  mockPlatform.kind="tauri";
  vi.stubGlobal("window",{location:new URL("http://localhost")});
  const t = new LiveRoverTransport();
  nativeApi.rpcCall.mockResolvedValueOnce(info).mockResolvedValueOnce(syncResult(node));
  const data = vi.fn();
  t.on("thread.event",data);
  try {
    await expect(t.addNode({...nativePeer,expectedHost})).rejects.toThrow(/identity|protocol/i);
    expect(t.listNodes()).toEqual([]);
    expect(nativeApi.disconnectNode).toHaveBeenCalledOnce();
    expect(nativeApi.pinHostFingerprint).not.toHaveBeenCalled();
    expect(data).not.toHaveBeenCalled();
  } finally {t.disconnect();}
});

it("rebuilds on an out-of-order page instead of delivering half a replay and losing an earlier event",async()=>{
  mockPlatform.kind="tauri";
  vi.stubGlobal("window",{location:new URL("http://localhost")});
  const t = new LiveRoverTransport();
  const data = vi.fn();
  const refresh = vi.fn();
  t.on("thread.event",data);
  t.onResync(refresh);
  nativeApi.rpcCall.mockResolvedValueOnce(peerInfo()).mockResolvedValueOnce(syncResult())
    .mockResolvedValueOnce(peerInfo()).mockResolvedValueOnce({
      ...syncResult(peerInfo(),12),missedEvents:[12,11].map(eventId=>({eventId,method:"thread.event",payload:{}}))
    });
  try {
    await t.addNode(nativePeer);
    await t.addNode(nativePeer);
    expect(refresh).toHaveBeenCalledWith("desk");
    expect(data).not.toHaveBeenCalled();
    expect(t.getState()).toMatchObject({phase:"open",recovery:{count:0,snapshotRequired:true}});
  } finally {t.disconnect();}
});

it("does not publish an old privilege replay if access changes during native activation",async()=>{
  mockPlatform.kind="tauri";
  vi.stubGlobal("window",{location:new URL("http://localhost")});
  let push!: (event:unknown)=>void;
  nativeApi.listenRpcEvents.mockImplementation(async cb => {push=cb;return ()=>{};});
  const t = new LiveRoverTransport();
  const data = vi.fn(), permission=vi.fn(), refresh = vi.fn();
  t.on("thread.event",data);
  t.on("device.accessChanged",permission);
  t.onResync(refresh);
  nativeApi.rpcCall.mockResolvedValueOnce(peerInfo()).mockResolvedValueOnce(syncResult())
    .mockResolvedValueOnce(peerInfo()).mockResolvedValueOnce({
      ...syncResult(peerInfo(),11),missedEvents:[{eventId:11,method:"thread.event",payload:{}}]
    });
  try {
    await t.addNode(nativePeer);
    nativeApi.pinHostFingerprint.mockImplementationOnce(async()=>{
      const nodeId=nativeApi.connectNode.mock.calls.at(-1)?.[0].nodeId;
      push({nodeId,method:"thread.event",eventId:12,params:{}});
      push({nodeId,method:"device.accessChanged",params:{access:"view",authEpoch:2}});
    });
    await t.addNode(nativePeer);
    expect(data).not.toHaveBeenCalled();
    expect(permission).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledWith("desk");
    expect(t.getState()).toMatchObject({phase:"open",recovery:{count:0,snapshotRequired:true,authEpoch:2}});
  } finally {t.disconnect();}
});
