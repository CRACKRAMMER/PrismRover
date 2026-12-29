import type { ApiProfile, SpeechDictationConfig } from "@prism-rover/protocol";

export type WordPair = readonly [string, string];
export interface SpeechDraft
  extends Omit<SpeechDictationConfig, "customWords" | "destinationRevision"> {
  words: WordPair[];
}

export function editSpeech(config: SpeechDictationConfig): SpeechDraft {
  const { destinationRevision: _target, customWords, ...fields } = config;
  return { ...fields, words: Object.entries(customWords) };
}

export function speechIssue(draft: SpeechDraft, target?: ApiProfile) {
  if (draft.mode !== "web_speech" && (draft.mode === "whisper_api" || draft.whisperProfileId)) {
    if (
      !target?.hasApiKey ||
      target.id !== draft.whisperProfileId ||
      target.protocol !== "openai_compat"
    )
      return "profile";
    if (
      !/^[a-z0-9._/:-]{1,128}$/i.test(draft.whisperModel.trim()) ||
      draft.whisperModel.includes("--")
    )
      return "model";
  }
  const lang = draft.language.trim();
  if (lang && (!/^[a-z][a-z0-9_-]{0,31}$/i.test(lang) || lang.includes("--"))) return "language";
  const keys = new Set<string>();
  if (draft.words.length > 200) return "terms";
  for (const [from, to] of draft.words) {
    if ([from, to].some((value) => !value.trim() || Array.from(value.trim()).length > 64))
      return "terms";
    const key = from.trim().toLowerCase();
    if (keys.has(key)) return "duplicate";
    keys.add(key);
  }
}

export function speechInput(draft: SpeechDraft, profile?: ApiProfile) {
  const { words, ...fields } = draft;
  const useProfile = fields.mode !== "web_speech" && !!fields.whisperProfileId;
  return {
    ...fields,
    language: fields.language.trim(),
    whisperProfileId: useProfile ? fields.whisperProfileId : "",
    whisperModel: useProfile ? fields.whisperModel.trim() : "whisper-1",
    expectedProfileUpdatedAt: useProfile ? profile?.updatedAt : undefined,
    customWords: Object.fromEntries(words.map(([from, to]) => [from.trim(), to.trim()])),
  };
}
