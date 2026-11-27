import { describe, expect, it } from "vitest";
import { isReciteMode, parseVerses, selectEpisode } from "../src/pipeline/verses.js";
import { checkDuration, checkQuotations } from "../src/qc/checks.js";
import { video } from "../src/config.js";
import type { NarrationLine } from "../src/types.js";

const CHALISA = `# Hanuman Chalisa — Tulsidas. Public domain.
# One verse per line.
श्री गुरु चरन सरोज रज, निज मनु मुकुरु सुधारि।
बरनउँ रघुबर बिमल जसु, जो दायकु फल चारि।

# Chaupai
जय हनुमान ज्ञान गुन सागर, जय कपीस तिहुँ लोक उजागर।
राम दूत अतुलित बल धामा, अंजनि पुत्र पवनसुत नामा।
महाबीर बिक्रम बजरंगी, कुमति निवार सुमति के संगी।`;

describe("parseVerses", () => {
  it("takes one verse per line and drops comments and blanks", () => {
    const verses = parseVerses(CHALISA);

    expect(verses).toHaveLength(5);
    expect(verses[0]).toBe("श्री गुरु चरन सरोज रज, निज मनु मुकुरु सुधारि।");
    expect(verses.some((v) => v.startsWith("#"))).toBe(false);
  });

  it("never splits or reflows a verse, so the text stays as written", () => {
    // Regrouping someone's scripture on punctuation would silently change what
    // is recited, so line breaks in the file are authoritative.
    const verses = parseVerses("पहला। दूसरा। तीसरा।");
    expect(verses).toEqual(["पहला। दूसरा। तीसरा।"]);
  });

  it("returns nothing for an empty or comment-only file", () => {
    expect(parseVerses("")).toEqual([]);
    expect(parseVerses("# only a comment\n\n")).toEqual([]);
  });
});

describe("selectEpisode", () => {
  const verses = parseVerses(CHALISA);

  it("returns the right slice and reports the series position", () => {
    const ep = selectEpisode(verses, 2, 2);

    expect(ep.verses).toHaveLength(2);
    expect(ep.from).toBe(3);
    expect(ep.to).toBe(4);
    expect(ep.total).toBe(5);
    expect(ep.episodes).toBe(3);
  });

  it("gives the final episode whatever remains", () => {
    const ep = selectEpisode(verses, 3, 2);

    expect(ep.verses).toHaveLength(1);
    expect(ep.from).toBe(5);
    expect(ep.to).toBe(5);
  });

  it("covers every verse exactly once across the whole series", () => {
    const seen: string[] = [];
    for (let e = 1; e <= 3; e++) seen.push(...selectEpisode(verses, e, 2).verses);

    expect(seen).toEqual(verses);
  });

  it("rejects an episode past the end rather than producing an empty video", () => {
    expect(() => selectEpisode(verses, 9, 2)).toThrow(/out of range/);
    expect(() => selectEpisode(verses, 0, 2)).toThrow(/out of range/);
  });

  it("rejects an empty text", () => {
    expect(() => selectEpisode([], 1, 4)).toThrow(/no verses/);
  });
});

describe("isReciteMode", () => {
  it("identifies the modes whose narration is quoted verbatim", () => {
    expect(isReciteMode("recite")).toBe(true);
    expect(isReciteMode("recite-explain")).toBe(true);
    expect(isReciteMode("explainer")).toBe(false);
    expect(isReciteMode("story")).toBe(false);
  });
});

describe("checkQuotations", () => {
  const line = (id: string, text: string, quoted: boolean): NarrationLine => ({
    id,
    role: "context",
    text,
    quoted,
    onScreenText: "",
    visualBrief: "x",
    sourceIds: ["T1"],
    factual: !quoted,
  });

  it("passes when every quoted line matches the source exactly", () => {
    const lines = [
      line("L01", "जय हनुमान ज्ञान गुन सागर, जय कपीस तिहुँ लोक उजागर।", true),
      line("L02", "A meaning written by the model.", false),
    ];

    expect(checkQuotations(lines, CHALISA)[0]!.status).toBe("pass");
  });

  it("fails when a quoted line was altered, however slightly", () => {
    // The whole point of the recite modes is that scripture is not rewritten,
    // so a silent normalisation has to be caught mechanically.
    const lines = [line("L01", "जय हनुमान ज्ञान गुन सागर", true)];

    const check = checkQuotations(lines, CHALISA)[0]!;
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("L01");
  });

  it("ignores lines the model legitimately wrote", () => {
    const lines = [line("L01", "Freely written narration.", false)];
    expect(checkQuotations(lines, CHALISA)).toEqual([]);
  });

  it("is silent when there is nothing quoted", () => {
    expect(checkQuotations([], CHALISA)).toEqual([]);
  });
});

describe("checkDuration against the run's own target", () => {
  const info = (durationSeconds: number) => ({
    durationSeconds,
    width: video.width,
    height: video.height,
    fps: video.fps,
    videoCodec: "h264",
    audioCodec: "aac",
    audioChannels: 2,
    audioRate: 48000,
    formatName: "mov,mp4",
  });

  it("accepts a short recitation reel that matches its own target", () => {
    // 13s is broken for a 45s explainer and perfectly normal for a four-verse
    // reel, so the target is what decides.
    expect(checkDuration(info(13), 15).status).toBe("pass");
  });

  it("still fails anything too short to be a reel at all", () => {
    expect(checkDuration(info(6), 15).status).toBe("fail");
  });

  it("warns when the result is far from what was asked for", () => {
    expect(checkDuration(info(13), 45).status).toBe("warn");
  });

  it("fails past the platform ceiling", () => {
    expect(checkDuration(info(120), 90).status).toBe("fail");
  });
});
