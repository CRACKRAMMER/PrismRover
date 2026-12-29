import { it, expect } from "vitest";
import type { PortForward } from "@prism-rover/protocol";
import {
  inWorkspace,
  parsePort,
  isLoopbackUrl,
  portAddress,
} from "./ports.logic";
const pf: PortForward = {
  id: "pf_demo",
  worktreeId: "w",
  targetId: "local",
  remoteHost: "127.0.0.1",
  localPort: 5010,
  remotePort: 5010,
  status: "active",
  createdAt: "",
  autoDetected: false,
  proxyUrl: "/preview/pf_demo/?pt=private",
};

it("derives the actual listener address, independent of Tauri and proxy credentials", () => {
  expect(portAddress(pf)).toBe("http://127.0.0.1:5010/");
  expect(portAddress({ ...pf, remoteHost: "[::1]" })).toBe(
    "http://[::1]:5010/",
  );
  expect(portAddress({ ...pf, remoteHost: "127.0.0.2" })).toBe(
    "http://127.0.0.2:5010/",
  );
  expect(
    portAddress({
      ...pf,
      targetId: "ssh_box",
      remoteHost: "internal",
      localPort: 4444,
    }),
  ).toBe("http://127.0.0.1:4444/");
  expect(
    portAddress({ ...pf, remoteHost: "127.0.0.1@evil.invalid" }),
  ).toBeUndefined();
  expect(portAddress({ ...pf, status: "closed" })).toBeUndefined();
});
it("never falls through to another workspace or aliases on the local device", () => {
  expect(inWorkspace(pf, "other", true)).toBe(false);
  expect(inWorkspace(pf, "w", false)).toBe(false);
  expect(inWorkspace({ ...pf, shareWithDevices: true }, "w", false)).toBe(true);
  expect(
    inWorkspace({ ...pf, shareWithDevices: true, targetId: "ssh" }, "w", false),
  ).toBe(false);
  expect(
    inWorkspace({ ...pf, shareWithDevices: true, localPort: 2222 }, "w", false),
  ).toBe(false);
});
it("accepts numeric ports only and rejects lookalike loopback URLs", () => {
  expect(parsePort("65535")).toBe(65535);
  for (const raw of ["0", "65536", "-1", "1e4", "80.5", "00001", ""])
    expect(parsePort(raw)).toBeUndefined();
  for (const url of [
    "http://127.0.0.2",
    "https://localhost:44",
    "http://[::1]",
  ])
    expect(isLoopbackUrl(url)).toBe(true);
  for (const url of [
    "http://localhost.invalid",
    "http://127.0.0.1@evil.invalid",
    "ftp://localhost",
    "http://name@127.0.0.1",
    "/preview/",
  ])
    expect(isLoopbackUrl(url)).toBe(false);
});
