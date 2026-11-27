import { join, relative } from "node:path";
import type { ScriptResult, VoiceClip, VoiceResult } from "../../types.js";
import type { Providers } from "../../providers/index.js";
import { languageProfile, timing } from "../../config.js";
import { ensureDir, writeText } from "../../util/fs.js";
import { ffmpeg } from "../../video/ffmpeg.js";
import { duration } from "../../video/probe.js";
import type { Bag, StageContext, StageDef } from "../runner.js";

/** Kokoro's native rate. Keeping the whole chain at one rate avoids resampling. */
const SAMPLE_RATE = 24000;

/**
 * Synthesises the narration, one wav per line, then concatenates them with a
 * fixed gap.
 *
 * Per-line synthesis (rather than one long pass) is what gives the edit exact
 * line boundaries to cut visuals on, and lets the pause between beats be tuned
 * independently of the voice model.
 */
export function voiceStage(providers: Providers): StageDef<VoiceResult> {
  return {
    name: "voice",
    file: "05-voice.json",
    deps: ["script"],
    configKeys: ["tts", "voice", "language"],
    version: 2,

    async run(ctx: StageContext, bag: Bag): Promise<VoiceResult> {
      const script = bag["script"] as ScriptResult;
      const dir = ctx.path("05-voice");
      await ensureDir(dir);

      const items = script.lines.map((line) => ({
        id: line.id,
        text: line.text,
        outFile: join(dir, `${line.id}.wav`),
      }));

      const profile = languageProfile(ctx.providers.language);

      // Prefer the batch path: it loads the 310 MB model once instead of per line.
      if (providers.tts.synthesizeBatch) {
        await providers.tts.synthesizeBatch(items, {
          voice: ctx.providers.voice,
          speed: 1.0,
          lang: profile.kokoroLang,
        });
      } else {
        for (const item of items) {
          await providers.tts.synthesize({
            text: item.text,
            voice: ctx.providers.voice,
            outFile: item.outFile,
            lang: profile.kokoroLang,
          });
        }
      }

      // Measure the rendered files rather than trusting reported lengths: the
      // whole timeline is derived from these numbers.
      const clips: VoiceClip[] = [];
      for (const item of items) {
        const seconds = await duration(item.outFile);
        if (!seconds || seconds < 0.05) {
          throw new Error(`${item.id}: synthesised audio is empty (${item.outFile})`);
        }
        clips.push({
          lineId: item.id,
          file: relative(ctx.runDir, item.outFile).split("\\").join("/"),
          seconds,
        });
      }

      const gap = timing.lineGapSeconds;
      const narrationFile = join(dir, "narration.wav");
      await concatWithGaps(dir, items.map((i) => `${i.id}.wav`), gap, narrationFile);

      const totalSeconds = await duration(narrationFile);

      ctx.log.info(
        `${clips.length} lines, ${totalSeconds.toFixed(1)}s total ` +
          `(voice ${ctx.providers.voice}, ${gap}s gaps)`,
      );

      return {
        provider: providers.tts.name,
        voice: ctx.providers.voice,
        clips,
        file: relative(ctx.runDir, narrationFile).split("\\").join("/"),
        totalSeconds,
        gapSeconds: gap,
      };
    },
  };
}

/**
 * Join line wavs with a silent gap between them.
 *
 * Uses the concat demuxer with stream copy: every input is already the same
 * PCM format, so this is a byte-level join with no re-encode and no quality
 * loss. Filenames in the list are bare and the list sits beside the wavs, which
 * avoids escaping Windows paths inside the concat file format.
 */
async function concatWithGaps(
  dir: string,
  fileNames: string[],
  gapSeconds: number,
  outFile: string,
): Promise<void> {
  const gapName = "gap.wav";

  await ffmpeg(
    [
      "-f",
      "lavfi",
      "-i",
      `anullsrc=r=${SAMPLE_RATE}:cl=mono`,
      "-t",
      gapSeconds.toFixed(3),
      "-c:a",
      "pcm_s16le",
      join(dir, gapName),
    ],
    { label: "silence" },
  );

  const entries: string[] = [];
  fileNames.forEach((name, i) => {
    if (i > 0) entries.push(`file '${gapName}'`);
    entries.push(`file '${name}'`);
  });

  const listFile = join(dir, "concat.txt");
  await writeText(listFile, entries.join("\n") + "\n");

  await ffmpeg(["-f", "concat", "-safe", "0", "-i", listFile, "-c", "copy", outFile], {
    label: "concat narration",
  });
}
