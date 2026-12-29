import { describe, expect, it } from "vitest";
import { usageCommand } from "./usageCommand.logic";

describe("local usage navigation", () => {
  it("recognizes literal aliases and treats configured punctuation literally", () => {
    for (const text of [" /Usage ", "/COST", "?cost", "?usage"]) {
      expect(usageCommand({ text }, "?")).toBe("consume");
    }
    expect(usageCommand({ text: ".cost" }, ".")).toBe("consume");
    for (const text of ["xcost", "!cost", "please /usage", "/cost/foo", "`/cost`", "cost"]) {
      expect(usageCommand({ text }, ".")).toBeUndefined();
    }
  });

  it("can open from a completion but never clears an unrelated draft or unconfirmed send", () => {
    expect(usageCommand({ text: "/us" }, "!", "/us")).toBe("consume");
    expect(usageCommand({ text: "entire draft" }, "!", "entire draft")).toBe("preserve");
    expect(usageCommand({ text: "/usr/bin" }, "!", "/usr/bin")).toBe("preserve");
    expect(usageCommand({ text: "please /us" }, "!", "/us")).toBe("preserve");
    expect(usageCommand({ text: "/cost", submission: {} }, "!")).toBe("preserve");
    expect(usageCommand({ text: "/cost", grillMe: true }, "!")).toBe("preserve");
  });

  it("keeps known references on both sides and never joins words across a chip", () => {
    const attachments = [{ refId: "a" }, { refId: "b" }];
    const context = (text: string) => usageCommand({ text, attachments }, "!");
    expect(context("[[ref:a]]/usage[[ref:b]]")).toBe("preserve");
    expect(context("!cost [[ref:a]]")).toBe("preserve");
    expect(context("!cost [[ref:other]]")).toBeUndefined();
    expect(context("!co[[ref:a]]st")).toBeUndefined();
    expect(context("[[to:a]]/usage")).toBeUndefined();
  });
});
