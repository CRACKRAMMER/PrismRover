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
  vi.stubGlobal("document", { documentElement: { dataset: {} } });
  const pending = new Map([
    ["sourceB", { deviceId: "sourceB", id: "1", clicked: false }],
    ["unknown", { deviceId: "unknown", id: "2", clicked: true }],
  ]);
  const bridge = {
    pendingWakeups: () => JSON.stringify([...pending.values()]),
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
  f.call.mockRejectedValueOnce(new Error("offline"));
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
    f.selectNode.mockImplementation((id: string) => {
      f.activeNodeId = id;
    });
    pending.set("sourceB", { deviceId: "sourceB", id: "3", clicked: true });
    refresh();
    await vi.waitFor(() => expect(f.refreshAll).toHaveBeenCalledOnce());
    expect(f.selectNode).toHaveBeenCalledWith("B");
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
