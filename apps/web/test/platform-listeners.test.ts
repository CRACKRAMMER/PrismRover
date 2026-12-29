import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function setup() {
  let next = 0;
  const callbacks = new Map<number, (message: unknown) => void>();
  const invoke = vi.fn(async (_name: string, _args: unknown) => 42);
  const unregisterCallback = vi.fn((id: number) => callbacks.delete(id));
  vi.stubGlobal("navigator", {userAgent: "linux"});
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {
    invoke,
    unregisterCallback,
    transformCallback(callback: (message: unknown) => void) {
      callbacks.set(++next, callback);
      return next;
    },
  } });
  const {platform} = await import("../src/platform");
  return {native:platform.native, invoke, callbacks, unregisterCallback};
}

it("reconnects release both sides of each Tauri event registration exactly once", async () => {
  const {native, invoke, callbacks, unregisterCallback} = await setup();
  const handler = vi.fn();
  for (let i=0; i<50; i++) {
    const off = await native.listenRpcEvents(handler);
    expect(callbacks.size).toBe(1);
    const [emit] = callbacks.values();
    const payload={nodeId:"node",method:"model.delta",params:{i}};
    emit({payload});
    expect(handler).toHaveBeenCalledWith(payload);
    off();
    off();
    emit({payload});
    expect(callbacks.size).toBe(0);
  }
  expect(handler).toHaveBeenCalledTimes(50);
  expect(unregisterCallback).toHaveBeenCalledTimes(50);
  expect(invoke.mock.calls.filter(([name])=>name.endsWith("|unlisten"))).toHaveLength(50);
  expect(invoke).toHaveBeenLastCalledWith("plugin:event|unlisten",{event:"prover://rpc-event",eventId:42});
});

it("a failed listener registration or unlisten never retains its JS callback", async () => {
  const {native,invoke,callbacks} = await setup();
  invoke.mockRejectedValueOnce(new Error("registration failed"));
  await expect(native.listenRpcEvents(vi.fn())).rejects.toThrow("registration failed");
  expect(callbacks.size).toBe(0);
  const off=await native.listenDisconnect!(vi.fn());
  expect(callbacks.size).toBe(1);
  invoke.mockRejectedValueOnce(new Error("window closed"));
  off();
  await Promise.resolve();
  expect(callbacks.size).toBe(0);
});
