import { describe, expect, it } from "vitest";
import { alignSequences, transferTimings, type TimedToken } from "../src/providers/align/match.js";
import { estimateAlign } from "../src/providers/align/estimate.js";
import { tokenize } from "../src/providers/align/types.js";

const asr = (spec: Array<[string, number, number]>): TimedToken[] =>
  spec.map(([text, start, end]) => ({ text, start, end }));

/** Timings must only ever move forward, or the caption highlight jumps back. */
function expectMonotonic(tokens: TimedToken[]): void {
  for (let i = 0; i < tokens.length; i++) {
    expect(tokens[i]!.end).toBeGreaterThan(tokens[i]!.start);
    if (i > 0) expect(tokens[i]!.start).toBeGreaterThanOrEqual(tokens[i - 1]!.end - 1e-6);
  }
}

describe("transferTimings", () => {
  it("uses ASR timings but keeps the script's own wording", () => {
    // Captions must read as written -- punctuation and capitals intact --
    // while being timed by what was actually spoken.
    const script = tokenize("Three hearts, one body.");
    const heard = asr([
      ["three", 0.0, 0.4],
      ["hearts", 0.4, 0.9],
      ["one", 1.0, 1.3],
      ["body", 1.3, 1.8],
    ]);

    const result = transferTimings(script, heard, 0, 1.8);

    expect(result.map((t) => t.text)).toEqual(["Three", "hearts,", "one", "body."]);
    expect(result[0]!.start).toBeCloseTo(0.0, 2);
    expect(result[1]!.end).toBeCloseTo(0.9, 2);
    expectMonotonic(result);
  });

  it("interpolates words the recogniser missed", () => {
    const script = tokenize("one two three four");
    const heard = asr([
      ["one", 0.0, 0.3],
      ["four", 1.5, 1.8],
    ]);

    const result = transferTimings(script, heard, 0, 1.8);

    expect(result).toHaveLength(4);
    expectMonotonic(result);
    // The two unmatched words share the gap rather than collapsing onto a point.
    expect(result[2]!.start).toBeGreaterThan(result[1]!.start);
  });

  it("spreads words evenly when the recogniser returned nothing", () => {
    const result = transferTimings(tokenize("a b c d"), [], 2, 6);

    expect(result).toHaveLength(4);
    expect(result[0]!.start).toBeCloseTo(2, 5);
    expect(result.at(-1)!.end).toBeCloseTo(6, 5);
    expectMonotonic(result);
  });

  it("matches despite small recogniser variations", () => {
    const script = tokenize("octopuses have hearts");
    const heard = asr([
      ["octopus", 0.0, 0.5],
      ["have", 0.5, 0.8],
      ["heart", 0.8, 1.2],
    ]);

    const result = transferTimings(script, heard, 0, 1.2);

    expect(result[0]!.start).toBeCloseTo(0.0, 2);
    expect(result[2]!.end).toBeCloseTo(1.2, 2);
  });

  it("stays monotonic when ASR words overlap or run backwards", () => {
    const script = tokenize("one two three");
    const heard = asr([
      ["one", 0.0, 0.9],
      ["two", 0.4, 0.6],
      ["three", 0.5, 1.2],
    ]);

    expectMonotonic(transferTimings(script, heard, 0, 1.2));
  });

  it("ignores extra words the recogniser invented", () => {
    const script = tokenize("three hearts");
    const heard = asr([
      ["um", 0.0, 0.2],
      ["three", 0.2, 0.6],
      ["hearts", 0.6, 1.0],
    ]);

    const result = transferTimings(script, heard, 0, 1.0);

    expect(result.map((t) => t.text)).toEqual(["three", "hearts"]);
    expect(result[0]!.start).toBeCloseTo(0.2, 2);
  });

  it("returns nothing for an empty line", () => {
    expect(transferTimings([], asr([["x", 0, 1]]), 0, 1)).toEqual([]);
  });
});

describe("alignSequences", () => {
  it("pairs identical sequences one to one", () => {
    expect(alignSequences(["a", "b", "c"], ["a", "b", "c"])).toEqual([
      [0, 0],
      [1, 1],
      [2, 2],
    ]);
  });

  it("skips over an inserted token", () => {
    expect(alignSequences(["a", "c"], ["a", "b", "c"])).toEqual([
      [0, 0],
      [1, 2],
    ]);
  });

  it("returns no pairs when nothing corresponds", () => {
    expect(alignSequences(["a"], ["zzz"])).toEqual([]);
  });
});

describe("estimateAlign", () => {
  it("keeps every word inside its line's measured span", async () => {
    const provider = estimateAlign();
    const result = await provider.align({
      audioFile: "unused.wav",
      lines: [
        { id: "L01", text: "Short line here.", start: 0, end: 2, file: "a.wav" },
        { id: "L02", text: "Another line follows.", start: 2.5, end: 5, file: "b.wav" },
      ],
    });

    const first = result.words.filter((w) => w.lineId === "L01");
    expect(first[0]!.start).toBeCloseTo(0, 5);
    expect(first.at(-1)!.end).toBeCloseTo(2, 5);

    const second = result.words.filter((w) => w.lineId === "L02");
    expect(second[0]!.start).toBeCloseTo(2.5, 5);
    expect(second.at(-1)!.end).toBeCloseTo(5, 5);
  });

  it("gives longer words more time than short ones", async () => {
    const result = await estimateAlign().align({
      audioFile: "unused.wav",
      lines: [{ id: "L01", text: "extraordinary cat", start: 0, end: 3, file: "a.wav" }],
    });

    const [long, short] = result.words;
    expect(long!.end - long!.start).toBeGreaterThan(short!.end - short!.start);
  });
});
