import { expect, it } from "vitest";
import { speechIssue, editSpeech, speechInput } from "./dictation.logic";

const draft = editSpeech({
  mode: "hybrid",
  configRevision: "r1",
  destinationRevision: "before",
  whisperProfileId: "",
  whisperModel: "whisper-1",
  language: "",
  fillerCleanup: true,
  customWords: {},
});
it("does not send stale destination data for system dictation", () => {
  const payload = speechInput({ ...draft, mode: "web_speech", whisperProfileId: "old" });
  expect(payload).not.toHaveProperty("destinationRevision");
  expect(payload).toMatchObject({ whisperProfileId: "", configRevision: "r1" });
  expect(speechIssue({ ...draft, mode: "whisper_api" })).toBe("profile");
});
it("validates duplicate and incomplete terms, language and literal keys", () => {
  expect(
    speechIssue({
      ...draft,
      words: [
        ["ch", "a"],
        ["CH ", "b"],
      ],
    }),
  ).toBe("duplicate");
  expect(speechIssue({ ...draft, words: [["", "b"]] })).toBe("terms");
  expect(speechIssue({ ...draft, language: "zh--CN" })).toBe("language");
  expect(speechInput({ ...draft, words: [["__proto__", "$&"]] }).customWords["__proto__"]).toBe(
    "$&",
  );
});
