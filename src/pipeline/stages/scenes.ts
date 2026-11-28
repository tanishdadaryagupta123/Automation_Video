import type { AlignResult, Scene, SceneResult, ScriptResult, Transition, VoiceResult, Word } from "../../types.js";
import { timing } from "../../config.js";
import { planCameraMoves } from "../../video/kenburns.js";
import type { Bag, StageContext, StageDef } from "../runner.js";

/**
 * Transitions cycle so no two consecutive cuts use the same gesture, which is
 * the clearest tell of an automated edit.
 */
const TRANSITION_CYCLE: Transition[] = ["fade", "dissolve", "smoothleft", "fade", "wipeup", "dissolve"];

/**
 * Derives the visual edit from measured narration timing.
 *
 * Scenes start as one per narration line, then short lines are merged and long
 * lines split at a real word boundary, so every cut lands on speech rather than
 * on a guessed duration. Scenes are contiguous and cover the whole track, so the
 * inter-line pauses belong to the preceding scene and the video never gaps.
 */
export function scenesStage(): StageDef<SceneResult> {
  return {
    name: "scenes",
    file: "07-scenes.json",
    deps: ["script", "voice", "align"],
    configKeys: ["media"],
    version: 2,

    async run(ctx: StageContext, bag: Bag): Promise<SceneResult> {
      const script = bag["script"] as ScriptResult;
      const voice = bag["voice"] as VoiceResult;
      const align = bag["align"] as AlignResult;

      const total = voice.totalSeconds;
      const briefByLine = new Map(script.lines.map((l) => [l.id, l]));

      // Start from contiguous per-line spans: each line owns the pause after it.
      type Draft = { lineIds: string[]; start: number; end: number };
      const drafts: Draft[] = align.lineTimings.map((lt, i, arr) => ({
        lineIds: [lt.lineId],
        start: i === 0 ? 0 : lt.start,
        end: i === arr.length - 1 ? total : arr[i + 1]!.start,
      }));

      const limits = sceneLimits(ctx.providers.media);
      const merged = mergeShort(drafts, limits.min);
      const split = splitLong(merged, align.words, limits.max);

      const cameras = planCameraMoves(split.length);

      const scenes: Scene[] = split.map((d, i) => {
        const primary = briefByLine.get(d.lineIds[0]!);
        return {
          index: i,
          lineIds: d.lineIds,
          start: round(d.start),
          end: round(d.end),
          duration: round(d.end - d.start),
          visualBrief: primary?.visualBrief ?? script.title,
          onScreenText: primary?.onScreenText ?? "",
          camera: cameras[i]!,
          transition: i === 0 ? "cut" : TRANSITION_CYCLE[(i - 1) % TRANSITION_CYCLE.length]!,
          transitionSeconds: i === 0 ? 0 : timing.transitionSeconds,
        };
      });

      ctx.log.info(
        `${scenes.length} scenes over ${total.toFixed(1)}s ` +
          `(shortest ${Math.min(...scenes.map((s) => s.duration)).toFixed(1)}s, ` +
          `longest ${Math.max(...scenes.map((s) => s.duration)).toFixed(1)}s)`,
      );

      return { scenes, totalSeconds: round(total) };
    },
  };
}

interface Draft {
  lineIds: string[];
  start: number;
  end: number;
}

/**
 * How long one picture may stay on screen.
 *
 * When every chunk is painted to order (media "gpu"), chunks are short: one
 * phrase each, so the picture follows the narration closely, and never longer
 * than one AI video clip (Wan makes at most ~5s), so no clip has to be
 * stretched or frozen. Library paintings keep the longer scenes, since there
 * are only so many matching paintings to cut between.
 */
export function sceneLimits(media: string): { min: number; max: number } {
  return media === "gpu"
    ? { min: 2.0, max: 4.5 }
    : { min: timing.minSceneSeconds, max: timing.maxSceneSeconds };
}

/**
 * Fold scenes below the minimum length into a neighbour. A one-second shot reads
 * as a glitch rather than an edit.
 */
function mergeShort(drafts: Draft[], minSeconds: number): Draft[] {
  if (drafts.length <= 1) return drafts;

  const out: Draft[] = [];

  for (const draft of drafts) {
    const prev = out.at(-1);
    if (prev && draft.end - draft.start < minSeconds) {
      // Absorb into the previous scene, keeping the timeline contiguous.
      prev.end = draft.end;
      prev.lineIds.push(...draft.lineIds);
      continue;
    }
    out.push({ ...draft, lineIds: [...draft.lineIds] });
  }

  // If the first scene was the short one it has nothing before it, so fold it
  // forward instead.
  if (out.length > 1 && out[0]!.end - out[0]!.start < minSeconds) {
    const [first, second, ...rest] = out;
    return [{ lineIds: [...first!.lineIds, ...second!.lineIds], start: first!.start, end: second!.end }, ...rest];
  }

  return out;
}

/**
 * Break scenes above the maximum length at the nearest word gap to the midpoint,
 * so a long line still gets fresh imagery partway through.
 */
function splitLong(drafts: Draft[], words: Word[], maxSeconds: number): Draft[] {
  const out: Draft[] = [];

  for (const draft of drafts) {
    const span = draft.end - draft.start;
    if (span <= maxSeconds) {
      out.push(draft);
      continue;
    }

    const pieces = Math.ceil(span / maxSeconds);
    let cursor = draft.start;

    for (let p = 1; p <= pieces; p++) {
      const idealEnd = draft.start + (span * p) / pieces;
      const end = p === pieces ? draft.end : nearestWordBoundary(words, idealEnd, cursor, draft.end);
      if (end <= cursor) continue;
      out.push({ lineIds: draft.lineIds, start: cursor, end });
      cursor = end;
    }
  }

  return out;
}

/** The word boundary closest to `target`, so cuts never land mid-word. */
function nearestWordBoundary(words: Word[], target: number, after: number, before: number): number {
  let best = target;
  let bestDistance = Infinity;

  for (const word of words) {
    // Candidate boundaries are the gaps between words.
    const candidate = word.end;
    if (candidate <= after + 0.3 || candidate >= before - 0.3) continue;
    const distance = Math.abs(candidate - target);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }

  return best;
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
