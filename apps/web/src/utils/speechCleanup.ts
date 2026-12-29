/**
 * Client-side CN/EN filler-word cleanup and technical glossary normalization
 * (mirrors `crates/rover-agent/src/speech.rs` so Web Speech live dictation
 * cleans instantaneously before insertion into Composer).
 */

export const DEFAULT_SPEECH_GLOSSARY: Record<string, string> = {
  "prism rover": "PrismRover",
  "prover d": "proverd",
  "prover coord": "prover-coord",
  "work tree": "Worktree",
  "web rtc": "WebRTC",
  "d t l s": "DTLS",
  "s q lite": "SQLite",
  "f t s 5": "FTS5",
  "m c p": "MCP",
  "t s net": "tsnet",
  "tail scale": "Tailscale",
  "zero tier": "ZeroTier",
};

const EN_FILLERS_RE = /\b(?:um+|uh+|er+|ah+|you know|sort of|kind of)\b[,\s]*/gi;
const ZH_FILLERS_RE = /(?:嗯+|啊+|呃+|那个|就是说|然后呢|怎么说呢)[，,、\s]*/g;
const MULTI_SPACE_RE = /[ \t]{2,}/g;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function cleanSpeechTranscript(
  raw: string,
  options?: {
    fillerCleanup?: boolean;
    customWords?: Record<string, string>;
  },
): string {
  let text = raw.trim();
  if (!text) return "";
  const fillerCleanup = options?.fillerCleanup ?? true;
  if (fillerCleanup) {
    text = text.replace(EN_FILLERS_RE, " ");
    text = text.replace(ZH_FILLERS_RE, "");
  }
  const glossary = options?.customWords ?? DEFAULT_SPEECH_GLOSSARY;
  // The host uses a single pass with longest phrases first. In particular,
  // never feed a glossary entry back into a subsequent replacement.
  const words = new Map<string, string>();
  for (const [wrong, right] of Object.entries(glossary)) {
    const w = wrong.trim().toLowerCase();
    const r = right.trim();
    if (w && r && [...w].length <= 64 && [...r].length <= 64 && !words.has(w)) words.set(w, r);
    if (words.size === 200) break;
  }
  if (words.size) {
    const pattern = [...words.keys()].sort((a, b) => b.length - a.length).map(escapeRegex).join("|");
    text = text.replace(new RegExp(pattern, "giu"), hit => words.get(hit.toLowerCase()) ?? hit);
  }
  return text.replace(MULTI_SPACE_RE, " ").trim();
}
