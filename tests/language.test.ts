import { describe, expect, it } from "vitest";
import { languageProfile, languages } from "../src/config.js";
import { normalizeWord, tokenize } from "../src/providers/align/types.js";
import { transferTimings } from "../src/providers/align/match.js";
import { chunkWords, defaultAssOptions, renderAss } from "../src/video/captions-ass.js";
import { checkCaptions } from "../src/qc/checks.js";
import type { CaptionChunk, Word } from "../src/types.js";

const HINDI_LINE = "रावण की असली लंका समुद्र के नीचे है";

describe("languageProfile", () => {
  it("returns a Devanagari-capable font for Hindi", () => {
    // Arial has no Devanagari glyphs, so this is the difference between
    // readable captions and a row of empty boxes.
    expect(languageProfile("hi").fontName).toBe("Nirmala UI");
    expect(languageProfile("en").fontName).toBe("Arial");
  });

  it("never pairs a non-English language with an English-only speech model", () => {
    for (const [code, profile] of Object.entries(languages)) {
      if (code !== "en") {
        expect(profile.whisperModel.endsWith(".en")).toBe(false);
      }
    }
  });

  it("gives each language its own default voice", () => {
    expect(languageProfile("hi").defaultVoice).toMatch(/^h[fm]_/);
    expect(languageProfile("en").defaultVoice).toMatch(/^[ab][fm]_/);
  });

  it("rejects an unknown language rather than silently using English", () => {
    expect(() => languageProfile("xx")).toThrow(/unknown language/);
  });
});

describe("normalizeWord with non-Latin script", () => {
  it("preserves Devanagari instead of deleting it", () => {
    // The old ASCII-only regex reduced every Hindi word to "", which made all
    // words compare equal and destroyed caption alignment.
    expect(normalizeWord("रावण")).toBe("रावण");
    expect(normalizeWord("लंका।")).toBe("लंका");
  });

  it("still strips punctuation and lowercases Latin text", () => {
    expect(normalizeWord("Octopus,")).toBe("octopus");
  });

  it("distinguishes different Hindi words", () => {
    expect(normalizeWord("रावण")).not.toBe(normalizeWord("लंका"));
  });
});

describe("Hindi caption pipeline", () => {
  const hindiWords = (): Word[] =>
    tokenize(HINDI_LINE).map((text, i) => ({
      text,
      start: i * 0.4,
      end: i * 0.4 + 0.4,
      lineId: "L01",
    }));

  it("chunks Devanagari within the Hindi character budget", () => {
    const profile = languageProfile("hi");
    const chunks = chunkWords(hindiWords(), profile.maxWordsPerChunk, profile.maxCharsPerChunk);

    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.words.length).toBeLessThanOrEqual(profile.maxWordsPerChunk);
    }
  });

  it("styles the subtitle file with the Devanagari font", () => {
    const chunks = chunkWords(hindiWords(), 4, 22);
    const ass = renderAss(chunks, defaultAssOptions(languageProfile("hi")));

    expect(ass).toContain("Nirmala UI");
    expect(ass).toContain("रावण");
  });

  it("uses no letter spacing on the headline, which would break the script", () => {
    // Tracking separates a Devanagari consonant from its matras, and libass
    // then draws the orphaned marks on dotted placeholder circles.
    expect(languageProfile("hi").headlineSpacing).toBe(0);

    const ass = renderAss(
      chunkWords(hindiWords(), 4, 22),
      defaultAssOptions(languageProfile("hi")),
      [{ start: 0, end: 3, text: "कहाँ थी लंका?" }],
    );
    const headlineStyle = ass.split("\n").find((l) => l.startsWith("Style: Headline"))!;

    // V4+ style fields: Name, Fontname, Fontsize, 4 colours, Bold, Italic,
    // Underline, StrikeOut, ScaleX, ScaleY, Spacing -> index 13.
    expect(headlineStyle.replace("Style: ", "").split(",")[13]).toBe("0");
  });

  it("still allows tracking for Latin headlines", () => {
    expect(languageProfile("en").headlineSpacing).toBeGreaterThan(0);
  });

  it("keeps Devanagari intact through timing transfer", () => {
    const script = tokenize(HINDI_LINE);
    const asr = script.map((text, i) => ({ text, start: i * 0.4, end: i * 0.4 + 0.4 }));

    const result = transferTimings(script, asr, 0, script.length * 0.4);

    expect(result.map((t) => t.text)).toEqual(script);
    expect(result[0]!.text).toBe("रावण");
  });

  it("applies the Hindi width budget to the QC width check", () => {
    const profile = languageProfile("hi");
    const chunk: CaptionChunk = {
      index: 0,
      start: 0,
      end: 2,
      text: "रावण".repeat(12),
      words: [{ text: "रावण", start: 0, end: 2, lineId: "L01" }],
    };

    const width = checkCaptions([chunk], 30, profile).find((c) => c.id === "captions.width");
    expect(width?.status).toBe("warn");
  });
});
