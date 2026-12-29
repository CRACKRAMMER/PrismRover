import { describe, expect, it } from "vitest";
import {
  detectInlineCommandTrigger,
  needsChartRole,
  isInterviewCommand,
  chatMention,
  shouldSubmitOnEnter,
  modifierSend,
  shouldTriggerHistoryNav,
  type TriggerKeys,
  defaultPrefixes,
  migratePrefixes,
  validPrefixes,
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
    const ctrl={key:"Enter",ctrlKey:true,metaKey:false,shiftKey:false,altKey:false};
    expect(modifierSend(ctrl,false,"modEnter")).toBe(true);
    expect(modifierSend(ctrl,true,"modEnter")).toBe(false);
    expect(modifierSend(ctrl,false,"enter")).toBe(false);
    expect(modifierSend({...ctrl,shiftKey:true},false,"modEnter")).toBe(false);
    expect(modifierSend({...ctrl,ctrlKey:false,metaKey:true},true,"modEnter")).toBe(true);
    const manual={...base, sendKey:"modEnter" as const};
    expect(shouldSubmitOnEnter(manual)).toBe(false);
    expect(shouldSubmitOnEnter({...manual,modified:true,inListItem:true})).toBe(true);
    expect(shouldSubmitOnEnter({...manual,modified:true,isComposing:true})).toBe(false);
    expect(shouldSubmitOnEnter({...manual,modified:true,msSinceCompositionEnd:25})).toBe(false);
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

describe("unified quick insert prefixes", () => {
  const trigger = (textBeforeCaret: string, keys: TriggerKeys = defaultPrefixes) =>
    detectInlineCommandTrigger({
      textBeforeCaret, keys, selectionEmpty:true, inCodeBlock:false, inInlineCode:false,
      hasMatchingProjectChat:() => true, canLookUpPr:true,
    });
  it("distinguishes references, calls and editable expansions from prose", () => {
    for (const [line, menu] of [
      ["请看@Forecast","at"], ["@file/types.ts","at"], ["用$plan","skill"],
      [":daily-report","expand"], ["#123","pr"], ["!grill-me","workbench"],
      ["排查/grill-me","agent"],["(run) /check","agent"],
    ]) expect(trigger(line)?.menu, line).toBe(menu);
    for (const line of [
      "$100", "$PATH", "$HOME/bin", "\${env}", "a@example.org", "2026/11", "C:/tmp", "https://a.b",
      "src/index.ts", "1/2", "/etc/hosts", "#", "# ", "#abc", "12:30", "read:note", ":smile:",
      ":)", "D:\\file", "word!important", "https://a.b/#123", "hello...@mail",
    ]) expect(trigger(line), line).toBeNull();
  });
  it("keeps v2 project shortcuts, including #, without overwriting other actions", () => {
    expect(validPrefixes(defaultPrefixes)).toBe(true);
    expect(validPrefixes({...defaultPrefixes,skill:"/"})).toBe(false);
    const v2 = {...KEYS,upload:"Ctrl+Y"};
    const existing = migratePrefixes(v2, "!");
    expect(existing.project).toBe("$");
    expect(existing.skill).not.toBe("$");
    expect(existing.upload).toBe("Ctrl+Y");
    expect(trigger("$other", existing)?.menu).toBe("project");
    expect(trigger(existing.skill+"other", existing)?.menu).toBe("skill");
    expect(migratePrefixes({...v2,project:"#"},"!").project).toBe("#");
    expect(migratePrefixes(undefined, "!")).toEqual(defaultPrefixes);
    expect(validPrefixes(migratePrefixes(undefined, "$"))).toBe(true);
    expect(validPrefixes(migratePrefixes(undefined, "@"))).toBe(true);
  });
});

it("keeps partial legacy session mentions searchable and sortable on startup", () => {
  const older = chatMention({}, "Alpha", "main");
  const newer = chatMention({title:"Fix · main",updatedAt:"2026-12-26"}, "Alpha", "main", "Host");
  expect(older.keywords).toBe("alpha main");
  expect(newer.hint).toBe("Fix · main");
  expect(older.recency.localeCompare(newer.recency)).toBeLessThan(0);
});

it("retains the interview intent when the IME or Send commits a raw command", () => {
  for (const input of ["/grill-me", "  !grill-me ask", "查看/grill-me", "Test /grill-me "]) {
    expect(isInterviewCommand(input, defaultPrefixes)).toBe(true);
  }
  for (const input of ["\x60/grill-me\x60", "a/grill-me", "https://a/grill-me", "/grill-me-too",
    "How do I use /grill-me here?", "quote\n/grill-me", "docs: /x/grill-me"]) {
    expect(isInterviewCommand(input, defaultPrefixes)).toBe(false);
  }
  const keys = {...defaultPrefixes, agent:"~", workbench:"%"};
  expect(isInterviewCommand("~grill-me", keys)).toBe(true);
  expect(isInterviewCommand("/grill-me", keys)).toBe(false);
});

it("keeps a chart draft local until its BI role is selected", () => {
  const chart = {
    type: "extension" as const, label: "Sales",
    extension: {key:"bi.selection",workspaceId:"A",value:{}},
  };
  expect(needsChartRole([chart], undefined)).toBe(true);
  expect(needsChartRole([chart], "standard")).toBe(true);
  expect(needsChartRole([chart], "bi.analyst")).toBe(false);
  expect(needsChartRole([{type: "file",label:"sales.bihx"}])).toBe(false);
  expect(needsChartRole(undefined)).toBe(false);
});
