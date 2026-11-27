import { describe, expect, it } from "vitest";
import {
  checkAssets,
  checkAudioVideoSync,
  checkBlackFrames,
  checkCaptions,
  checkDuration,
  checkFacts,
  checkFormat,
  checkLoudness,
  summarize,
} from "../src/qc/checks.js";
import { classifyDomain } from "../src/providers/search/types.js";
import {
  isOpenLicense,
  keywordsFromBrief,
  relevanceScore,
  scoreCandidate,
} from "../src/providers/media/types.js";
import { video } from "../src/config.js";
import type { CaptionChunk, MediaCandidate, QcCheck, Scene, SceneAsset } from "../src/types.js";

const info = (over: Partial<Parameters<typeof checkFormat>[0]> = {}) => ({
  durationSeconds: 42,
  width: video.width,
  height: video.height,
  fps: video.fps,
  videoCodec: "h264",
  audioCodec: "aac",
  audioChannels: 2,
  audioRate: 48000,
  formatName: "mov,mp4",
  ...over,
});

const statusOf = (checks: QcCheck[], id: string) => checks.find((c) => c.id === id)?.status;

describe("format checks", () => {
  it("passes a correct vertical render", () => {
    expect(checkFormat(info()).every((c) => c.status === "pass")).toBe(true);
  });

  it("fails a landscape render", () => {
    expect(statusOf(checkFormat(info({ width: 1920, height: 1080 })), "format.size")).toBe("fail");
  });

  it("fails when the audio track is missing entirely", () => {
    expect(statusOf(checkFormat(info({ audioCodec: null })), "format.acodec")).toBe("fail");
  });

  it("tolerates ffprobe rounding the frame rate", () => {
    expect(statusOf(checkFormat(info({ fps: 29.97 })), "format.fps")).toBe("pass");
  });
});

describe("checkDuration", () => {
  it("accepts a short-form length", () => {
    expect(checkDuration(info({ durationSeconds: 45 })).status).toBe("pass");
  });

  it("rejects a video that is too short or too long", () => {
    expect(checkDuration(info({ durationSeconds: 5 })).status).toBe("fail");
    expect(checkDuration(info({ durationSeconds: 400 })).status).toBe("fail");
  });
});

describe("checkAudioVideoSync", () => {
  it("passes when audio and video end together", () => {
    expect(checkAudioVideoSync(42.0, 42.05).status).toBe("pass");
  });

  it("warns on a small drift and fails on a large one", () => {
    expect(checkAudioVideoSync(42.0, 42.5).status).toBe("warn");
    expect(checkAudioVideoSync(42.0, 45.0).status).toBe("fail");
  });
});

describe("checkBlackFrames", () => {
  it("passes a video with no black spans", () => {
    expect(checkBlackFrames([]).status).toBe("pass");
  });

  it("fails a long black span", () => {
    expect(checkBlackFrames([{ start: 3, end: 5, duration: 2 }]).status).toBe("fail");
  });
});

describe("checkLoudness", () => {
  it("passes audio on the short-form target", () => {
    expect(statusOf(checkLoudness({ integratedLufs: -14, truePeakDb: -1.5, lra: 6 }), "audio.lufs")).toBe("pass");
  });

  it("fails audio far off target", () => {
    expect(statusOf(checkLoudness({ integratedLufs: -30, truePeakDb: -3, lra: 6 }), "audio.lufs")).toBe("fail");
  });

  it("fails clipping audio", () => {
    expect(statusOf(checkLoudness({ integratedLufs: -14, truePeakDb: 0.8, lra: 6 }), "audio.peak")).toBe("fail");
  });

  it("warns rather than fails when the measurement is unavailable", () => {
    expect(statusOf(checkLoudness({ integratedLufs: NaN, truePeakDb: NaN, lra: NaN }), "audio.lufs")).toBe("warn");
  });
});

describe("checkCaptions", () => {
  const chunk = (i: number, start: number, end: number, text: string): CaptionChunk => ({
    index: i,
    start,
    end,
    text,
    words: [{ text, start, end, lineId: "L01" }],
  });

  it("fails when captions run past the end of the video", () => {
    const checks = checkCaptions([chunk(0, 0, 50, "late")], 42);
    expect(statusOf(checks, "captions.bounds")).toBe("fail");
  });

  it("fails captions that start out of order", () => {
    const checks = checkCaptions([chunk(0, 5, 6, "b"), chunk(1, 1, 2, "a")], 42);
    expect(statusOf(checks, "captions.order")).toBe("fail");
  });

  it("warns when a caption is too wide to fit in two lines", () => {
    const wide = chunk(0, 0, 2, "a".repeat(80));
    expect(statusOf(checkCaptions([wide], 42), "captions.width")).toBe("warn");
  });

  it("fails when there are no captions at all", () => {
    expect(statusOf(checkCaptions([], 42), "captions.present")).toBe("fail");
  });
});

describe("checkAssets", () => {
  const scene = (index: number): Scene => ({
    index,
    lineIds: ["L01"],
    start: 0,
    end: 3,
    duration: 3,
    visualBrief: "x",
    onScreenText: "",
    camera: "zoom-in",
    transition: "cut",
    transitionSeconds: 0,
  });

  const asset = (index: number, url: string, license = "CC0"): SceneAsset => ({
    sceneIndex: index,
    file: `08-assets/scene-0${index}.jpg`,
    candidate: {
      id: `c${index}`,
      url,
      pageUrl: url,
      title: "t",
      creator: "c",
      license,
      licenseUrl: "",
      source: "wikimedia",
      width: 1500,
      height: 2000,
      score: 0.8,
    } satisfies MediaCandidate,
  });

  it("fails when a scene has no image", () => {
    const checks = checkAssets([scene(0), scene(1)], [asset(0, "https://a/1.jpg")]);
    expect(statusOf(checks, "assets.coverage")).toBe("fail");
  });

  it("fails an image whose licence is not open", () => {
    const checks = checkAssets([scene(0)], [asset(0, "https://a/1.jpg", "CC BY-NC 4.0")]);
    expect(statusOf(checks, "assets.licence")).toBe("fail");
  });

  it("warns when the same image is reused across scenes", () => {
    const checks = checkAssets(
      [scene(0), scene(1)],
      [asset(0, "https://a/1.jpg"), asset(1, "https://a/1.jpg?width=99")],
    );
    expect(statusOf(checks, "assets.unique")).toBe("warn");
  });
});

describe("checkFacts", () => {
  it("fails when any claim is unsupported", () => {
    const checks = checkFacts({
      passed: false,
      blocking: ["L02"],
      verdicts: [
        { lineId: "L01", claim: "a", status: "verified", confidence: 90, supportingSourceIds: ["S1"], reasoning: "" },
        { lineId: "L02", claim: "b", status: "unsupported", confidence: 0, supportingSourceIds: [], reasoning: "" },
      ],
    });
    expect(statusOf(checks, "facts.supported")).toBe("fail");
  });

  it("warns, but does not fail, on merely uncertain claims", () => {
    const checks = checkFacts({
      passed: true,
      blocking: [],
      verdicts: [
        { lineId: "L01", claim: "a", status: "uncertain", confidence: 40, supportingSourceIds: ["S1"], reasoning: "" },
      ],
    });
    expect(statusOf(checks, "facts.supported")).toBe("pass");
    expect(statusOf(checks, "facts.uncertain")).toBe("warn");
  });
});

describe("summarize", () => {
  it("blocks publication on any failure", () => {
    const result = summarize([
      { id: "a", label: "A", status: "pass", detail: "" },
      { id: "b", label: "B", status: "fail", detail: "broken" },
    ]);
    expect(result.status).toBe("NEEDS_REVISION");
    expect(result.failures).toHaveLength(1);
  });

  it("allows publication when only warnings remain", () => {
    const result = summarize([
      { id: "a", label: "A", status: "pass", detail: "" },
      { id: "b", label: "B", status: "warn", detail: "minor" },
    ]);
    expect(result.status).toBe("READY_TO_PUBLISH");
    expect(result.warnings).toHaveLength(1);
  });
});

describe("source tiering", () => {
  it("rates government and scientific domains as tier 1", () => {
    expect(classifyDomain("nasa.gov").tier).toBe(1);
    expect(classifyDomain("cam.ac.uk").tier).toBe(1);
    expect(classifyDomain("nature.com").tier).toBe(1);
  });

  it("rates Wikipedia tier 3, below reputable press", () => {
    expect(classifyDomain("en.wikipedia.org").tier).toBe(3);
    expect(classifyDomain("reuters.com").tier).toBe(2);
  });

  it("treats an unknown blog as tier 4, which cannot support a claim alone", () => {
    expect(classifyDomain("some-random-blog.xyz").tier).toBe(4);
  });
});

describe("media licensing and scoring", () => {
  it("accepts open licences and rejects non-commercial or no-derivatives", () => {
    expect(isOpenLicense("CC0")).toBe(true);
    expect(isOpenLicense("Public Domain (NASA)")).toBe(true);
    expect(isOpenLicense("by-sa")).toBe(true);
    expect(isOpenLicense("CC BY-NC 4.0")).toBe(false);
    expect(isOpenLicense("by-nd")).toBe(false);
  });

  it("accepts plain 'Public domain', however it is punctuated", () => {
    // Wikimedia reports exactly this string. Rejecting the most permissive
    // licence there is failed whole runs on a separator mismatch.
    for (const form of ["Public domain", "public-domain", "PublicDomain", "PDM 1.0"]) {
      expect(isOpenLicense(form), form).toBe(true);
    }
  });

  it("rejects an empty or unknown licence rather than assuming it is fine", () => {
    expect(isOpenLicense("")).toBe(false);
    expect(isOpenLicense("All rights reserved")).toBe(false);
  });

  it("prefers portrait images over landscape for a 9:16 frame", () => {
    const base = { id: "x", url: "u", pageUrl: "p", title: "t", creator: "c", license: "CC0", licenseUrl: "", source: "s" };
    const portrait = scoreCandidate({ ...base, width: 1080, height: 1920 });
    const landscape = scoreCandidate({ ...base, width: 1920, height: 1080 });

    expect(portrait).toBeGreaterThan(landscape);
  });

  it("all but rejects images too small to fill the frame", () => {
    const base = { id: "x", url: "u", pageUrl: "p", title: "t", creator: "c", license: "CC0", licenseUrl: "", source: "s" };
    expect(scoreCandidate({ ...base, width: 320, height: 240 })).toBeLessThan(0.1);
  });

  it("ranks a relevant image above a prettier irrelevant one", () => {
    // The real failure this guards against: a crisp portrait fossil photograph
    // outranking an actual octopus and filling the video with wrong subjects.
    const base = { id: "x", url: "u", pageUrl: "p", creator: "c", license: "CC0", licenseUrl: "", source: "s" };
    const keywords = ["common", "octopus", "swimming", "sandy"];

    const fossil = scoreCandidate(
      { ...base, title: "Placenticeras placenta (fossil ammonite)", width: 1800, height: 2400 },
      { keywords, rank: 0 },
    );
    const octopus = scoreCandidate(
      { ...base, title: "Giant Pacific Octopus (Octopus dofleini)", width: 1200, height: 900 },
      { keywords, rank: 3 },
    );

    expect(octopus).toBeGreaterThan(fossil);
    expect(fossil).toBeLessThan(0.15);
  });

  it("suppresses a candidate sharing no word with the brief, whatever its rank", () => {
    const base = { id: "x", url: "u", pageUrl: "p", creator: "c", license: "CC0", licenseUrl: "", source: "s" };
    const score = scoreCandidate(
      { ...base, title: "CCTV and security warning along the footpath", width: 2000, height: 3000 },
      { keywords: ["octopus", "reef"], rank: 0 },
    );

    expect(score).toBeLessThan(0.15);
  });
});

describe("relevanceScore", () => {
  const keywords = ["common", "octopus", "swimming", "sandy"];

  it("scores a single subject hit well above nothing", () => {
    // One strong noun match should not be scored as a quarter of a match.
    expect(relevanceScore("Giant Pacific Octopus", keywords, 2)).toBeGreaterThan(0.4);
  });

  it("rewards additional matching words", () => {
    const one = relevanceScore("Octopus", keywords, 0);
    const three = relevanceScore("Common octopus swimming", keywords, 0);

    expect(three).toBeGreaterThan(one);
  });

  it("gives a zero-overlap title almost nothing even at rank 0", () => {
    expect(relevanceScore("Fossil ammonite shell", keywords, 0)).toBeLessThanOrEqual(0.1);
  });

  it("matches across simple word-form differences", () => {
    expect(relevanceScore("octopus on sand", keywords, 0)).toBeGreaterThan(0.4);
  });

  it("prefers a better-ranked result when titles match equally", () => {
    expect(relevanceScore("Octopus", keywords, 0)).toBeGreaterThan(
      relevanceScore("Octopus", keywords, 8),
    );
  });
});

describe("keywordsFromBrief", () => {
  it("drops photographic vocabulary and keeps the subject", () => {
    const kw = keywordsFromBrief(
      "common octopus swimming over sandy seabed, underwater documentary photograph, wide shot, natural light",
      4,
    );

    expect(kw).toContain("octopus");
    expect(kw).not.toContain("photograph");
    expect(kw).not.toContain("documentary");
    expect(kw).not.toContain("natural");
  });

  it("respects the keyword limit, since over-specified queries drift off subject", () => {
    expect(keywordsFromBrief("alpha bravo charlie delta echo foxtrot golf", 4)).toHaveLength(4);
  });
});
