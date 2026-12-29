import { expect, it, vi } from "vitest";
import {
  connectPush,
  type AndroidPushPort,
} from "../src/platform/androidPush.logic";

function harness() {
  const changed = vi.fn();
  const calls: unknown[] = [];
  const port: AndroidPushPort = {
    onmessage: null,
    postMessage: (data) => calls.push(JSON.parse(data)),
  };
  const bridge = connectPush(port, changed);
  const wake = {
    id: "12345abc-1234-1234-1234-123456789012",
    deviceId: "B",
    clicked: true,
  };
  const state = {
    granted: true,
    keepAlive: false,
    registered: true,
    endpoint: "https://push.invalid/one",
    distributor: "test.rover.push",
    pending: [wake],
  };
  const emit = (data: unknown) =>
    port.onmessage?.({ data: JSON.stringify(data) });
  return { changed, calls, bridge, wake, state, emit };
}

it("waits for an authenticated native snapshot and rejects invalid state instead of silently clearing the endpoint", () => {
  const { bridge, state, calls, emit, changed } = harness();
  expect(bridge.isReady()).toBe(false);
  expect(bridge.registerUnifiedPush("test.rover.push")).toBe(false);
  bridge.refreshState();
  expect(calls).toEqual([{ op: "state" }]);
  emit(state);
  expect(bridge.isReady()).toBe(true);
  expect(bridge.getEndpoint()).toBe(state.endpoint);
  for (const malformed of [
    null,
    {},
    { ...state, pending: [{}] },
    { ...state, endpoint: "http://push.invalid" },
    { ...state, endpoint: "https://u:p@push.invalid" },
    { ...state, endpoint: "https://push.invalid#f" },
    { ...state, registered: false },
    { ...state, pending: Array(129).fill(state.pending[0]) },
  ]) {
    emit(malformed);
    expect(bridge.getEndpoint()).toBe(state.endpoint);
  }
  expect(changed).toHaveBeenCalledTimes(1);
  expect(changed).toHaveBeenCalledWith(true);
  emit({ ...state, keepAlive: true });
  expect(changed).toHaveBeenLastCalledWith(false);
  expect(bridge.isKeepAliveEnabled()).toBe(true);
});

it("limits distributor commands and does not acknowledge a superseded or revoked wakeup", () => {
  const { bridge, state, wake, calls, emit, changed } = harness();
  emit(state);
  for (const bad of [
    "",
    "foo",
    "a.b/",
    "a.b.c.d=1",
    "a..b",
    "a." + "b".repeat(254),
  ]) {
    expect(bridge.registerUnifiedPush(bad)).toBe(false);
  }
  expect(bridge.registerUnifiedPush(" test.rover.push ")).toBe(true);
  bridge.acknowledgeWakeup("A", wake.id);
  bridge.acknowledgeWakeup("B", "old");
  bridge.acknowledgeWakeup("B", wake.id);
  emit({ ...state, pending: [] });
  expect(changed).toHaveBeenLastCalledWith(false);
  bridge.unregisterUnifiedPush();
  emit({ ...state, endpoint: "", registered: false, pending: [] });
  expect(changed).toHaveBeenLastCalledWith(true);
  expect(bridge.isRegistered()).toBe(false);
  bridge.acknowledgeWakeup("B", wake.id);
  expect(calls).toEqual([
    { op: "register", distributor: "test.rover.push" },
    { op: "ack", deviceId: "B", id: wake.id },
    { op: "unregister" },
  ]);
});
