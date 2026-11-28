import type { TopicInput } from "../../types.js";
import type { Providers } from "../../providers/index.js";
import type { StageDef } from "../runner.js";

import { topicStage } from "./topic.js";
import { researchStage } from "./research.js";
import { scriptStage } from "./script.js";
import { factCheckStage } from "./factcheck.js";
import { voiceStage } from "./voice.js";
import { alignStage } from "./align.js";
import { scenesStage } from "./scenes.js";
import { visualsStage } from "./visuals.js";
import { captionsStage } from "./captions.js";
import { clipsStage } from "./clips.js";
import { renderStage } from "./render.js";
import { qcStage } from "./qc.js";

export interface BuildStagesOptions {
  input: TopicInput;
  /** Abort when a factual claim is unsupported, instead of flagging it. */
  strict: boolean;
}

/**
 * The pipeline, in execution order.
 *
 * Note that voice and alignment come *before* scenes: narration is synthesised
 * first so the edit can be cut to measured word timings instead of estimated
 * durations. That ordering is the main reason the output does not feel
 * mechanically timed.
 */
export function buildStages(providers: Providers, opts: BuildStagesOptions): StageDef[] {
  return [
    topicStage(opts.input),
    researchStage(providers),
    scriptStage(providers),
    factCheckStage(providers, { strict: opts.strict }),
    voiceStage(providers),
    alignStage(providers),
    scenesStage(),
    visualsStage(providers),
    captionsStage(),
    clipsStage(providers),
    renderStage(),
    qcStage(providers),
  ] as StageDef[];
}

export const STAGE_NAMES = [
  "topic",
  "research",
  "script",
  "factcheck",
  "voice",
  "align",
  "scenes",
  "visuals",
  "captions",
  "clips",
  "render",
  "qc",
] as const;

export type StageName = (typeof STAGE_NAMES)[number];
