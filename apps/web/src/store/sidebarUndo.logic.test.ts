import { describe, it, expect } from "vitest";
import { SidebarUndo } from "./sidebarUndo.logic";

const first = {
  kind: "mark",
  threadId: "thread",
  previous: true,
  revision: 2,
} as const;
const last = { ...first, revision: 3 };
describe("single-operation sidebar undo", () => {
  it("orders by the user's action, not message arrival", () => {
    const undo = new SidebarUndo();
    const slow = undo.begin("desk");
    undo.begin("desk")(last, 10);
    slow(first, 14);
    expect(undo.take("desk", 18)).toBe(last);
    expect(undo.take("desk", 19)).toBeUndefined();
  });
  it("expires after 5 seconds and does not cross desktops, hosts or permissions", () => {
    const undo = new SidebarUndo();
    undo.begin("A")(first, 3);
    expect(undo.take("B", 4)).toBeUndefined();
    expect(undo.take("A", 5)).toBeUndefined();
    undo.begin("A")(first, 12);
    expect(undo.take("A", 5012)).toBeUndefined();
    const pending = undo.begin("A");
    undo.clear();
    pending(last, 23);
    expect(undo.take("A", 24)).toBeUndefined();
    undo.begin("A")(first, 25);
    expect(undo.take("A", 5024)).toBe(first);
  });
});
