import { describe, expect, it } from "vitest";
import {
  assTime,
  chunkWords,
  defaultAssOptions,
  escapeAss,
  renderAss,
} from "../src/video/captions-ass.js";
import type { Word } from "../src/types.js";

const words = (spec: Array<[string, number, number, string?]>): Word[] =>
  spec.map(([text, start, end, lineId]) => ({ text, start, end, lineId: lineId ?? "L01" }));

describe("chunkWords", () => {
  it("never mixes two narration lines in one chunk", () => {
    const input = words([
      ["one", 0, 0.3],
      ["two", 0.3, 0.6],
      ["three", 1.0, 1.3, "L02"],
    ]);

    const chunks = chunkWords(input, 4, 40);

    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.words.map((w) => w.text)).toEqual(["one", "two"]);
    expect(chunks[1]!.words.map((w) => w.text)).toEqual(["three"]);
  });

  it("respects the word budget", () => {
    const input = words(
      Array.from({ length: 9 }, (_, i) => [`w${i}`, i * 0.3, i * 0.3 + 0.3] as [string, number, number]),
    );

    for (const chunk of chunkWords(input, 3, 100)) {
      expect(chunk.words.length).toBeLessThanOrEqual(3);
    }
  });

  it("respects the character budget, which is what keeps captions on screen", () => {
    const input = words([
      ["extraordinarily", 0, 0.5],
      ["complicated", 0.5, 1.0],
      ["terminology", 1.0, 1.5],
    ]);

    for (const chunk of chunkWords(input, 4, 20)) {
      expect(chunk.text.length).toBeLessThanOrEqual(20);
    }
  });

  it("breaks after a sentence ends so a full stop never sits mid-caption", () => {
    const input = words([
      ["done.", 0, 0.4],
      ["next", 0.4, 0.8],
      ["word", 0.8, 1.2],
    ]);

    const chunks = chunkWords(input, 4, 60);

    expect(chunks[0]!.words.map((w) => w.text)).toEqual(["done."]);
  });

  it("takes chunk bounds from its first and last word", () => {
    const chunks = chunkWords(words([["a", 1.0, 1.4], ["b", 1.4, 2.2]]), 4, 60);

    expect(chunks[0]!.start).toBeCloseTo(1.0, 5);
    expect(chunks[0]!.end).toBeCloseTo(2.2, 5);
  });

  it("returns nothing for no words", () => {
    expect(chunkWords([])).toEqual([]);
  });
});

describe("renderAss", () => {
  const sample = chunkWords(
    words([
      ["Three", 0, 0.5],
      ["hearts.", 0.5, 1.0],
      ["One", 2.0, 2.4, "L02"],
      ["body.", 2.4, 3.0, "L02"],
    ]),
    4,
    40,
  );

  it("emits one event per word so exactly one word is highlighted at a time", () => {
    const ass = renderAss(sample);
    const events = ass.split("\n").filter((l) => l.startsWith("Dialogue:"));

    expect(events).toHaveLength(4);
  });

  it("enables wrapping, since unwrapped captions run off the frame", () => {
    // WrapStyle 2 disables wrapping entirely; that regression is invisible
    // until someone watches the video, so it is pinned here.
    expect(renderAss(sample)).toContain("WrapStyle: 0");
  });

  it("holds a caption across a short gap instead of blinking out", () => {
    const gapped = chunkWords(words([["end.", 0, 0.5], ["next", 0.6, 1.0, "L02"]]), 4, 40);
    const ass = renderAss(gapped);
    const first = ass.split("\n").find((l) => l.startsWith("Dialogue:"))!;

    // The first caption should persist to just before the second starts (0.59),
    // rather than disappearing at its own last word (0.50).
    expect(first).toContain("0:00:00.59");
  });

  it("clears captions through a long pause rather than holding them", () => {
    const paused = chunkWords(words([["end.", 0, 0.5], ["next", 4.0, 4.4, "L02"]]), 4, 40);
    const first = renderAss(paused).split("\n").find((l) => l.startsWith("Dialogue:"))!;

    expect(first).toContain("0:00:00.75");
  });

  it("keeps events in non-decreasing time order", () => {
    const ass = renderAss(sample);
    const starts = ass
      .split("\n")
      .filter((l) => l.startsWith("Dialogue:"))
      .map((l) => l.split(",")[1]!);

    expect([...starts].sort()).toEqual(starts);
  });

  it("highlights each word in turn", () => {
    const events = renderAss(sample).split("\n").filter((l) => l.startsWith("Dialogue:"));

    // Second event should colour "hearts." rather than "Three".
    expect(events[1]).toMatch(/\{\\c&H0000E5FF\}hearts\./);
  });
});

describe("renderAss headlines", () => {
  const sample = chunkWords(words([["Three", 0, 0.5], ["hearts.", 0.5, 1.0]]), 4, 40);

  it("renders the per-scene emphasis line at the top of the frame", () => {
    const ass = renderAss(sample, defaultAssOptions(), [
      { start: 0, end: 4, text: "THREE HEARTS" },
    ]);

    expect(ass).toContain("Style: Headline,");
    // \an8 is top-centre, clear of the captions pinned to the bottom.
    expect(ass).toMatch(/Dialogue:.*Headline.*\{\\an8/);
    expect(ass).toContain("THREE HEARTS");
  });

  it("skips scenes with no emphasis line rather than flashing an empty banner", () => {
    const ass = renderAss(sample, defaultAssOptions(), [
      { start: 0, end: 4, text: "   " },
      { start: 4, end: 8, text: "REAL ONE" },
    ]);

    const headlineEvents = ass
      .split("\n")
      .filter((l) => l.startsWith("Dialogue:") && l.includes("Headline"));

    expect(headlineEvents).toHaveLength(1);
    expect(headlineEvents[0]).toContain("REAL ONE");
  });

  it("ignores a headline with no duration", () => {
    const ass = renderAss(sample, defaultAssOptions(), [{ start: 3, end: 3, text: "ZERO" }]);
    expect(ass).not.toContain("ZERO");
  });

  it("emits no Headline events when none are supplied", () => {
    expect(renderAss(sample)).not.toMatch(/Dialogue:.*Headline/);
  });
});

describe("assTime", () => {
  it("formats as h:mm:ss.cc", () => {
    expect(assTime(0)).toBe("0:00:00.00");
    expect(assTime(5.25)).toBe("0:00:05.25");
    expect(assTime(61.5)).toBe("0:01:01.50");
    expect(assTime(3661.07)).toBe("1:01:01.07");
  });

  it("never emits a negative timestamp", () => {
    expect(assTime(-3)).toBe("0:00:00.00");
  });

  it("carries rounding into the next second", () => {
    expect(assTime(1.999)).toBe("0:00:02.00");
  });
});

describe("escapeAss", () => {
  it("neutralises override syntax so caption text cannot inject tags", () => {
    expect(escapeAss("{\\b1}bold")).toBe("\\{\\\\b1\\}bold");
  });

  it("converts newlines to ASS line breaks", () => {
    expect(escapeAss("a\nb")).toBe("a\\Nb");
  });
});
