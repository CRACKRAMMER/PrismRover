import { expect, it } from "vitest";
import { cleanSpeechTranscript, DEFAULT_SPEECH_GLOSSARY } from "./speechCleanup";

it("cleans CN/EN fillers and normalizes PrismRover technical glossary", () => {
  const raw =
    "嗯，那个，帮我看一下 web rtc 的 d t l s 指纹，um, you know, 还有 work tree 和 prover d";
  const cleaned = cleanSpeechTranscript(raw, {
    fillerCleanup: true,
    customWords: DEFAULT_SPEECH_GLOSSARY,
  });
  expect(cleaned).toContain("WebRTC");
  expect(cleaned).toContain("DTLS");
  expect(cleaned).toContain("Worktree");
  expect(cleaned).toContain("proverd");
  expect(cleaned).not.toContain("那个");
  expect(cleaned.toLowerCase()).not.toContain("you know");
});

it("preserves fillers when fillerCleanup is disabled while applying customWords", () => {
  const cleaned = cleanSpeechTranscript("um check work tree", {
    fillerCleanup: false,
    customWords: { "work tree": "Worktree" },
  });
  expect(cleaned).toBe("um check Worktree");
});

it("applies the longest term once with literal replacement text", () => {
  const customWords = { a: "bbbb", b: "cccc", "b b": "$&" };
  expect(cleanSpeechTranscript("A b b B", { customWords })).toBe("bbbb $& cccc");
});
