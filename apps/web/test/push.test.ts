import { expect, it, vi } from "vitest";
import { listenForPush } from "../src/transport/push";

const f = vi.hoisted(() => ({
  saved: vi.fn(),
  coordRequest: vi.fn(),
  call: vi.fn(),
  restore: vi.fn(),
  canSync: vi.fn(() => true),
  showToast: vi.fn(),
  activeNodeId: "A",
  nodes: [{ id: "A" }, { id: "B" }],
  selectNode: vi.fn(),
  setMobileTab: vi.fn(),
  refreshAll: vi.fn(),
}));
vi.mock("../src/transport/pairing", () => ({ saved: f.saved }));
vi.mock("@/platform", () => ({
  platform: { native: { coordRequest: f.coordRequest } },
}));
vi.mock("@/store/useWorkbenchStore", () => ({
  initialTransport: f,
  useWorkbenchStore: { getState: () => f },
}));

it("reads only the pinned source, switches only on tap, retries failed reads and syncs a shared endpoint once", async () => {
  const events = new EventTarget();
  vi.stubGlobal(
    "window",
    Object.assign(events, { setInterval, clearInterval }),
  );
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), { documentElement: { dataset: {} } }),
  );
  const pending = new Map([
    ["sourceB", { deviceId: "sourceB", id: "1", clicked: false }],
    ["unknown", { deviceId: "unknown", id: "2", clicked: true }],
  ]);
  const bridge = {
    isReady: () => true,
    pendingWakeups: () => [...pending.values()],
    acknowledgeWakeup: vi.fn((host: string) => pending.delete(host)),
    getEndpoint: vi.fn(() => "https://push.example.invalid"),
  };
  f.saved.mockResolvedValue(
    ["A", "B"].map((id) => ({
      expectedHost: id,
      pinnedFingerprint: "AA".repeat(32),
      rtc: {
        hostId: "source" + id,
        coordUrl: "https://coord.invalid",
        clientId: "shared",
      },
    })),
  );
  const request = {
    id: "q",
    threadId: "t",
    createdAt: "now",
    status: "pending",
  };
  f.call
    .mockRejectedValueOnce(new Error("offline"))
    .mockImplementation(async (method: string) =>
      method === "permission.list"
        ? { permissions: [] }
        : { questions: [request] },
    );
  const stop = listenForPush(
    bridge as unknown as NonNullable<Window["AndroidPush"]>,
  );
  const refresh = () => events.dispatchEvent(new Event("focus"));
  try {
    await vi.waitFor(() => expect(f.coordRequest).toHaveBeenCalledOnce());
    expect([...pending.keys()]).toEqual(["sourceB"]);
    expect(f.selectNode).not.toHaveBeenCalled();
    refresh();
    await vi.waitFor(() => expect(pending.size).toBe(0));
    expect(f.selectNode).not.toHaveBeenCalled();
    expect(f.call.mock.calls.every(([, , scope]) => scope.nodeId === "B")).toBe(
      true,
    );
    pending.set("sourceB", { deviceId: "sourceB", id: "stale", clicked: true });
    f.call
      .mockResolvedValueOnce({ permissions: [] })
      .mockResolvedValueOnce({ questions: [] });
    refresh();
    await vi.waitFor(() => expect(pending.size).toBe(0));
    expect(f.selectNode).not.toHaveBeenCalled();
    expect(f.showToast).toHaveBeenCalledWith(
      expect.stringContaining("Nothing pending"),
      "info",
    );
    f.selectNode.mockImplementation(async (id: string) => {
      await Promise.resolve();
      f.activeNodeId = id;
    });
    pending.set("sourceB", { deviceId: "sourceB", id: "3", clicked: true });
    refresh();
    await vi.waitFor(() => expect(f.refreshAll).toHaveBeenCalledOnce());
    expect(f.selectNode).toHaveBeenCalledWith("B");
    expect(f.setMobileTab).toHaveBeenCalledWith("chat");
    expect(f.coordRequest).toHaveBeenCalledOnce();
    bridge.getEndpoint.mockReturnValue("");
    refresh();
    await vi.waitFor(() =>
      expect(f.coordRequest).toHaveBeenLastCalledWith(
        expect.objectContaining({ body: { pushEndpoint: "" } }),
      ),
    );
  } finally {
    stop();
    vi.unstubAllGlobals();
  }
});

it("sleeps without polling when idle or hidden, retries locked storage and offline sessions, and cancels obsolete taps", async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  const events = new EventTarget();
  const doc = Object.assign(new EventTarget(), {
    visibilityState: "visible",
    documentElement: { dataset: {} },
  });
  vi.stubGlobal("window", events);
  vi.stubGlobal("document", doc);
  f.activeNodeId = "A";
  const pending = [{ deviceId: "B", id: "current", clicked: true }];
  const bridge = {
    isReady: vi.fn(() => false),
    refreshState: vi.fn(),
    pendingWakeups: () => pending.slice(),
    getEndpoint: () => "",
    acknowledgeWakeup: vi.fn(() => pending.pop()),
  };
  f.saved
    .mockRejectedValueOnce(new Error("locked"))
    .mockResolvedValue([{ expectedHost: "B", pinnedFingerprint: "aa" }]);
  f.canSync.mockReturnValue(false);
  let resolve!: (rows: unknown) => void;
  const gate = new Promise((ok) => {
    resolve = ok;
  });
  f.call.mockImplementation(async (method: string) =>
    method === "question.list" ? { questions: [] } : gate,
  );
  const stop = listenForPush(
    bridge as unknown as NonNullable<Window["AndroidPush"]>,
  );
  try {
    expect(bridge.refreshState).toHaveBeenCalledOnce();
    expect(f.saved).not.toHaveBeenCalled();
    bridge.isReady.mockReturnValue(true);
    events.dispatchEvent(new Event("prismrover-push-sync"));
    await vi.advanceTimersByTimeAsync(1001);
    expect(f.restore).toHaveBeenCalledOnce();
    expect(f.call).not.toHaveBeenCalled();
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(60000);
    expect(f.restore).toHaveBeenCalledOnce();
    doc.visibilityState = "visible";
    f.canSync.mockReturnValue(true);
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(1);
    expect(f.call).toHaveBeenCalledTimes(2);
    pending.pop();
    events.dispatchEvent(new Event("prismrover-push-sync"));
    resolve({
      permissions: [
        { id: "p", threadId: "thread", createdAt: "now", status: "pending" },
      ],
    });
    await vi.advanceTimersByTimeAsync(60000);
    expect(f.selectNode).not.toHaveBeenCalled();
    expect(bridge.acknowledgeWakeup).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
