import { captions as capCfg, languages, video, type LanguageProfile } from "../config.js";
import type { CaptionChunk, Word } from "../types.js";

/**
 * Group words into short on-screen chunks.
 *
 * Chunks never span two narration lines, break at sentence punctuation, and stay
 * within both a word and a character budget — long chunks are the main cause of
 * captions wrapping to three lines and covering the picture on a phone.
 */
export function chunkWords(
  words: Word[],
  maxWords: number = languages["en"]!.maxWordsPerChunk,
  maxChars: number = languages["en"]!.maxCharsPerChunk,
): CaptionChunk[] {
  const chunks: CaptionChunk[] = [];
  let current: Word[] = [];

  const flush = () => {
    if (!current.length) return;
    const text = current.map((w) => w.text).join(" ");
    chunks.push({
      index: chunks.length,
      start: current[0]!.start,
      end: current.at(-1)!.end,
      words: current,
      text,
    });
    current = [];
  };

  for (const word of words) {
    const sameLine = current.length === 0 || current[0]!.lineId === word.lineId;
    const candidateChars = [...current.map((w) => w.text), word.text].join(" ").length;
    const full = current.length >= maxWords || (current.length > 0 && candidateChars > maxChars);

    // A particle or postposition ("जी", "है।", "में") belongs to the word before
    // it; starting a caption with one reads as a broken phrase. Let it overrun
    // the limit by one word instead.
    if (!sameLine || (full && !(isClitic(word.text) && current.length <= maxWords))) {
      flush();
    }

    current.push(word);

    // A full stop inside a chunk reads badly; end the chunk on the punctuation.
    if (/[.!?।॥]$/.test(word.text)) flush();
  }
  flush();

  return absorbOrphans(chunks, maxChars);
}

/**
 * Hindi particles, postpositions and auxiliaries that never stand alone, and
 * the English words that read badly at the start of a caption.
 */
const CLITICS = new Set([
  "जी", "है", "हैं", "था", "थी", "थे", "हो", "ही", "भी", "ने", "को", "का", "की", "के",
  "में", "से", "पर", "तक", "गया", "गई", "गए", "दिया", "लिया",
]);

export function isClitic(text: string): boolean {
  return CLITICS.has(text.replace(/[।॥.,!?;:"'“”‘’…]+$/u, ""));
}

/**
 * A one-word chunk at the end of a line ("है।" alone on screen) folds back into
 * the chunk before it when they share a line and the result still fits.
 */
function absorbOrphans(chunks: CaptionChunk[], maxChars: number): CaptionChunk[] {
  const out: CaptionChunk[] = [];
  for (const chunk of chunks) {
    const prev = out.at(-1);
    const orphan = chunk.words.length === 1 && chunk.text.length <= 6;
    if (prev && orphan && prev.words[0]!.lineId === chunk.words[0]!.lineId && prev.text.length + 1 + chunk.text.length <= maxChars + 6) {
      prev.words = [...prev.words, ...chunk.words];
      prev.text = `${prev.text} ${chunk.text}`;
      prev.end = chunk.end;
      continue;
    }
    out.push({ ...chunk, index: out.length });
  }
  return out;
}

/** A pause longer than this clears the captions instead of holding them. */
const LONG_PAUSE_SECONDS = 0.7;

/** A short emphasis line held at the top of the frame for a whole scene. */
export interface Headline {
  start: number;
  end: number;
  text: string;
}

export interface AssOptions {
  width: number;
  height: number;
  fontName: string;
  fontSize: number;
  primaryColour: string;
  highlightColour: string;
  outlineColour: string;
  outlineWidth: number;
  marginBottom: number;
  marginSide: number;
  /** Distance from the top edge for the emphasis line. */
  headlineMarginTop: number;
  /** Letter spacing for the headline; 0 for scripts with combining marks. */
  headlineSpacing: number;
}

/**
 * Caption styling for a language. The font matters most: Arial has no
 * Devanagari glyphs, so a Hindi video styled with it renders empty boxes.
 */
export function defaultAssOptions(profile: LanguageProfile = languages["en"]!): AssOptions {
  return {
    width: video.width,
    height: video.height,
    fontName: profile.fontName,
    fontSize: profile.fontSize,
    primaryColour: capCfg.primaryColour,
    highlightColour: capCfg.highlightColour,
    outlineColour: capCfg.outlineColour,
    outlineWidth: capCfg.outlineWidth,
    marginBottom: capCfg.marginBottom,
    marginSide: capCfg.marginSide,
    headlineMarginTop: capCfg.headlineMarginTop,
    headlineSpacing: profile.headlineSpacing,
  };
}

/**
 * Render chunks as an ASS subtitle file with the spoken word highlighted.
 *
 * Each word gets its own Dialogue event carrying the whole chunk text, with that
 * word colour-overridden. That is deliberate: it is more verbose than `\k`
 * karaoke tags but renders identically everywhere libass runs, whereas `\k`
 * combined with colour changes is inconsistently supported.
 */
export function renderAss(
  chunks: CaptionChunk[],
  opts: AssOptions = defaultAssOptions(),
  headlines: Headline[] = [],
): string {
  const header = [
    "[Script Info]",
    "; Generated by automationvideo",
    "ScriptType: v4.00+",
    `PlayResX: ${opts.width}`,
    `PlayResY: ${opts.height}`,
    // WrapStyle 0 = balanced automatic wrapping. Style 2 disables wrapping
    // entirely, which silently runs long captions off both edges of the frame.
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    "YCbCr Matrix: TV.709",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, " +
      "BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, " +
      "BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    // Alignment 2 = bottom-centre; MarginV lifts it clear of platform UI.
    `Style: Caption,${opts.fontName},${opts.fontSize},${opts.primaryColour},&H000000FF,` +
      `${opts.outlineColour},&H96000000,-1,0,0,0,100,100,0,0,1,${opts.outlineWidth},2,2,` +
      `${opts.marginSide},${opts.marginSide},${opts.marginBottom},1`,
    // Alignment 8 = top-centre, clear of the captions at the bottom.
    `Style: Headline,${opts.fontName},${Math.round(opts.fontSize * 1.15)},${opts.highlightColour},` +
      `&H000000FF,${opts.outlineColour},&H96000000,-1,0,0,0,100,100,${opts.headlineSpacing},0,1,` +
      `${opts.outlineWidth + 2},3,8,${opts.marginSide},${opts.marginSide},${opts.headlineMarginTop},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];

  const events: string[] = [];

  // Headlines first so they sit on the lower layer; captions stay on top.
  for (const headline of headlines) {
    const text = headline.text.trim();
    if (!text || headline.end <= headline.start) continue;
    events.push(
      `Dialogue: 0,${assTime(headline.start)},${assTime(headline.end)},Headline,,0,0,0,,` +
        `{\\an8\\fad(220,220)}${escapeAss(text)}`,
    );
  }

  chunks.forEach((chunk, ci) => {
    const nextChunkStart = chunks[ci + 1]?.start ?? Infinity;

    // Hold the chunk until the next one appears, so the screen never blinks
    // empty for a few frames between sentences. Only a genuinely long pause
    // clears the captions, where the blank is deliberate rather than a flicker.
    const gapToNext = nextChunkStart - chunk.end;
    const held = gapToNext < LONG_PAUSE_SECONDS ? nextChunkStart - 0.01 : chunk.end + 0.25;
    const chunkEnd = Math.max(chunk.end, Math.min(held, nextChunkStart - 0.01));

    chunk.words.forEach((word, wi) => {
      const isLast = wi === chunk.words.length - 1;
      // The highlight hands off at the next word's start, so there is never a
      // frame where no word is highlighted.
      const start = word.start;
      const end = isLast ? Math.max(chunkEnd, word.end) : chunk.words[wi + 1]!.start;
      if (end <= start) return;

      const text = chunk.words
        .map((w, i) =>
          i === wi
            ? `{\\c${opts.highlightColour}}${escapeAss(w.text)}{\\c${opts.primaryColour}}`
            : escapeAss(w.text),
        )
        .join(" ");

      events.push(
        `Dialogue: 0,${assTime(start)},${assTime(end)},Caption,,0,0,0,,{\\an2}${text}`,
      );
    });
  });

  return [...header, ...events, ""].join("\n");
}

/** ASS timestamps are h:mm:ss.cc with exactly two decimal places. */
export function assTime(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const totalCs = Math.round(clamped * 100);
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const s = totalSec % 60;
  const m = Math.floor(totalSec / 60) % 60;
  const h = Math.floor(totalSec / 3600);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${h}:${pad(m)}:${pad(s)}.${pad(cs)}`;
}

/** Braces and backslashes are override syntax in ASS, so they must be neutralised. */
export function escapeAss(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/\{/g, "\\{")
    .replace(/\}/g, "\\}")
    .replace(/\n/g, "\\N");
}
