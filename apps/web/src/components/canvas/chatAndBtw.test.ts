import { describe, expect, it } from "vitest";
import {
  normalizeGluedMarkdownHeadings,
  parseBtwCommand,
} from "./markdownAndBtw";

describe("normalizeGluedMarkdownHeadings", () => {
  it("splits glued CJK and Latin sentence-ending ATX headings", () => {
    const raw =
      "我会先查看项目说明和目录结构，再沿着插件入口梳理主要流程与测试覆盖。## 项目概览\n\n这是一个 Neovim 插件。";
    expect(normalizeGluedMarkdownHeadings(raw)).toBe(
      "我会先查看项目说明和目录结构，再沿着插件入口梳理主要流程与测试覆盖。\n\n## 项目概览\n\n这是一个 Neovim 插件。",
    );

    expect(normalizeGluedMarkdownHeadings("Done checking. ### Summary")).toBe(
      "Done checking.\n\n### Summary",
    );
  });

  it("does not alter fenced code blocks, inline code, or issue numbers", () => {
    const fenced = "```md\n已完成。## 代码块内不该拆分\n```";
    expect(normalizeGluedMarkdownHeadings(fenced)).toBe(fenced);

    const inline = "请保留 `完成。## 不拆分` 原样，以及 issue #42。";
    expect(normalizeGluedMarkdownHeadings(inline)).toBe(inline);
  });
});

describe("parseBtwCommand", () => {
  it("parses /btw and workbench-prefixed !btw prompts", () => {
    expect(parseBtwCommand("/btw 这个函数做什么的？")).toEqual({
      matched: true,
      question: "这个函数做什么的？",
    });
    expect(parseBtwCommand("!btw explain this", "!")).toEqual({
      matched: true,
      question: "explain this",
    });
    expect(parseBtwCommand("/btw")).toEqual({
      matched: true,
      question: "",
    });
    expect(parseBtwCommand("normal message /btw later")).toBeNull();
  });
});
