import { normalizeWord } from "./types.js";

export interface TimedToken {
  text: string;
  start: number;
  end: number;
}

/**
 * Transfer ASR timings onto the words as they are *written* in the script.
 *
 * Captions must show the script's spelling, punctuation and capitalisation, but
 * only the ASR knows when each word was actually spoken. So the two sequences are
 * aligned and the timings moved across. Where the ASR dropped, merged or invented
 * a word, the gap is filled by interpolating between the nearest confident
 * anchors, which keeps the captions monotonic instead of jumping.
 */
export function transferTimings(
  scriptTokens: string[],
  asr: TimedToken[],
  lineStart: number,
  lineEnd: number,
): TimedToken[] {
  if (scriptTokens.length === 0) return [];

  if (asr.length === 0) {
    return spread(scriptTokens, lineStart, lineEnd);
  }

  const pairs = alignSequences(
    scriptTokens.map(normalizeWord),
    asr.map((a) => normalizeWord(a.text)),
  );

  // Seed every script token that matched an ASR token with its real timing.
  const out: Array<TimedToken | null> = scriptTokens.map(() => null);
  for (const [si, ai] of pairs) {
    const source = asr[ai];
    if (!source) continue;
    out[si] = { text: scriptTokens[si]!, start: source.start, end: source.end };
  }

  return fillGaps(out, scriptTokens, lineStart, lineEnd);
}

/** Evenly distribute tokens across a span, used when there is nothing to match. */
function spread(tokens: string[], start: number, end: number): TimedToken[] {
  const span = Math.max(0.05, end - start);
  const each = span / tokens.length;
  return tokens.map((text, i) => ({
    text,
    start: start + i * each,
    end: start + (i + 1) * each,
  }));
}

/**
 * Interpolate timings for script tokens the ASR did not match, between the
 * surrounding matched anchors.
 */
function fillGaps(
  slots: Array<TimedToken | null>,
  scriptTokens: string[],
  lineStart: number,
  lineEnd: number,
): TimedToken[] {
  const n = slots.length;

  // Anchor the ends so interpolation always has something to work from.
  const firstMatch = slots.findIndex((s) => s !== null);
  const lastMatch = findLastIndex(slots, (s) => s !== null);

  const startBound = firstMatch === -1 ? lineStart : Math.min(lineStart, slots[firstMatch]!.start);
  const endBound = lastMatch === -1 ? lineEnd : Math.max(lineEnd, slots[lastMatch]!.end);

  const result = new Array<TimedToken>(n);

  // Walk left to right, filling each run of unmatched tokens in one go so the
  // run shares the gap between its surrounding anchors.
  let i = 0;
  while (i < n) {
    const slot = slots[i];
    if (slot) {
      result[i] = slot;
      i++;
      continue;
    }

    let runEnd = i;
    while (runEnd < n && !slots[runEnd]) runEnd++;

    const prevEnd = i > 0 ? result[i - 1]!.end : startBound;
    const nextStart = runEnd < n ? slots[runEnd]!.start : endBound;

    const count = runEnd - i;
    const span = Math.max(0.05 * count, nextStart - prevEnd);
    const each = span / count;

    for (let j = 0; j < count; j++) {
      result[i + j] = {
        text: scriptTokens[i + j]!,
        start: prevEnd + j * each,
        end: prevEnd + (j + 1) * each,
      };
    }

    i = runEnd;
  }

  return enforceMonotonic(result, startBound, endBound);
}

/**
 * Captions look broken the moment a word starts before the previous one ended,
 * so timings are forced forward-only and clamped into the line's span.
 */
function enforceMonotonic(tokens: TimedToken[], start: number, end: number): TimedToken[] {
  const minWord = 0.06;
  let cursor = start;

  const out = tokens.map((t) => {
    const s = Math.max(cursor, Math.min(t.start, end - minWord));
    const e = Math.max(s + minWord, Math.min(t.end, end));
    cursor = e;
    return { text: t.text, start: s, end: e };
  });

  // If clamping pushed the last word past the line end, compress proportionally.
  const last = out.at(-1);
  if (last && last.end > end && out.length > 0) {
    const scale = (end - start) / Math.max(0.001, last.end - start);
    return out.map((t) => ({
      text: t.text,
      start: start + (t.start - start) * scale,
      end: start + (t.end - start) * scale,
    }));
  }

  return out;
}

/**
 * Needleman-Wunsch alignment over two token sequences, returning matched index
 * pairs. Sequences here are one spoken line long (a dozen words or so), so the
 * quadratic cost is irrelevant and exactness is worth more than speed.
 */
export function alignSequences(a: string[], b: string[]): Array<[number, number]> {
  const n = a.length;
  const m = b.length;
  const GAP = -1;
  const MATCH = 2;
  const MISMATCH = -1;

  // score[i][j] = best score aligning a[0..i) with b[0..j)
  const score: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 1; i <= n; i++) score[i]![0] = i * GAP;
  for (let j = 1; j <= m; j++) score[0]![j] = j * GAP;

  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const same = a[i - 1] === b[j - 1];
      // Near-matches (plural s, trailing punctuation already stripped) count as
      // a partial hit so ASR variants still anchor.
      const sim = same ? MATCH : similar(a[i - 1]!, b[j - 1]!) ? 1 : MISMATCH;
      score[i]![j] = Math.max(
        score[i - 1]![j - 1]! + sim,
        score[i - 1]![j]! + GAP,
        score[i]![j - 1]! + GAP,
      );
    }
  }

  const pairs: Array<[number, number]> = [];
  let i = n;
  let j = m;

  while (i > 0 && j > 0) {
    const same = a[i - 1] === b[j - 1];
    const sim = same ? MATCH : similar(a[i - 1]!, b[j - 1]!) ? 1 : MISMATCH;
    if (score[i]![j] === score[i - 1]![j - 1]! + sim) {
      if (same || similar(a[i - 1]!, b[j - 1]!)) pairs.push([i - 1, j - 1]);
      i--;
      j--;
    } else if (score[i]![j] === score[i - 1]![j]! + GAP) {
      i--;
    } else {
      j--;
    }
  }

  return pairs.reverse();
}

/** True for words close enough that one is plainly the ASR's rendering of the other. */
function similar(x: string, y: string): boolean {
  if (!x || !y) return false;
  if (x === y) return true;
  if (x.length >= 4 && y.length >= 4) {
    if (x.startsWith(y) || y.startsWith(x)) return true;
  }
  // One edit apart covers plurals and tense differences.
  return levenshteinAtMost1(x, y);
}

function levenshteinAtMost1(x: string, y: string): boolean {
  if (Math.abs(x.length - y.length) > 1) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < short.length && j < long.length) {
    if (short[i] === long[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (short.length === long.length) {
      i++;
      j++;
    } else {
      j++;
    }
  }
  return edits + (long.length - j) + (short.length - i) <= 1;
}

function findLastIndex<T>(arr: T[], pred: (v: T) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i--) if (pred(arr[i]!)) return i;
  return -1;
}
