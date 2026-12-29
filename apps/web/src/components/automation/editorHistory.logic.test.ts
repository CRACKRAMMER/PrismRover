import { expect, it } from "vitest";
import { initial, revise, travel, designPrefix } from "./editorHistory.logic";

it("undo restores one immutable document, a new edit drops the previous redo path", () => {
  const a = initial({ goal: "draft" });
  const b = revise(a, { goal: "review" });
  const back = travel(b, "previous");
  expect(back.value).toBe(a.value);
  expect(travel(back, "next").value).toBe(b.value);
  const c = revise(back, { goal: "different" });
  expect(travel(c, "next")).toBe(c);
  expect(travel(a, "previous")).toBe(a);
});
it("history is bounded and a draft cannot match the same project on a different host", () => {
  let h = initial(0);
  for (let v = 1; v < 200; v++) h = revise(h, v);
  expect(h.previous).toHaveLength(40);
  expect(designPrefix("a", "swarm")).not.toBe(designPrefix("a", "workflow"));
  expect(designPrefix("a.b", "workflow").startsWith(designPrefix("a", "workflow"))).toBe(false);
});
