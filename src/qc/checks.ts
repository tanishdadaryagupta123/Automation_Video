import {
  captions as capCfg,
  audio,
  languages,
  timing,
  video,
  type LanguageProfile,
} from "../config.js";
import { isOpenLicense } from "../providers/media/types.js";
import type {
  CaptionChunk,
  FactCheckResult,
  NarrationLine,
  QcCheck,
  SceneAsset,
  Scene,
} from "../types.js";
import type { MediaInfo, BlackSpan, LoudnessInfo } from "../video/probe.js";

/**
 * Pure QC predicates. Kept free of ffmpeg calls so each rule can be unit-tested
 * against constructed inputs rather than a rendered video.
 */

const pass = (id: string, label: string, detail: string): QcCheck => ({ id, label, status: "pass", detail });
const warn = (id: string, label: string, detail: string): QcCheck => ({ id, label, status: "warn", detail });
const fail = (id: string, label: string, detail: string): QcCheck => ({ id, label, status: "fail", detail });

export function checkFormat(info: MediaInfo): QcCheck[] {
  const checks: QcCheck[] = [];

  const sizeOk = info.width === video.width && info.height === video.height;
  checks.push(
    sizeOk
      ? pass("format.size", "Resolution", `${info.width}x${info.height}`)
      : fail(
          "format.size",
          "Resolution",
          `${info.width}x${info.height}, expected ${video.width}x${video.height}`,
        ),
  );

  // Half a frame of tolerance: ffprobe reports r_frame_rate as a rounded ratio.
  const fpsOk = Math.abs(info.fps - video.fps) < 0.5;
  checks.push(
    fpsOk
      ? pass("format.fps", "Frame rate", `${info.fps} fps`)
      : fail("format.fps", "Frame rate", `${info.fps} fps, expected ${video.fps}`),
  );

  checks.push(
    info.videoCodec === "h264"
      ? pass("format.vcodec", "Video codec", "h264")
      : fail("format.vcodec", "Video codec", `${info.videoCodec ?? "none"}, expected h264`),
  );

  checks.push(
    info.audioCodec === "aac"
      ? pass("format.acodec", "Audio codec", "aac")
      : fail("format.acodec", "Audio codec", `${info.audioCodec ?? "none"}, expected aac`),
  );

  return checks;
}

/**
 * Judge duration against what this run asked for, not one global window.
 *
 * A four-verse recitation reel is legitimately 13s while a fact explainer of
 * that length is broken, so a single fixed minimum makes the check either
 * useless or wrong. Only the absolute floor and platform ceiling are fixed.
 */
export function checkDuration(info: MediaInfo, targetSeconds?: number): QcCheck {
  const d = info.durationSeconds;

  if (d < timing.absoluteMinSeconds) {
    return fail(
      "duration",
      "Duration",
      `${d.toFixed(1)}s is too short to be a viable reel (floor ${timing.absoluteMinSeconds}s)`,
    );
  }
  if (d > timing.maxTotalSeconds) {
    return fail("duration", "Duration", `${d.toFixed(1)}s exceeds the ${timing.maxTotalSeconds}s maximum`);
  }

  if (targetSeconds && targetSeconds > 0) {
    const ratio = d / targetSeconds;
    if (ratio < 0.5 || ratio > 1.8) {
      return warn(
        "duration",
        "Duration",
        `${d.toFixed(1)}s against a ${targetSeconds}s target`,
      );
    }
  }

  return pass("duration", "Duration", `${d.toFixed(1)}s`);
}

/** Audio and video must end together, or the last scene hangs on silence. */
export function checkAudioVideoSync(videoSeconds: number, narrationSeconds: number): QcCheck {
  const drift = Math.abs(videoSeconds - narrationSeconds);
  if (drift > 1.0) {
    return fail(
      "sync.av",
      "Audio/video length",
      `video ${videoSeconds.toFixed(2)}s vs narration ${narrationSeconds.toFixed(2)}s (${drift.toFixed(2)}s apart)`,
    );
  }
  if (drift > 0.35) {
    return warn("sync.av", "Audio/video length", `${drift.toFixed(2)}s apart`);
  }
  return pass("sync.av", "Audio/video length", `${drift.toFixed(2)}s apart`);
}

export function checkBlackFrames(spans: BlackSpan[]): QcCheck {
  const total = spans.reduce((sum, s) => sum + s.duration, 0);
  if (!spans.length) return pass("video.black", "Black frames", "none detected");
  if (total > 0.5) {
    return fail(
      "video.black",
      "Black frames",
      `${total.toFixed(2)}s black across ${spans.length} span(s), first at ${spans[0]!.start.toFixed(1)}s`,
    );
  }
  return warn("video.black", "Black frames", `${total.toFixed(2)}s black detected`);
}

export function checkLoudness(loudness: LoudnessInfo): QcCheck[] {
  const checks: QcCheck[] = [];
  const target = audio.targetLufs;

  if (!Number.isFinite(loudness.integratedLufs)) {
    checks.push(warn("audio.lufs", "Loudness", "could not be measured"));
  } else {
    const delta = Math.abs(loudness.integratedLufs - target);
    checks.push(
      delta <= 2
        ? pass("audio.lufs", "Loudness", `${loudness.integratedLufs.toFixed(1)} LUFS`)
        : delta <= 4
          ? warn(
              "audio.lufs",
              "Loudness",
              `${loudness.integratedLufs.toFixed(1)} LUFS, target ${target}`,
            )
          : fail(
              "audio.lufs",
              "Loudness",
              `${loudness.integratedLufs.toFixed(1)} LUFS, target ${target}`,
            ),
    );
  }

  if (Number.isFinite(loudness.truePeakDb)) {
    checks.push(
      loudness.truePeakDb <= 0
        ? pass("audio.peak", "True peak", `${loudness.truePeakDb.toFixed(1)} dBTP`)
        : fail("audio.peak", "True peak", `${loudness.truePeakDb.toFixed(1)} dBTP is clipping`),
    );
  }

  return checks;
}

/** A long silence in the narration usually means a line failed to synthesise. */
export function checkNarrationSilence(spans: BlackSpan[], narrationSeconds: number): QcCheck {
  const longest = spans.reduce((max, s) => Math.max(max, s.duration), 0);
  if (longest > 2.5) {
    return fail(
      "audio.silence",
      "Narration gaps",
      `${longest.toFixed(1)}s of silence, which suggests a line did not synthesise`,
    );
  }
  const total = spans.reduce((sum, s) => sum + s.duration, 0);
  if (narrationSeconds > 0 && total / narrationSeconds > 0.4) {
    return warn("audio.silence", "Narration gaps", `${(100 * total / narrationSeconds).toFixed(0)}% silence`);
  }
  return pass("audio.silence", "Narration gaps", `longest ${longest.toFixed(2)}s`);
}

export function checkCaptions(
  chunks: CaptionChunk[],
  videoSeconds: number,
  profile: LanguageProfile = languages["en"]!,
): QcCheck[] {
  const checks: QcCheck[] = [];

  if (!chunks.length) {
    return [fail("captions.present", "Captions", "no caption chunks")];
  }

  const last = chunks.at(-1)!;
  checks.push(
    last.end <= videoSeconds + 0.3
      ? pass("captions.bounds", "Captions within video", `last ends at ${last.end.toFixed(2)}s`)
      : fail(
          "captions.bounds",
          "Captions within video",
          `last caption ends at ${last.end.toFixed(2)}s but the video is ${videoSeconds.toFixed(2)}s`,
        ),
  );

  const tooLong = chunks.filter((c) => c.text.length > profile.maxCharsPerChunk);
  checks.push(
    tooLong.length === 0
      ? pass("captions.length", "Caption line length", `all within ${profile.maxCharsPerChunk} chars`)
      : warn(
          "captions.length",
          "Caption line length",
          `${tooLong.length} chunk(s) over ${profile.maxCharsPerChunk} chars, longest ${Math.max(...tooLong.map((c) => c.text.length))}`,
        ),
  );

  // Catch captions too wide for the frame. libass wraps them, but a chunk
  // needing three or more lines covers the picture, so flag it before anyone
  // has to watch the video to notice.
  const safeWidth = video.width - 2 * capCfg.marginSide;
  const estimatedLines = (text: string) =>
    Math.ceil((text.length * profile.fontSize * profile.charWidthEm) / safeWidth);
  const tooTall = chunks.filter((c) => estimatedLines(c.text) > 2);
  checks.push(
    tooTall.length === 0
      ? pass("captions.width", "Caption fits the frame", `within ${safeWidth}px safe width`)
      : warn(
          "captions.width",
          "Caption fits the frame",
          `${tooTall.length} chunk(s) likely wrap past two lines at ${profile.fontSize}px`,
        ),
  );

  // Overlapping chunks make the highlight jump backwards on screen.
  const overlaps = chunks.filter((c, i) => i > 0 && c.start < chunks[i - 1]!.start);
  checks.push(
    overlaps.length === 0
      ? pass("captions.order", "Caption ordering", "monotonic")
      : fail("captions.order", "Caption ordering", `${overlaps.length} chunk(s) start out of order`),
  );

  return checks;
}

export function checkAssets(scenes: Scene[], assets: SceneAsset[]): QcCheck[] {
  const checks: QcCheck[] = [];

  const missing = scenes.filter((s) => !assets.some((a) => a.sceneIndex === s.index));
  checks.push(
    missing.length === 0
      ? pass("assets.coverage", "Every scene has an image", `${assets.length} images`)
      : fail("assets.coverage", "Every scene has an image", `missing for scene(s) ${missing.map((s) => s.index).join(", ")}`),
  );

  const unclear = assets.filter((a) => !isOpenLicense(a.candidate.license));
  checks.push(
    unclear.length === 0
      ? pass("assets.licence", "Image licences", "all open/public-domain")
      : fail(
          "assets.licence",
          "Image licences",
          `${unclear.length} asset(s) with unclear licence: ${unclear.map((a) => a.candidate.license).join(", ")}`,
        ),
  );

  // A repeated image across scenes is the most visible sign of a weak search.
  const urls = assets.map((a) => (a.candidate.url.split("?")[0] ?? "").toLowerCase());
  const duplicates = urls.filter((u, i) => urls.indexOf(u) !== i);
  checks.push(
    duplicates.length === 0
      ? pass("assets.unique", "Image variety", "no repeated images")
      : warn("assets.unique", "Image variety", `${duplicates.length} repeated image(s)`),
  );

  return checks;
}

/**
 * Verify that every line marked as quoted still matches the source text exactly.
 *
 * This is the hard guarantee behind "canonical text is presented, never
 * generated". A model silently normalising spelling or smoothing a line of
 * scripture would be invisible in review, so it is checked mechanically against
 * the supplied file rather than trusted.
 */
export function checkQuotations(lines: NarrationLine[], sourceText: string): QcCheck[] {
  const quoted = lines.filter((l) => l.quoted);
  if (!quoted.length) return [];

  const permitted = new Set(
    sourceText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("#")),
  );

  const altered = quoted.filter((l) => !permitted.has(l.text.trim()));

  return [
    altered.length === 0
      ? pass(
          "quotes.verbatim",
          "Quoted text is unaltered",
          `${quoted.length} line(s) match the source exactly`,
        )
      : fail(
          "quotes.verbatim",
          "Quoted text is unaltered",
          `${altered.length} quoted line(s) differ from the source text: ` +
            altered.map((l) => `${l.id} "${l.text.slice(0, 40)}"`).join("; "),
        ),
  ];
}

export function checkFacts(factcheck: FactCheckResult): QcCheck[] {
  const checks: QcCheck[] = [];

  const unsupported = factcheck.verdicts.filter((v) => v.status === "unsupported");
  const uncertain = factcheck.verdicts.filter((v) => v.status === "uncertain");
  const verified = factcheck.verdicts.filter((v) => v.status === "verified");

  checks.push(
    unsupported.length === 0
      ? pass("facts.supported", "All claims supported", `${verified.length} verified`)
      : fail(
          "facts.supported",
          "All claims supported",
          `${unsupported.length} unsupported: ${unsupported.map((v) => v.lineId).join(", ")}`,
        ),
  );

  if (uncertain.length) {
    checks.push(
      warn(
        "facts.uncertain",
        "Uncertain claims",
        `${uncertain.length} line(s) only partly supported: ${uncertain.map((v) => v.lineId).join(", ")}`,
      ),
    );
  }

  return checks;
}

/** Roll individual checks into a publish decision. */
export function summarize(checks: QcCheck[]): {
  status: "READY_TO_PUBLISH" | "NEEDS_REVISION";
  failures: string[];
  warnings: string[];
} {
  const failures = checks.filter((c) => c.status === "fail").map((c) => `${c.label}: ${c.detail}`);
  const warnings = checks.filter((c) => c.status === "warn").map((c) => `${c.label}: ${c.detail}`);
  return {
    status: failures.length ? "NEEDS_REVISION" : "READY_TO_PUBLISH",
    failures,
    warnings,
  };
}
