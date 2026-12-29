import { describe, expect, it } from "vitest";
import { splitStreamingMarkdown } from "./streamingMarkdown.logic";

describe("splitStreamingMarkdown", () => {
  it("handles empty and whitespace-only input cleanly", () => {
    expect(splitStreamingMarkdown("")).toEqual({
      stableBlocks: [],
      activeTail: "",
    });
    expect(splitStreamingMarkdown("   \n\n  ")).toEqual({
      stableBlocks: [],
      activeTail: "",
    });
  });

  it("keeps single-newline-terminated content in activeTail until a blank line arrives", () => {
    expect(splitStreamingMarkdown("Hello world")).toEqual({
      stableBlocks: [],
      activeTail: "Hello world",
    });
    expect(splitStreamingMarkdown("Hello world\n")).toEqual({
      stableBlocks: [],
      activeTail: "Hello world\n",
    });
    expect(splitStreamingMarkdown("Hello world\n\n")).toEqual({
      stableBlocks: ["Hello world"],
      activeTail: "",
    });
    expect(splitStreamingMarkdown("Hello world\n\nNext paragraph")).toEqual({
      stableBlocks: ["Hello world"],
      activeTail: "Next paragraph",
    });
  });

  it("respects open backtick and tilde fenced code blocks containing blank lines", () => {
    const openBacktick = [
      "Here is code:",
      "",
      "```ts",
      "const a = 1;",
      "",
      "const b = 2;",
    ].join("\n");
    expect(splitStreamingMarkdown(openBacktick)).toEqual({
      stableBlocks: ["Here is code:"],
      activeTail: "```ts\nconst a = 1;\n\nconst b = 2;",
    });

    const closedBacktick = `${openBacktick}\n\`\`\`\n\nDone!`;
    expect(splitStreamingMarkdown(closedBacktick)).toEqual({
      stableBlocks: [
        "Here is code:",
        "```ts\nconst a = 1;\n\nconst b = 2;\n```",
      ],
      activeTail: "Done!",
    });

    const tildeWithInnerBackticks = [
      "~~~markdown",
      "```js",
      "console.log(1);",
      "",
      "```",
      "~~~",
      "",
      "After tilde",
    ].join("\n");
    expect(splitStreamingMarkdown(tildeWithInnerBackticks)).toEqual({
      stableBlocks: [
        "~~~markdown\n```js\nconsole.log(1);\n\n```\n~~~",
      ],
      activeTail: "After tilde",
    });

    const fourBackticksContainingThree = [
      "````md",
      "```",
      "inner",
      "",
      "```",
      "````",
      "",
      "Tail",
    ].join("\n");
    expect(splitStreamingMarkdown(fourBackticksContainingThree)).toEqual({
      stableBlocks: ["````md\n```\ninner\n\n```\n````"],
      activeTail: "Tail",
    });
  });

  it("does not misclassify inline triple-backtick code spans as fenced blocks", () => {
    const src = "Use ```inline``` here.\n\nNext para";
    expect(splitStreamingMarkdown(src)).toEqual({
      stableBlocks: ["Use ```inline``` here."],
      activeTail: "Next para",
    });
  });

  it("keeps GFM tables intact across single newlines and stabilizes after blank line", () => {
    const partialTable = "| Name | Score |\n| --- | --- |\n| Alice | 99 |\n";
    expect(splitStreamingMarkdown(partialTable)).toEqual({
      stableBlocks: [],
      activeTail: partialTable,
    });

    const completedTable = `${partialTable}\nSummary below`;
    expect(splitStreamingMarkdown(completedTable)).toEqual({
      stableBlocks: ["| Name | Score |\n| --- | --- |\n| Alice | 99 |"],
      activeTail: "Summary below",
    });
  });

  it("preserves bullet/ordered lists and indented code fences inside list items", () => {
    const md = [
      "- First item",
      "  ```python",
      "  def f():",
      "",
      "      return 42",
      "  ```",
      "- Second item",
      "",
      "Final note",
    ].join("\n");
    expect(splitStreamingMarkdown(md)).toEqual({
      stableBlocks: [
        "- First item\n  ```python\n  def f():\n\n      return 42\n  ```\n- Second item",
      ],
      activeTail: "Final note",
    });
  });

  it("handles CJK prose, headings, and CRLF line endings cleanly", () => {
    const cjk =
      "## 架构总结\r\n\r\n**问题？**我们已经完成了状态拆分。\r\n\r\n1. 第一步\r\n2. 第二步\r\n\r\n正在生成最后一段…";
    expect(splitStreamingMarkdown(cjk)).toEqual({
      stableBlocks: [
        "## 架构总结",
        "**问题？**我们已经完成了状态拆分。",
        "1. 第一步\n2. 第二步",
      ],
      activeTail: "正在生成最后一段…",
    });
  });

  it("guarantees monotonic immutable stableBlocks across character-by-character incremental appends", () => {
    const full = [
      "# Overview",
      "",
      "第一段中文说明，包含 `inline` 代码。",
      "",
      "```rust",
      "fn main() {",
      "",
      '    println!("hi");',
      "}",
      "```",
      "",
      "| Col A | Col B |",
      "| ----- | ----- |",
      "| 1     | 2     |",
      "",
      "- Alpha",
      "- Beta",
      "",
      "Closing line",
    ].join("\n");

    let prevStable: string[] = [];
    for (let i = 1; i <= full.length; i++) {
      const { stableBlocks } = splitStreamingMarkdown(full.slice(0, i));
      expect(stableBlocks.length).toBeGreaterThanOrEqual(prevStable.length);
      for (let idx = 0; idx < prevStable.length; idx++) {
        expect(stableBlocks[idx]).toBe(prevStable[idx]);
      }
      prevStable = stableBlocks;
    }

    const finalRes = splitStreamingMarkdown(full);
    expect(finalRes.stableBlocks).toHaveLength(5);
    expect(finalRes.activeTail).toBe("Closing line");
  });
});
