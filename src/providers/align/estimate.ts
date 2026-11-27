import type { AlignResult, LineTiming, Word } from "../../types.js";
import { normalizeWord, tokenize, type AlignProvider, type AlignRequest } from "./types.js";

/**
 * Derives word timings without ASR, by distributing each line's known duration
 * across its words in proportion to how long each takes to say.
 *
 * This is the free, instant fallback. It is accurate to roughly a syllable, which
 * is good enough for development and for the offline mock run, but real captions
 * should use the whisper provider: estimated timings drift audibly within a line
 * and word-level caption highlighting is where that drift is most visible.
 */
export function estimateAlign(): AlignProvider {
  return {
    name: "estimate",

    async align(req: AlignRequest): Promise<AlignResult> {
      const words: Word[] = [];
      const lineTimings: LineTiming[] = [];

      for (const line of req.lines) {
        lineTimings.push({ lineId: line.id, start: line.start, end: line.end });

        const tokens = tokenize(line.text);
        if (!tokens.length) continue;

        const weights = tokens.map(weightOf);
        const total = weights.reduce((a, b) => a + b, 0) || tokens.length;
        const span = Math.max(0.05, line.end - line.start);

        let cursor = line.start;
        tokens.forEach((token, i) => {
          const share = (weights[i]! / total) * span;
          const start = cursor;
          const end = i === tokens.length - 1 ? line.end : Math.min(line.end, cursor + share);
          words.push({ text: token, start, end, lineId: line.id });
          cursor = end;
        });
      }

      const totalSeconds = lineTimings.at(-1)?.end ?? 0;
      return { provider: "estimate", words, lineTimings, totalSeconds };
    },
  };
}

/**
 * Relative time a word occupies when spoken. Syllable count tracks speech
 * duration far better than character count, and trailing punctuation earns a
 * pause because narrators breathe there.
 */
function weightOf(token: string): number {
  const bare = normalizeWord(token);
  const syllables = countSyllables(bare);
  const pause = /[,;:]$/.test(token) ? 0.5 : /[.!?]$/.test(token) ? 0.8 : 0;
  return Math.max(0.6, syllables) + pause;
}

/** Cheap English syllable estimate: vowel groups, with a silent-e correction. */
export function countSyllables(word: string): number {
  if (!word) return 1;
  const groups = word.match(/[aeiouy]+/g);
  if (!groups) return 1;
  let count = groups.length;
  if (word.length > 2 && word.endsWith("e") && !/[aeiouy]e$/.test(word)) count--;
  return Math.max(1, count);
}
