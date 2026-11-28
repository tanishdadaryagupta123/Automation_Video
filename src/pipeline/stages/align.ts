import { join } from "node:path";
import { languageProfile } from "../../config.js";
import type { AlignResult, ScriptResult, VoiceResult } from "../../types.js";
import type { Providers } from "../../providers/index.js";
import type { AlignLine } from "../../providers/align/types.js";
import type { Bag, StageContext, StageDef } from "../runner.js";

/**
 * Measures when each word is actually spoken.
 *
 * Line start times come from the concatenation arithmetic in the voice stage
 * (durations plus gaps), and word times within each line come from the aligner.
 * Everything downstream -- scene cuts and captions -- is timed from this, which
 * is why it runs before scenes rather than after.
 */
export function alignStage(providers: Providers): StageDef<AlignResult> {
  return {
    name: "align",
    file: "06-align.json",
    deps: ["script", "voice"],
    configKeys: ["align", "whisperModel", "language"],
    version: 2,

    async run(ctx: StageContext, bag: Bag): Promise<AlignResult> {
      const script = bag["script"] as ScriptResult;
      const voice = bag["voice"] as VoiceResult;

      const textByLine = new Map(script.lines.map((l) => [l.id, l.text]));

      // Walk the clips in order, accumulating each line's position in the
      // concatenated track.
      const lines: AlignLine[] = [];
      let cursor = 0;

      for (const [i, clip] of voice.clips.entries()) {
        const start = cursor;
        const end = start + clip.seconds;
        lines.push({
          id: clip.lineId,
          text: textByLine.get(clip.lineId) ?? "",
          start,
          end,
          file: join(ctx.runDir, clip.file),
        });
        cursor = end + (voice.gaps?.[i] ?? voice.gapSeconds);
      }

      const profile = languageProfile(ctx.providers.language);

      const result = await providers.align.align({
        audioFile: join(ctx.runDir, voice.file),
        lines,
        model: ctx.providers.whisperModel,
        language: profile.whisperLanguage,
      });

      if (!result.words.length) {
        throw new Error("alignment produced no words; captions would be empty");
      }

      const spoken = result.words.length;
      const expected = script.lines.reduce((n, l) => n + l.text.split(/\s+/).length, 0);
      ctx.log.info(
        `${spoken} word timings via ${result.provider} (script has ${expected} words)`,
      );

      return { ...result, totalSeconds: voice.totalSeconds };
    },
  };
}
