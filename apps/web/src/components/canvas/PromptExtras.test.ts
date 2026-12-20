import { expect, it } from "vitest";
import {
  restoreMessage,
  safeLink,
  serialize,
  type Message,
} from "./PromptExtras";

it("keeps inline marks, file order and commands when reopening a prompt", () => {
  const input: Message = {
    text: "## 标题 **重点** 与 *说明*\n[[ref:a]] [文档](https://example.com) [[ref:b]] !grill-me",
    attachments: [
      { type: "file", label: "second.ts", refId: "b" },
      { type: "file", label: "first.ts", refId: "a" },
    ],
    grillMe: true,
  };
  const doc = restoreMessage(input).doc!;
  const output = serialize(
    doc,
    new Map(input.attachments.map((a) => [a.refId!, a])),
  );
  expect(output.text).toEqual(input.text);
  expect(output.attachments.map((a) => a.refId)).toEqual(["a", "b"]);
  expect(output.grillMe).toBe(true);
});
it("keeps unsafe links literal on re-edit and rejects credentials", () => {
  for (const url of [
    "javascript:alert(1)",
    "file:///private",
    "https://account:pass@example.com",
    "data:text/html,abc",
  ]) {
    expect(safeLink(url)).toBe(false);
    const text = "[sample](" + url + ")";
    const doc = restoreMessage({ text, attachments: [] }).doc!;
    expect(serialize(doc, new Map()).text).toBe(text);
    expect(doc.content![0].content![0].marks).toEqual([]);
  }
});
it("keeps whitespace outside formatting delimiters", () => {
  const text = serialize(
    { type: "text", text: "  strong  ", marks: [{ type: "bold" }] },
    new Map(),
  ).text;
  expect(text).toBe("  **strong**  ");
});

it("keeps dollar amounts as text next to Codex skill mentions", () => {
  const text = "预算 $50 或 $12.50 $plan";
  const doc = restoreMessage({ text, attachments: [] }).doc!;
  const parts = doc.content![0].content!;
  expect(parts.filter((part) => part.type === "roverRef").map((part) => part.attrs?.raw)).toEqual(["$plan"]);
  expect(serialize(doc, new Map()).text).toBe(text);
});
