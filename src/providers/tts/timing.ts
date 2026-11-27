/**
 * Narration pace used when no real audio exists yet (script length estimates and
 * the mock TTS provider). 2.6 words/second is typical for clear short-form
 * narration; faster reads lose retention on information-dense facts.
 */
export const WORDS_PER_SECOND = 2.6;

/** Minimum clip length, so very short lines still get room to land. */
const MIN_SECONDS = 0.55;

export function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/**
 * Estimated spoken duration. Punctuation adds pause time, because a narrator
 * breathes at commas and full stops and ignoring that drifts the whole timeline.
 */
export function estimateSpokenSeconds(text: string, speed = 1): number {
  const words = countWords(text);
  if (words === 0) return MIN_SECONDS;

  const base = words / WORDS_PER_SECOND;
  const commas = (text.match(/[,;:]/g) ?? []).length;
  const stops = (text.match(/[.!?]/g) ?? []).length;
  const pauses = commas * 0.12 + stops * 0.2;

  return Math.max(MIN_SECONDS, (base + pauses) / (speed || 1));
}

/** Total estimated duration of a set of lines, including the gaps between them. */
export function estimateTotalSeconds(texts: string[], gapSeconds: number, speed = 1): number {
  const spoken = texts.reduce((sum, t) => sum + estimateSpokenSeconds(t, speed), 0);
  return spoken + Math.max(0, texts.length - 1) * gapSeconds;
}
