import { beforeEach, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION } from "@prism-rover/protocol";
import { bindHost } from "../src/transport/types";
import { LiveRoverTransport } from "../src/transport/live";

const api = vi.hoisted(() => ({
  connectNode: vi.fn(),
  pinHostFingerprint: vi.fn(),
  disconnectNode: vi.fn(),
  listPinnedHosts: async () => ({}),
  listenRpcEvents: vi.fn(async () => () => {}),
  rpcCall: vi.fn(),
}));
vi.mock("@/platform", () => ({ platform: { kind: "tauri", native: api } }));
beforeEach(() => {
  vi.clearAllMocks();
  api.rpcCall.mockReset();
  vi.stubGlobal("window", { location: new URL("http://localhost") });
});
const peer = (id:string) => ({id,protocolVersion:PROTOCOL_VERSION});
const sync = (id:string, latestEventId = 0) => ({node:peer(id),latestEventId,missedEvents:[],truncated:false});
async function pool() {
  const transport = new LiveRoverTransport();
  for (const id of ["A", "B"]) {
    api.rpcCall.mockResolvedValueOnce(peer(id)).mockResolvedValueOnce(sync(id));
    await transport.addNode({ name: id, kind: "tailscale", pinnedFingerprint: "AA".repeat(32), url: "https://" + id });
  }
  return transport;
}
it("opens on first addition and routes duplicate resource names to explicit hosts only", async () => {
  const t = await pool();
  expect(api.listenRpcEvents).toHaveBeenCalledOnce();
  expect(t.getState().phase).toBe("open");
  for (const [i, id] of ["A", "B"].entries()) {
    await bindHost(t, id, () => true).call("git.status", { worktreeId: "shared" });
    expect(api.rpcCall.mock.lastCall?.[0]).toBe(api.connectNode.mock.calls[i][0].nodeId);
  }
  await expect(t.call("repo.list", undefined)).rejects.toThrow();
  await t.removeNode("B");
  await expect(t.call("repo.list", undefined, { nodeId: "B" })).rejects.toThrow();
});
it("discards late results and does not redirect a follow-up push", async () => {
  const t = await pool();
  let current = true;
  const a = bindHost(t, "A", () => current);
  const op = a.call("git.commit", { worktreeId: "shared", message: "change", operationId:"first", expected:{branch:"main",headSha:"base",indexTree:"tree"} });
  current = false;
  await expect(op).rejects.toThrow(/selection/);
  await expect(a.call("git.push", { worktreeId: "shared", operationId:"second", branch:"main", commitSha:"new" })).rejects.toThrow(/selection/);
  expect(api.rpcCall.mock.calls.some(([, method]) => method === "git.push")).toBe(false);
});

it("catches up past 500 records and merges concurrent pushes exactly once", async () => {
  const transport = new LiveRoverTransport();
  const seen: number[] = [];
  transport.on("pty.exit", (_, meta) => seen.push(meta.eventId!));
  const event = (eventId: number) => ({ method: "pty.exit", eventId, payload: { sessionId: "term" } });
  api.rpcCall
    .mockResolvedValueOnce(peer("host"))
    .mockResolvedValueOnce({
      node: peer("host"),
      latestEventId: 1001,
      truncated: true,
      missedEvents: Array.from({ length: 500 }, (_, i) => event(i + 1)),
    })
    .mockImplementationOnce(async (handle, method, params) => {
      expect(method).toBe("sync.replay");
      expect(params.lastEventId).toBe(500);
      const listener = api.listenRpcEvents.mock.calls[0][0];
      for (const id of [501, 1002]) listener({ ...event(id), nodeId: handle });
      return { latestEventId:1001, events: Array.from({ length: 500 }, (_, i) => event(i + 501)), hasMore: true };
    })
    .mockResolvedValueOnce({ events: [event(1001)], latestEventId:1001, hasMore: false });
  await transport.addNode({ name: "host", kind: "local", url: "http://127.0.0.1:5111" });
  expect(seen).toEqual(Array.from({ length: 1002 }, (_, i) => i + 1));
});

it("rejects a pinned endpoint presenting a different host id", async () => {
  const transport = new LiveRoverTransport();
  api.rpcCall.mockResolvedValueOnce({ id: "wrong" });
  await expect(
    transport.addNode({ name: "test", kind: "tailscale", pinnedFingerprint:"AA".repeat(32), expectedHost: "wanted", url: "wss://host/ws" }),
  ).rejects.toThrow(/identity/);
  expect(transport.listNodes()).toEqual([]);
  expect(api.disconnectNode).toHaveBeenCalledOnce();
});

it("accepts only unexpired pinned TLS invitations", async () => {
  const { parseInvite } = await import("../src/transport/pairing");
  const invitation = {
    host: "A",
    invite: "A".repeat(26),
    fingerprint: "sha-256 " + "AB:".repeat(31) + "AB",
    urls: ["wss://10.0.0.2:444/ws"],
    expires: Date.now() + 60000,
  };
  expect(parseInvite(JSON.stringify(invitation)).host).toBe("A");
  for (const invalid of [
    { expires: 0 },
    { urls: ["ws://host/ws"] },
    { fingerprint: "" },
    { urls: ["wss://host/pair"] },
  ])
    expect(() => parseInvite(JSON.stringify({ ...invitation, ...invalid }))).toThrow();
});

it("rediscovers the new local port and token and resumes from the last cursor", async () => {
  vi.useFakeTimers();
  let disconnected!: (id: string) => void;
  const localEngineStatus = vi.fn().mockResolvedValueOnce({running:false})
    .mockResolvedValueOnce({running:true,localUrl:"http://127.0.0.1:4999",authToken:"replacement"});
  const stageEngineUpgrade = vi.fn(async () => {});
  Object.assign(api, {
    localEngineStatus, stageEngineUpgrade,
    listenDisconnect: async (cb: typeof disconnected) => {disconnected=cb;return ()=>{}},
  });
  const transport = new LiveRoverTransport();
  try {
    api.rpcCall.mockResolvedValueOnce(peer("A"))
      .mockResolvedValueOnce(sync("A",17))
      .mockResolvedValueOnce(peer("A"))
      .mockResolvedValueOnce(sync("A",18));
    await transport.connect({url:"http://127.0.0.1:4111",token:"initial"});
    expect(stageEngineUpgrade).toHaveBeenCalledWith("A");
    disconnected(api.connectNode.mock.calls[0][0].nodeId);
    await vi.advanceTimersByTimeAsync(500);
    expect(api.connectNode).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(api.connectNode).toHaveBeenLastCalledWith(expect.objectContaining({
      wsUrl:"ws://127.0.0.1:4999/ws",authToken:"replacement"
    }));
    expect(api.rpcCall.mock.calls.at(-1)?.[2].lastEventId).toBe(17);
    expect(transport.listNodes()).toMatchObject([{id:"A",status:"online"}]);
  } finally {
    transport.disconnect();
    vi.useRealTimers();
  }
});

it("refuses a remote connection with no pin before sharing a credential", async()=>{
  const transport=new LiveRoverTransport();
  await expect(transport.addNode({kind:"tailscale",name:"untrusted",url:"wss://host/ws",token:"dummy"})).rejects.toThrow(/fingerprint/);
  expect(api.connectNode).not.toHaveBeenCalled();
});

it("keeps forwarded loopback peers separate from the managed local engine", async () => {
  const transport = new LiveRoverTransport();
  api.rpcCall.mockResolvedValueOnce(peer("peer")).mockResolvedValueOnce(sync("peer"));
  await transport.addNode({kind:"tailscale", name:"peer", url:"wss://127.0.0.1:7443/ws", pinnedFingerprint:"AB".repeat(32)});
  expect(transport.localId).toBeUndefined();
  expect(transport.listNodes()[0]?.linkKind).toBe("lan_direct");
  expect(api.pinHostFingerprint).toHaveBeenCalledOnce();
});
