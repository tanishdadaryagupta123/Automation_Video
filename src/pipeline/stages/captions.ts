import { relative } from "node:path";
import type { AlignResult, CaptionResult, SceneResult } from "../../types.js";
import { languageProfile } from "../../config.js";
import { writeText } from "../../util/fs.js";
import { stableHash } from "../../util/hash.js";
import {
  chunkWords,
  defaultAssOptions,
  renderAss,
  type Headline,
} from "../../video/captions-ass.js";
import type { Bag, StageContext, StageDef } from "../runner.js";

/**
 * Builds the burned-in caption track from measured word timings, plus the
 * per-scene emphasis line held at the top of the frame.
 *
 * The .ass file is written at the run root rather than in a subfolder: ffmpeg's
 * libass filter takes its path inside a filter argument, where a Windows drive
 * colon needs escaping. Keeping it next to the working directory makes the
 * reference a bare filename and sidesteps that entirely.
 */
export function captionsStage(): StageDef<CaptionResult> {
  return {
    name: "captions",
    file: "09-captions.json",
    deps: ["align", "scenes"],
    configKeys: ["language"],
    version: 5,

    async run(ctx: StageContext, bag: Bag): Promise<CaptionResult> {
      const align = bag["align"] as AlignResult;
      const { scenes } = bag["scenes"] as SceneResult;
      const profile = languageProfile(ctx.providers.language);

      const chunks = chunkWords(align.words, profile.maxWordsPerChunk, profile.maxCharsPerChunk);
      if (!chunks.length) throw new Error("no caption chunks were produced");

      // One emphasis line per scene, held at the top of the frame. Scenes with
      // no phrase are skipped rather than flashing an empty banner.
      // A line split across two scenes shares its phrase: hold it across both
      // rather than flashing the same words twice.
      const headlines: Headline[] = [];
      for (const s of scenes) {
        const text = s.onScreenText.trim();
        if (!text) continue;
        const prev = headlines.at(-1);
        if (prev && prev.text === text && Math.abs(prev.end - s.start) < 0.05) prev.end = s.end;
        else headlines.push({ start: s.start, end: s.end, text });
      }

      const assFile = ctx.path("captions.ass");
      const ass = renderAss(chunks, defaultAssOptions(profile), headlines);
      await writeText(assFile, ass);

      const longest = Math.max(...chunks.map((c) => c.text.length));
      const avgSeconds =
        chunks.reduce((sum, c) => sum + (c.end - c.start), 0) / chunks.length;

      ctx.log.info(
        `${chunks.length} caption chunks, longest ${longest} chars, ` +
          `${avgSeconds.toFixed(2)}s average on screen, ${headlines.length} headlines`,
      );

      return {
        file: relative(ctx.runDir, assFile).split("\\").join("/"),
        chunks,
        headlines,
        fingerprint: stableHash(ass),
      };
    },
  };
}
