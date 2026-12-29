import { expect, it } from "vitest";
import { enteringColumn, pickerPlacement } from "./pickerGeometry.logic";

it("keeps the cascade anchored and inside a zoomed visual viewport through all menu depths", () => {
  const viewport = { left: 73, top: 45, right: 1173, bottom: 900 };
  const anchor = { left: 810, right: 950, top: 550, bottom: 680 };
  for (const w of [222, 508, 688]) {
    const place = pickerPlacement(anchor, viewport, w, false);
    expect(place.reverse).toBe(true);
    expect(place.left + w).toBe(anchor.right);
    expect(place.left).toBeGreaterThanOrEqual(viewport.left + 8);
    expect(pickerPlacement({ ...anchor, left: 100 }, viewport, w, false)).toEqual({
      left: 100,
      reverse: false,
    });
  }
  expect(pickerPlacement(anchor, viewport, 350, true)).toEqual({ left: 600, reverse: false });
});
it("holds a diagonal path in either direction but not an old sample or a vertical sweep", () => {
  const from = { x: 200, y: 200, time: 1 };
  const move = { x: 160, y: 182, time: 23 };
  const left = { left: 0, right: 100, top: 0, bottom: 400 };
  expect(enteringColumn(from, move, left)).toBe(true);
  expect(enteringColumn(from, { ...move, x: 240 }, { ...left, left: 300, right: 420 })).toBe(true);
  for (const change of [{ x: 200 }, { x: 240 }, { time: 800 }, { y: 4 }, { time: 0 }])
    expect(enteringColumn(from, { ...move, ...change }, left)).toBe(false);
});
