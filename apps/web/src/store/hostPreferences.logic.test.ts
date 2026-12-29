import { it, expect } from "vitest";
import { coordinatorAddress, canProbeStun } from "./hostPreferences.logic";

it("only persists normalized HTTPS or loopback coordinator endpoints without credentials or search parameters", () => {
  expect(coordinatorAddress(" ")).toBe("");
  expect(coordinatorAddress("https://Example.com:443/app/")).toBe("https://example.com/app");
  expect(coordinatorAddress("http://[::1]:1234")).toBe("http://[::1]:1234");
  for (const value of [
    "http://example.org",
    "http://localhost.example",
    "https://user@example.org",
    "https://x.test/#",
    "https://x.test?",
    "https://x:0",
    "wss://x",
    "https:host",
    "https://example.test\\other",
    "https://example.test/a\nb",
  ])
    expect(coordinatorAddress(value)).toBeNull();
});
it("checks the STUN port and excludes URLs", () => {
  expect(canProbeStun("[::1]:123")).toBe(true);
  expect(canProbeStun("stun.invalid:3478")).toBe(true);
  for (const address of ["https://x:123", "x:0", "x:65536", "x:456?bad"])
    expect(canProbeStun(address)).toBe(false);
});
