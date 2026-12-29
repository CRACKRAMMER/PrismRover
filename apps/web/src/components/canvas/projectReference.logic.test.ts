import { expect, it } from "vitest";
import { selectionFor } from "./projectReference.logic";

const first = {
  id: "a",
  kind: "user_message",
  text: "hello",
  turn: 1,
  eventId: 2,
};
const second = {
  id: "b",
  kind: "assistant_message",
  text: "world",
  turn: 1,
  eventId: 4,
};

it("projects selected messages in host order and suggests a tool only to capable recipients", () => {
  const rows = [first, second];
  expect(selectionFor(rows, ["b", "a"], true)).toMatchObject({
    onDemand: true,
    preview: "[1 · User]\nhello\n\n[1 · Assistant]\nworld",
    tooLarge: false,
  });
  expect(selectionFor(rows, ["b"], true)).toMatchObject({
    onDemand: false,
    preview: "[1 · Assistant]\nworld",
  });
  expect(selectionFor(rows, ["b"], true, "read").onDemand).toBe(true);
  expect(selectionFor(rows, ["b", "a"], true, "snapshot").onDemand).toBe(false);
  expect(selectionFor(rows, ["b", "a"], false, "read").onDemand).toBe(false);
});

it("uses the host character and selection limits even for non-BMP text", () => {
  const project = (count: number) =>
    selectionFor([{ ...first, text: "🌅".repeat(count) }], ["a"], true);
  const limit = 12_000 - "[1 · User]\n".length;
  expect(project(limit)).toMatchObject({ tooLarge: false, onDemand: true });
  expect(project(limit + 1).tooLarge).toBe(true);
  expect(
    selectionFor(
      Array.from({ length: 31 }, (_, i) => ({ ...first, id: String(i) })),
      Array.from({ length: 31 }, (_, i) => String(i)),
      true,
    ).tooLarge,
  ).toBe(true);
});
