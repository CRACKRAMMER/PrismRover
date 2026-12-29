import { expect, test } from "vitest";
import { panelWidth } from "./panelWidth.logic";

test("a professional editor temporarily borrows space from chat, respecting the previous sizes", () => {
  expect(panelWidth(1200, false, {})).toEqual({ actual: 600, key: "tools" });
  expect(panelWidth(1200, true, {})).toEqual({ actual: 744, key: "editor" });
  expect(panelWidth(1200, true, { tools: 812 }).actual).toBe(812);
  expect(panelWidth(1200, true, { tools: 812, editor: 570 }).actual).toBe(570);
  expect(panelWidth(1200, false, { tools: 812, editor: 570 }).actual).toBe(812);
  expect(panelWidth(790, true, {}).actual).toBe(395);
});

test("width locks take priority across scenes and survive temporary size constraints", () => {
  const prefs = { tools: 500, editor: 540, locked: 786 };
  expect(panelWidth(1200, false, prefs)).toEqual({
    actual: 786,
    key: "locked",
  });
  expect(panelWidth(800, true, prefs)).toEqual({ actual: 480, key: "locked" });
  expect(panelWidth(1200, true, prefs)).toEqual({ actual: 786, key: "locked" });
  expect(panelWidth(0, true, prefs).actual).toBe(0);
});
