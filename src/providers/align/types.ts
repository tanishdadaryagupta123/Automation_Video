import type { AlignResult } from "../../types.js";

export interface AlignLine {
  id: string;
  text: string;
  /** Where this line starts in the concatenated narration track. */
  start: number;
  /** Where it ends. */
  end: number;
  /** Per-line wav, which aligners transcribe individually for accuracy. */
  file: string;
}

export interface AlignRequest {
  /** The concatenated narration track. */
  audioFile: string;
  lines: AlignLine[];
  /** Model hint, e.g. "base.en" for English or "base" for other languages. */
  model?: string;
  /** ISO code passed to the recogniser, e.g. "en" or "hi". */
  language?: string;
}

export interface AlignProvider {
  readonly name: string;
  align(req: AlignRequest): Promise<AlignResult>;
}

/**
 * Split a line of script into caption-visible tokens. Punctuation stays attached
 * so captions read naturally, and this is also the unit matched against ASR output.
 */
export function tokenize(text: string): string[] {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

/**
 * Lowercase and strip punctuation: the comparable form used when matching ASR
 * output to the script.
 *
 * Keeps any Unicode letter, number or combining mark rather than `[a-z0-9]`.
 *
 * Both halves matter. The ASCII-only form deletes non-Latin script entirely,
 * leaving every word as "" so all words compare equal. And `\p{M}` is required
 * as well as `\p{L}`: Devanagari vowel signs and anusvara are marks, not
 * letters, so without it "रावण" silently becomes "रवण".
 */
export function normalizeWord(word: string): string {
  return word.toLowerCase().replace(/[^\p{L}\p{N}\p{M}']/gu, "");
}
