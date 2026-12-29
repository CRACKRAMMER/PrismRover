import { it, expect } from "vitest";
import { beforeQuestionBlock } from "./questionBlocks.logic";
import { displayReply, streamingReplyText } from "./eventTimeline.logic";

const marker = "\u0060".repeat(3);
it("only strips trailing control frames and no partial control payload can flash", () => {
  const intro = "问一下 📎\n";
  for (const tag of [
    "prover-question",
    "prover-questions",
    "grill-me-questions",
    "questions",
  ]) {
    const text =
      marker +
      tag +
      "\r\n" +
      JSON.stringify([{ prompt: "OK?", context: marker }]) +
      "\r\n" +
      marker;
    for (let i = marker.length; i <= text.length; i++) {
      expect(beforeQuestionBlock(intro + text.slice(0, i), true)).toBe(intro);
    }
    expect(displayReply(intro + text)).toBe(intro.trim());
    expect(displayReply(intro + text + "\nThanks")).toBe(
      intro + text + "\nThanks",
    );
    expect(displayReply(intro + "  " + text + "  ")).toBe(intro.trim());
    for (const md of ["~~~~", marker + "\u0060"]) {
      const sample = intro + md + "md\n" + text + "\n" + md;
      expect(displayReply(sample)).toBe(sample);
      expect(streamingReplyText(sample)).toBe(sample);
    }
  }
});

it("does not leak bracketed paste or handoff frames while preserving user code", () => {
  expect(streamingReplyText("\x1b[200~[Handoff Context]")).toBe("");
  expect(streamingReplyText("  ^[[200~Prompt^[[201~Real ")).toBe("Real ");
  expect(
    streamingReplyText("[Handoff Context]\nHandoff from codex to codex"),
  ).toBe("");
  expect(streamingReplyText("  **Streaming**\n\n")).toBe("  **Streaming**\n\n");
  const code = marker + "ts\nlet value=0;\n" + marker;
  expect(streamingReplyText(code)).toBe(code);
  expect(displayReply(marker + "questions-example\n{}\n" + marker)).toContain(
    "questions-example",
  );
});
