import { describe, expect, it } from "vitest";
import {
  detectInlineCommandTrigger,
  shouldSubmitOnEnter,
  shouldTriggerHistoryNav,
  type TriggerKeys,
} from "./promptInput.logic";

const KEYS: TriggerKeys = {
  at: "@",
  workbench: "!",
  agent: "/",
  project: "$",
};

describe("promptInput.logic", () => {
  it("allows repeated ArrowUp on restored single-line history while blocking mid-multiline jumps", () => {
    // Regression lock for Spec 08 bug: caret sits at end of block 0 on restored single-line text
    expect(
      shouldTriggerHistoryNav({
        key: "ArrowUp",
        hasSearchMenu: false,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        inCodeBlock: false,
        selectionEmpty: true,
        textContent: "previous restored prompt",
        blockIndex: 0,
        blockCount: 1,
      }),
    ).toBe(true);

    // Multi-line prompt: ArrowUp on middle block (index 1 of 3) must move caret, NOT jump history
    expect(
      shouldTriggerHistoryNav({
        key: "ArrowUp",
        hasSearchMenu: false,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        inCodeBlock: false,
        selectionEmpty: true,
        textContent: "line1\nline2\nline3",
        blockIndex: 1,
        blockCount: 3,
      }),
    ).toBe(false);

    // ArrowDown on last block (index 2 of 3) steps forward in history
    expect(
      shouldTriggerHistoryNav({
        key: "ArrowDown",
        hasSearchMenu: false,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        inCodeBlock: false,
        selectionEmpty: true,
        textContent: "line1\nline2\nline3",
        blockIndex: 2,
        blockCount: 3,
      }),
    ).toBe(true);

    // Code block or non-empty selection or modifier keys suppress history navigation
    expect(
      shouldTriggerHistoryNav({
        key: "ArrowUp",
        hasSearchMenu: false,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        inCodeBlock: true,
        selectionEmpty: true,
        textContent: "",
        blockIndex: 0,
        blockCount: 1,
      }),
    ).toBe(false);
    expect(
      shouldTriggerHistoryNav({
        key: "ArrowUp",
        hasSearchMenu: false,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        inCodeBlock: false,
        selectionEmpty: false,
        textContent: "",
        blockIndex: 0,
        blockCount: 1,
      }),
    ).toBe(false);
  });

  it("guards Enter submission against CJK IME, mobile keyboard, Shift+Enter, code blocks, and lists", () => {
    const base = {
      key: "Enter",
      shiftKey: false,
      isComposing: false,
      keyCode: 13,
      msSinceCompositionEnd: 100,
      isMobileOS: false,
      softwareKeyboardOpen: false,
      inCodeBlock: false,
      inListItem: false,
    };
    expect(shouldSubmitOnEnter(base)).toBe(true);
    expect(shouldSubmitOnEnter({ ...base, shiftKey: true })).toBe(false);
    expect(shouldSubmitOnEnter({ ...base, isComposing: true })).toBe(false);
    expect(shouldSubmitOnEnter({ ...base, keyCode: 229 })).toBe(false);
    expect(shouldSubmitOnEnter({ ...base, msSinceCompositionEnd: 15 })).toBe(false);
    expect(shouldSubmitOnEnter({ ...base, isMobileOS: true })).toBe(false);
    expect(shouldSubmitOnEnter({ ...base, softwareKeyboardOpen: true })).toBe(false);
    expect(shouldSubmitOnEnter({ ...base, inCodeBlock: true })).toBe(false);
    expect(shouldSubmitOnEnter({ ...base, inListItem: true })).toBe(false);
  });

  it("detects inline CJK slash/project triggers without stealing URLs or currency amounts", () => {
    const detect = (textBeforeCaret: string, hasMatch = true) =>
      detectInlineCommandTrigger({
        textBeforeCaret,
        selectionEmpty: true,
        inCodeBlock: false,
        inInlineCode: false,
        keys: KEYS,
        hasMatchingProjectChat: () => hasMatch,
      });

    // CJK inline command without space
    expect(detect("帮我看下/btw")).toEqual({ menu: "agent", query: "btw", tokenLength: 4 });
    // URL must NOT trigger slash menu
    expect(detect("打开 https://github.com/org")).toBeNull();
    // Directory path with two slashes must NOT trigger slash menu
    expect(detect("/usr/local")).toBeNull();
    // Currency like $100 must NOT trigger project menu
    expect(detect("花费 $100")).toBeNull();
    // CJK followed by $project triggers project picker when match exists
    expect(detect("参考$rover")).toEqual({ menu: "project", query: "rover", tokenLength: 6 });
    expect(detect("参考$rover", false)).toBeNull();
    // Standard @file mention
    expect(detect("inspect @src/App.tsx")).toEqual({
      menu: "at",
      query: "src/App.tsx",
      tokenLength: 12,
    });
  });
});
