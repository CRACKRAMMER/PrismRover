import { describe, it, expect } from "vitest";
import {
  moveRailTab,
  nearestRailTab,
  reconcileRailOrder,
} from "./railOrder.logic";
describe("Workspace tab order", () => {
  it("keeps existing object identity and appends only new entries", () => {
    const old = ["git", "a", "pty", "b"];
    expect(reconcileRailOrder(old, ["pty", "git", "b", "c"])).toEqual([
      "git",
      "pty",
      "b",
      "c",
    ]);
    expect(moveRailTab(old, "b", "a")).toEqual(["git", "b", "a", "pty"]);
    expect(moveRailTab(old, "gone", "b")).toBe(old);
    expect(moveRailTab(old, "a", "b")).toEqual(["git", "pty", "b", "a"]);
    expect(nearestRailTab(old, "a")).toBe("pty");
    expect(nearestRailTab(old, "b")).toBe("pty");
    expect(nearestRailTab(old, "missing")).toBeUndefined();
  });
});
