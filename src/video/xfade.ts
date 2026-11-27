import { video } from "../config.js";
import type { Scene, Transition } from "../types.js";

export interface XfadeStep {
  /** Index of the scene being transitioned *into* (1-based in scene terms). */
  sceneIndex: number;
  transition: Transition;
  /** ffmpeg xfade transition name. */
  ffmpegName: string;
  durationSeconds: number;
  /** Where the transition begins on the final timeline. */
  offsetSeconds: number;
}

export interface XfadePlan {
  /**
   * Duration each scene clip must be rendered at. Longer than the scene's own
   * on-screen time, because the following transition overlaps the two clips.
   */
  clipDurations: number[];
  steps: XfadeStep[];
  /** Duration of the chained result. Must equal the narration length. */
  totalSeconds: number;
}

/**
 * A "cut" still renders as a 2-frame dissolve.
 *
 * xfade rejects a zero duration, and mixing concat segments into an xfade chain
 * means two code paths and two sets of timing bugs. Two frames at 30fps is 67ms,
 * which reads as a hard cut, so one uniform graph is worth the tiny imprecision.
 */
const MIN_TRANSITION_SECONDS = 2 / video.fps;

const FFMPEG_NAMES: Record<Transition, string> = {
  cut: "fade",
  fade: "fade",
  dissolve: "dissolve",
  slideleft: "slideleft",
  slideright: "slideright",
  wipeup: "wipeup",
  smoothleft: "smoothleft",
};

export type ScenePlanInput = Pick<Scene, "duration" | "transition" | "transitionSeconds">;

/**
 * Work out clip lengths and xfade offsets so the chained output lands exactly on
 * the narration duration.
 *
 * Each xfade shortens the result by its own duration (a + b - t). Left
 * uncompensated that makes the video progressively shorter than the audio, so
 * every clip except the last is extended by the transition that follows it. With
 * that extension each transition begins exactly on its scene boundary, and the
 * total is preserved.
 */
export function planXfade(scenes: ScenePlanInput[]): XfadePlan {
  if (scenes.length === 0) {
    return { clipDurations: [], steps: [], totalSeconds: 0 };
  }

  const ownDurations = scenes.map((s) => Math.max(1 / video.fps, s.duration));

  // Transition *into* scene i, for i >= 1. Scene 0 has nothing to come from.
  const transitionSeconds = scenes.map((s, i) => {
    if (i === 0) return 0;
    const wanted = s.transition === "cut" ? 0 : s.transitionSeconds;
    const capped = Math.min(
      wanted,
      // A transition cannot be longer than either neighbouring clip, or xfade
      // runs out of frames to blend.
      0.9 * Math.min(ownDurations[i - 1]!, ownDurations[i]!),
    );
    return Math.max(MIN_TRANSITION_SECONDS, capped);
  });

  const clipDurations = ownDurations.map(
    (d, i) => d + (i < scenes.length - 1 ? transitionSeconds[i + 1]! : 0),
  );

  const steps: XfadeStep[] = [];
  // Running start of each scene on the final timeline, which is also exactly
  // where that scene's transition begins.
  let sceneStart = 0;

  for (let i = 1; i < scenes.length; i++) {
    sceneStart += ownDurations[i - 1]!;
    steps.push({
      sceneIndex: i,
      transition: scenes[i]!.transition,
      ffmpegName: FFMPEG_NAMES[scenes[i]!.transition] ?? "fade",
      durationSeconds: transitionSeconds[i]!,
      offsetSeconds: sceneStart,
    });
  }

  const totalSeconds =
    clipDurations.reduce((a, b) => a + b, 0) - transitionSeconds.reduce((a, b) => a + b, 0);

  return { clipDurations, steps, totalSeconds };
}

/**
 * Build the chained xfade portion of a filter_complex.
 *
 * Returns the filter string and the label holding the combined video. With a
 * single scene there is nothing to chain, so the input label is passed through.
 */
export function buildXfadeChain(plan: XfadePlan, inputLabels: string[]): {
  filter: string;
  outLabel: string;
} {
  if (inputLabels.length === 0) throw new Error("buildXfadeChain: no inputs");
  if (inputLabels.length === 1) {
    return { filter: "", outLabel: inputLabels[0]! };
  }

  const parts: string[] = [];
  let prev = inputLabels[0]!;

  plan.steps.forEach((step, i) => {
    const next = inputLabels[i + 1];
    if (!next) return;
    const out = i === plan.steps.length - 1 ? "vx" : `vx${i}`;
    parts.push(
      `[${prev}][${next}]xfade=transition=${step.ffmpegName}` +
        `:duration=${step.durationSeconds.toFixed(3)}` +
        `:offset=${step.offsetSeconds.toFixed(3)}[${out}]`,
    );
    prev = out;
  });

  return { filter: parts.join(";"), outLabel: prev };
}
