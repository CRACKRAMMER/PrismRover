import { expect, it } from "vitest";
import { appendPrompt } from "./reedit.logic";
const original = {
  text: "See [[ref:aa]]",
  attachments: [{ type: "file" as const, refId: "aa", label: "a.txt" }],
};
it("keeps the draft first and renews references without mutating either message", () => {
  const added = {
    text: "Compare [[ref:aa]]",
    attachments: [{ type: "file" as const, refId: "aa", label: "b.txt" }],
    grillMe: true,
  };
  const combined = appendPrompt(original, added, () => "cc");
  expect(combined?.text).toEqual("See [[ref:aa]]\n\nCompare [[ref:cc]]");
  expect(combined?.attachments.map((a) => a.refId)).toEqual(["aa", "cc"]);
  expect(added.attachments[0].refId).toBe("aa");
  expect(combined?.grillMe).toBe(true);
});
it("does not lend an attachment to an orphan marker or duplicate reference", () => {
  expect(
    appendPrompt(original, { text: "[[ref:aa]]", attachments: [] }, () => "cc"),
  ).toBeUndefined();
  expect(appendPrompt(original, original, () => "aa")).toBeUndefined();
  expect(
    appendPrompt(
      original,
      { ...original, attachments: original.attachments.concat(original.attachments) },
      () => "cc",
    ),
  ).toBeUndefined();
});
