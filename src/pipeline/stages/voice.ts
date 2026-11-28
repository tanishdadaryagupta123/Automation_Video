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
    version: 3,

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
          speed: profile.ttsSpeed ?? 1.0,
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
      const gaps = items.slice(0, -1).map((item, i) => beatAfter(item.text, i, items.length));
      const narrationFile = join(dir, "narration.wav");
      await concatWithGaps(dir, items.map((i) => `${i.id}.wav`), gaps, timing.tailSeconds, narrationFile);

      const totalSeconds = await duration(narrationFile);

      ctx.log.info(
        `${clips.length} lines, ${totalSeconds.toFixed(1)}s total ` +
          `(voice ${ctx.providers.voice}, pauses ${Math.min(...gaps).toFixed(2)}-${Math.max(...gaps).toFixed(2)}s)`,
      );

      return {
        provider: providers.tts.name,
        voice: ctx.providers.voice,
        clips,
        file: relative(ctx.runDir, narrationFile).split("\\").join("/"),
        totalSeconds,
        gapSeconds: gap,
        gaps,
        tailSeconds: timing.tailSeconds,
      };
    },
  };
}

/**
 * How long to pause after a line. A uniform gap reads as a list being recited;
 * a story needs beats: a held breath after a question or a trailing "...",
 * and a moment before the final line so the payoff lands.
 */
export function beatAfter(text: string, index: number, lineCount: number): number {
  const t = text.trim();
  if (/[?？]$/.test(t) || /(\.\.\.|…|—)$/.test(t)) return timing.beatGapSeconds;
  if (index === lineCount - 2) return timing.finalGapSeconds;
  return timing.lineGapSeconds;
}

/**
 * Join line wavs with the given silences between them, plus a tail after the
 * last line.
 *
 * Uses the concat demuxer with stream copy: every input is already the same
 * PCM format, so this is a byte-level join with no re-encode and no quality
 * loss. Filenames in the list are bare and the list sits beside the wavs, which
 * avoids escaping Windows paths inside the concat file format.
 */
async function concatWithGaps(
  dir: string,
  fileNames: string[],
  gaps: number[],
  tailSeconds: number,
  outFile: string,
): Promise<void> {
  const silenceNames = new Map<number, string>();
  for (const seconds of [...gaps, tailSeconds]) {
    const key = Math.round(seconds * 1000);
    if (silenceNames.has(key) || key <= 0) continue;
    const name = `gap-${key}.wav`;
    silenceNames.set(key, name);
    await ffmpeg(
      ["-y", "-f", "lavfi", "-i", `anullsrc=r=${SAMPLE_RATE}:cl=mono`, "-t", (key / 1000).toFixed(3),
        "-c:a", "pcm_s16le", join(dir, name)],
      { label: "silence" },
    );
  }
  const silence = (seconds: number) => silenceNames.get(Math.round(seconds * 1000));

  const entries: string[] = [];
  fileNames.forEach((name, i) => {
    const before = i > 0 ? silence(gaps[i - 1] ?? 0) : undefined;
    if (before) entries.push(`file '${before}'`);
    entries.push(`file '${name}'`);
  });
  const tail = silence(tailSeconds);
  if (tail) entries.push(`file '${tail}'`);

  const listFile = join(dir, "concat.txt");
  await writeText(listFile, entries.join("\n") + "\n");

  await ffmpeg(["-y", "-f", "concat", "-safe", "0", "-i", listFile, "-c", "copy", outFile], {
    label: "concat narration",
  });
}
