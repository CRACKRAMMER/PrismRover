import { expect, test } from "vitest";
import { borrowSidebar, panelWidth, singlePanel, widePanel } from "./panelWidth.logic";

test("a professional editor temporarily borrows space from chat, respecting the previous sizes", () => {
  expect(panelWidth(1200, false, {})).toEqual({ actual: 432, key: "tools" });
  expect(panelWidth(1200, true, {})).toEqual({ actual: 696, key: "editor" });
  expect(panelWidth(1200, true, { tools: 812 }).actual).toBe(812);
  expect(panelWidth(1200, true, { tools: 812, editor: 570 }).actual).toBe(570);
  expect(panelWidth(1200, false, { tools: 812, editor: 570 }).actual).toBe(812);
  expect(panelWidth(790, true, {}).actual).toBe(430);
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

test("the project rail yields before chat and tools, without overriding a lock",()=>{
  expect(borrowSidebar(1180,true,false)).toBe(true);
  expect(borrowSidebar(1181,true,false)).toBe(false);
  expect(borrowSidebar(1550,true,true)).toBe(true);
  expect(borrowSidebar(980,false,true)).toBe(false);
  expect(singlePanel(820,16)).toBe(true);
  expect(singlePanel(821,16)).toBe(false);
  expect(singlePanel(840,18)).toBe(true);
  expect(widePanel(true,"keep")).toBe(false);
  expect(widePanel(true,"auto")).toBe(true);
  expect(widePanel(false,"wide")).toBe(true);
  expect(panelWidth(1090,false,{},1360).actual).toBe(490);
});
