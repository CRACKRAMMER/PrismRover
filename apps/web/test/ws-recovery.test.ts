import { afterEach, expect, it, vi } from "vitest";
import { capturePairingToken, WsRoverTransport } from "../src/transport/ws";
import { PROTOCOL_VERSION } from "@prism-rover/protocol";

const vault = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));
vi.mock("@/platform", () => ({ platform: { secureStore: vault } }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("removes pairing parameters from history even if saving fails", async () => {
  const replaceState = vi.fn();
  vi.stubGlobal("window", {
    location: new URL(
      "http://localhost/test?other=1&token=test-value#workspace",
    ),
    history: { replaceState },
  });
  vault.set.mockRejectedValueOnce(Error("Storage unavailable"));
  await expect(capturePairingToken()).rejects.toThrow("Storage unavailable");
  expect(replaceState).toHaveBeenCalledWith(
    null,
    "",
    "/test?other=1#workspace",
  );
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
