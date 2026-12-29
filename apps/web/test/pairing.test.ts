import { beforeEach, expect, it, vi } from "vitest";
import {
  fingerprint,
  hostKey,
  knownPins,
  trustedHost,
} from "../src/transport/hostTrust.logic";
import {
  parseInvite,
  remember,
  saved,
  replacedPin,
  redeem,
  forgetDevice,
} from "../src/transport/pairing";
const api = vi.hoisted(() => ({
  listPinnedHosts: vi.fn(),
  connectNode: vi.fn(),
  disconnectNode: vi.fn(async () => {}),
  rpcCall: vi.fn(),
  getDeviceIdentity: vi.fn(),
  coordRequest: vi.fn(),
}));
const secrets = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));
vi.mock("@/platform", () => ({
  platform: { kind: "tauri", native: api, secureStore: secrets },
}));
const fp = fingerprint("b5".repeat(32));
const prior = fingerprint("a4".repeat(32));
const invite = {
  host: "desk",
  urls: ["wss://desk.test/ws"],
  fingerprint: fp,
  invite: "a".repeat(26),
  expires: Date.now() + 250000,
};
const raw = JSON.stringify(invite);
const coordinator = {
  coordUrl: "https://signal.test",
  deviceId: "dev_23",
  stunEndpoints: ["stun:signal.test:3478"],
};
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("window", { dispatchEvent: vi.fn() });
  api.listPinnedHosts.mockResolvedValue({});
  api.getDeviceIdentity.mockResolvedValue({ dtlsFingerprint: "id" });
  api.rpcCall.mockResolvedValue({ id: "dev_1", token: "0".repeat(64) });
  let data: string | null = null;
  secrets.get.mockImplementation(async () => data);
  secrets.set.mockImplementation(async (_key, value) => {
    data = value;
  });
});
it("normalizes the endpoint and rejects malformed pins and untrusted aliases", () => {
  expect(hostKey("https://DESK.test:443/")).toBe(invite.urls[0]);
  expect(hostKey("wss://desk.test/pair")).toBe(invite.urls[0]);
  expect(hostKey("wss://desk.test/prefix/ws")).toBe(
    "wss://desk.test/prefix/ws",
  );
  expect(
    knownPins(
      { "https://desk.test": fp, "node:desk": fp },
      invite.urls,
      "desk",
    ),
  ).toEqual([fp]);
  expect(fingerprint("SHA256:" + "B5".repeat(32))).toBe(fp);
  expect(trustedHost({ "node:desk": fp }, "rtc", "desk")).toBe(fp);
  for (const bad of ["", "0".repeat(63), "01:" + "00".repeat(31)])
    expect(() => fingerprint(bad)).toThrow();
  for (const bad of [
    "wss://host:0/ws",
    "https://a:b@example.test",
    "http://example.test",
    "wss://example.test/ws?code",
  ])
    expect(() => hostKey(bad)).toThrow();
});
it("does not reflect user input and accepts no nested data, query secrets or TURN in invites", () => {
  const errors = [
    null,
    { host: {} },
    { host: "../dev" },
    { invite: ["a".repeat(26)] },
    { coordinator: { ...coordinator, stunEndpoints: ["turn:fake"] } },
    { coordinator: { ...coordinator, deviceId: "a?b" } },
    { coordinator: { ...coordinator, coordUrl: "https://a:b@test" } },
    ...[
      "wss://test/ws?a",
      "wss://user@test/ws",
      "wss://t:0/ws",
      "wss://test/../ws",
    ].map((s) => ({ urls: [s] })),
  ];
  for (const patch of errors) {
    const data =
      patch === null ? "sensitive {" : JSON.stringify({ ...invite, ...patch });
    expect(() => parseInvite(data)).toThrow(/Invalid or expired invitation/);
  }
});
it("requires interactive confirmation before consuming a changed pin and never persists the exception", async () => {
  api.listPinnedHosts.mockResolvedValue({ "node:desk": prior });
  expect(await replacedPin(invite)).toBe(prior);
  await expect(redeem(raw, "phone")).rejects.toThrow(/fingerprint/);
  expect(api.connectNode).not.toHaveBeenCalled();
  const { route } = await redeem(raw, "phone", "", prior);
  expect(api.connectNode).toHaveBeenCalledWith(
    expect.objectContaining({
      expectedHost: "desk",
      previousFingerprint: prior,
      wsUrl: "wss://desk.test/pair",
    }),
  );
  expect(route.previousFingerprint).toBe(prior);
  await remember(route);
  expect(JSON.stringify(await saved())).not.toContain("previousFingerprint");
  expect(JSON.stringify(await saved())).not.toContain(invite.invite);
  expect(api.disconnectNode).toHaveBeenCalledOnce();
});
it("requires an independently configured coordinator and handles unavailable key storage", async () => {
  const text = JSON.stringify({ ...invite, coordinator });
  await expect(
    redeem(text, "client", "test", undefined, "https://different.test"),
  ).rejects.toThrow(/Verify/);
  expect(api.coordRequest).not.toHaveBeenCalled();
  api.listPinnedHosts.mockRejectedValueOnce(Error("locked"));
  await expect(redeem(raw, "client")).rejects.toThrow(/locked/);
  expect(api.connectNode).not.toHaveBeenCalled();
  api.connectNode.mockRejectedValueOnce(Error("fixture private input"));
  await expect(redeem(raw, "client")).rejects.toThrow(/Cannot reach host/);
});
it("serializes save/remove and preserves unreadable records without displaying their contents", async () => {
  const { route } = await redeem(raw, "phone");
  await Promise.all([
    remember(route),
    remember({ ...route, expectedHost: "two" }),
    forgetDevice("desk"),
  ]);
  expect((await saved()).map((r) => r.expectedHost)).toEqual(["two"]);
  secrets.set.mockClear();
  secrets.get.mockResolvedValueOnce("sensitive");
  await expect(remember(route)).rejects.toThrow(/Unable to read paired hosts/);
  expect(secrets.set).not.toHaveBeenCalled();
});
